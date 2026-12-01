import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { GET as proxyGet, PATCH as proxyPatch, POST as proxyPost, PUT as proxyPut } from "../src/app/api/backend/[...path]/route";
import { login } from "../src/services/auth";
import {
  apiClient,
  ApiError,
  resetApiClientSecurityStateForTests,
} from "../src/services/api";

type FetchCall = {
  url: string;
  method: string;
  headers: Headers;
  body?: BodyInit | null;
  redirect?: RequestRedirect;
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
  });
}

function installFetchMock(handler: (url: URL, init: RequestInit) => Promise<Response> | Response) {
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    const rawUrl = request?.url ?? String(input);
    const url = new URL(rawUrl);
    const headers = new Headers(request?.headers);
    if (init?.headers) {
      for (const [key, value] of new Headers(init.headers)) headers.set(key, value);
    }
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    calls.push({ url: url.toString(), method, headers, body: init?.body ?? null, redirect: init?.redirect });
    return handler(url, init ?? {});
  }) as typeof fetch;

  return {
    calls,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

function authSuccess(email = "buyer@example.test") {
  return {
    status: "success",
    data: {
      user: {
        id: "buyer-1",
        firstName: "Buyer",
        lastName: "One",
        email,
        role: "CUSTOMER",
      },
    },
  };
}

test.beforeEach(() => {
  resetApiClientSecurityStateForTests();
});

for (const { method, segments, query, status, upstreamCache } of [
  { method: "GET", segments: ["user", "me"], query: "", status: 200, upstreamCache: null },
  { method: "GET", segments: ["user", "me"], query: "", status: 401, upstreamCache: "public, max-age=600" },
  { method: "GET", segments: ["UsEr", "Me"], query: "?view=summary", status: 403, upstreamCache: "max-age=120" },
  { method: "HEAD", segments: ["user", "me"], query: "", status: 200, upstreamCache: "public, max-age=600" },
]) {
  test(`identity proxy preserves ${method} ${status} while explicitly prohibiting caching`, async () => {
    const payload = status === 200 ? authSuccess() : { status: "fail", message: "Authentication required" };
    const cookies = ["fixture_marker=1; Path=/; HttpOnly", "fixture_aux=2; Path=/"];
    const fetchMock = installFetchMock((url, init) => {
      expect(url.pathname.toLowerCase()).toBe("/api/v1/user/me");
      expect(url.search).toBe(query);
      expect(init.cache).toBe("no-store");
      expect(new Headers(init.headers).get("cookie")).toBe("fixture_session=synthetic");
      const headers = new Headers({ "Content-Type": "application/json" });
      if (upstreamCache) headers.set("Cache-Control", upstreamCache);
      for (const cookie of cookies) headers.append("Set-Cookie", cookie);
      return new Response(method === "HEAD" ? null : JSON.stringify(payload), { status, headers });
    });

    try {
      const response = await proxyGet(new Request(`http://frontend.test/api/backend/${segments.join("/")}${query}`, {
        method, headers: { Cookie: "fixture_session=synthetic" },
      }), { params: Promise.resolve({ path: segments }) });
      expect(response.status).toBe(status);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(response.headers.getSetCookie()).toEqual(cookies);
      expect(await response.text()).toBe(method === "HEAD" ? "" : JSON.stringify(payload));
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(fetchMock.calls).toHaveLength(1);
    } finally {
      fetchMock.restore();
    }
  });
}

test("identity response cache policy does not affect neighboring or unrelated GET routes", async () => {
  const fetchMock = installFetchMock(() => jsonResponse({ status: "success" }));
  try {
    for (const segments of [["user", "me", "preferences"], ["categories"]]) {
      const response = await proxyGet(new Request(`http://frontend.test/api/backend/${segments.join("/")}`), {
        params: Promise.resolve({ path: segments }),
      });
      expect(response.headers.get("cache-control")).toBeNull();
    }
  } finally {
    fetchMock.restore();
  }
});

test("login explicitly obtains and sends CSRF before the backend login request", async () => {
  const fetchMock = installFetchMock((url, init) => {
    if (url.pathname.endsWith("/auth/csrf-token")) {
      return jsonResponse({ status: "success", data: { csrfToken: "login-csrf" } });
    }
    if (url.pathname.endsWith("/auth/login")) {
      expect(new Headers(init.headers).get("X-CSRF-Token")).toBe("login-csrf");
      return jsonResponse(authSuccess());
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });

  try {
    await expect(login({ email: "buyer@example.test", password: "Password123!" })).resolves.toMatchObject({
      user: { email: "buyer@example.test" },
    });
    expect(fetchMock.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      "GET /api/v1/auth/csrf-token",
      "POST /api/v1/auth/login",
    ]);
  } finally {
    fetchMock.restore();
  }
});

test("same-tab CSRF bootstrap dedupes concurrent state-changing requests", async () => {
  const csrf = deferred<Response>();
  let csrfRequests = 0;
  let mutationRequests = 0;
  const fetchMock = installFetchMock((url) => {
    if (url.pathname.endsWith("/auth/csrf-token")) {
      csrfRequests += 1;
      return csrf.promise;
    }
    if (url.pathname.endsWith("/cart/items")) {
      mutationRequests += 1;
      return jsonResponse({ status: "success", data: { ok: true } });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });

  try {
    const first = apiClient("/cart/items", { method: "POST", csrf: true, body: JSON.stringify({ productId: "p1" }) });
    const second = apiClient("/cart/items", { method: "POST", csrf: true, body: JSON.stringify({ productId: "p2" }) });
    await Promise.resolve();
    expect(csrfRequests).toBe(1);
    csrf.resolve(jsonResponse({ status: "success", data: { csrfToken: "shared-csrf" } }));
    await Promise.all([first, second]);
    expect(csrfRequests).toBe(1);
    expect(mutationRequests).toBe(2);
    expect(fetchMock.calls.filter((call) => new URL(call.url).pathname.endsWith("/cart/items")).every((call) => call.headers.get("X-CSRF-Token") === "shared-csrf")).toBe(true);
  } finally {
    fetchMock.restore();
  }
});

test("rejected CSRF bootstrap clears the cache so the next request can succeed", async () => {
  let csrfRequests = 0;
  let mutationRequests = 0;
  const fetchMock = installFetchMock((url) => {
    if (url.pathname.endsWith("/auth/csrf-token")) {
      csrfRequests += 1;
      if (csrfRequests === 1) throw new Error("SECRET transient network failure");
      return jsonResponse({ status: "success", data: { csrfToken: "fresh-csrf" } });
    }
    if (url.pathname.endsWith("/wishlist/items")) {
      mutationRequests += 1;
      return jsonResponse({ status: "success", data: { item: { id: "w1" } } });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });

  try {
    await expect(apiClient("/wishlist/items", { method: "POST", csrf: true, body: JSON.stringify({ productId: "p1" }) })).rejects.toBeInstanceOf(ApiError);
    await expect(apiClient("/wishlist/items", { method: "POST", csrf: true, body: JSON.stringify({ productId: "p1" }) })).resolves.toMatchObject({ status: "success" });
    expect(csrfRequests).toBe(2);
    expect(mutationRequests).toBe(1);
  } finally {
    fetchMock.restore();
  }
});

test("malformed and non-OK CSRF bootstraps fail safely and do not poison later requests", async () => {
  let csrfRequests = 0;
  const fetchMock = installFetchMock((url) => {
    if (url.pathname.endsWith("/auth/csrf-token")) {
      csrfRequests += 1;
      if (csrfRequests === 1) return jsonResponse({ status: "success", data: {} });
      if (csrfRequests === 2) return jsonResponse({ status: "fail", message: "SECRET csrf backend detail" }, 503);
      return jsonResponse({ status: "success", data: { csrfToken: "recovered-csrf" } });
    }
    if (url.pathname.endsWith("/auth/resend-verification")) {
      return jsonResponse({ status: "success", message: "Verification email sent." });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });

  try {
    await expect(apiClient("/auth/resend-verification", { method: "POST", authMode: "omit", csrf: true, body: "{}" })).rejects.not.toThrow(/SECRET/i);
    await expect(apiClient("/auth/resend-verification", { method: "POST", authMode: "omit", csrf: true, body: "{}" })).rejects.not.toThrow(/SECRET/i);
    await expect(apiClient("/auth/resend-verification", { method: "POST", authMode: "omit", csrf: true, body: "{}" })).resolves.toMatchObject({ status: "success" });
    expect(csrfRequests).toBe(3);
  } finally {
    fetchMock.restore();
  }
});

test("stale CSRF 403 performs one bounded token refresh and retry", async () => {
  const tokens = ["stale-csrf", "fresh-csrf"];
  const postedTokens: string[] = [];
  const fetchMock = installFetchMock((url, init) => {
    if (url.pathname.endsWith("/auth/csrf-token")) {
      return jsonResponse({ status: "success", data: { csrfToken: tokens.shift() } });
    }
    if (url.pathname.endsWith("/cart/items")) {
      const token = new Headers(init.headers).get("X-CSRF-Token") ?? "";
      postedTokens.push(token);
      if (token === "stale-csrf") {
        return jsonResponse({ status: "fail", message: "Invalid CSRF token. Please refresh the page and try again." }, 403);
      }
      return jsonResponse({ status: "success", data: { ok: true } });
    }
    throw new Error(`Unexpected request ${url.pathname}`);
  });

  try {
    await expect(apiClient("/cart/items", { method: "POST", csrf: true, body: "{}" })).resolves.toMatchObject({ status: "success" });
    expect(postedTokens).toEqual(["stale-csrf", "fresh-csrf"]);
  } finally {
    fetchMock.restore();
  }
});

test("proxy uses incoming CSRF pair without duplicate bootstrap and forwards the mutation", async () => {
  const fetchMock = installFetchMock((url, init) => {
    expect(url.pathname).toBe("/api/v1/cart/items");
    const headers = new Headers(init.headers);
    expect(headers.get("X-CSRF-Token")).toBe("incoming-csrf");
    expect(headers.get("Cookie")).toContain("_csrf=incoming-csrf");
    return jsonResponse({ status: "success", data: { ok: true } });
  });

  try {
    const response = await proxyPost(
      new Request("http://frontend.test/api/backend/cart/items", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: "_csrf=incoming-csrf; refreshToken=session",
          "X-CSRF-Token": "incoming-csrf",
        },
        body: "{}",
      }),
      { params: Promise.resolve({ path: ["cart", "items"] }) },
    );
    expect(response.status).toBe(200);
    expect(fetchMock.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual(["POST /api/v1/cart/items"]);
  } finally {
    fetchMock.restore();
  }
});

const supportReplyPath = ["admin", "support", "tickets", "ticket-1", "messages"];

test.describe("contact policy proxy boundary", () => {
  const keys = ["INTERNAL_BACKEND_URL", "ADMIN_API_URL", "NEXT_PUBLIC_API_URL"] as const;
  let saved: Array<string | undefined>;
  const segments = ["AdMiN", "UsErS", "Staff-Ab%2F9", "SeLlEr-CoNtAcT-PeRmIsSiOn"];
  const body = JSON.stringify({ effect: "DENY", expectedRevision: 1, reason: "Synthetic review" });
  const cookie = "accessToken=buyer-secret; refreshToken=buyer-refresh; zogular_admin_session=admin-fixture; _csrf=contact-csrf";
  const request = (method: string, csrf = true, path = segments) => new Request(
    `http://frontend.test/api/backend/${path.map(encodeURIComponent).join("/")}?review=1`, {
      method, headers: { "Content-Type": "application/json", Cookie: cookie,
        ...(csrf ? { "X-CSRF-Token": "contact-csrf" } : {}) },
      ...(method === "GET" || method === "HEAD" ? {} : { body }),
    });

  test.beforeEach(() => {
    saved = keys.map(key => process.env[key]);
    delete process.env.INTERNAL_BACKEND_URL;
    process.env.ADMIN_API_URL = "http://admin.fixture.test/private/v1";
    process.env.NEXT_PUBLIC_API_URL = "http://buyer.fixture.test/public/v1";
  });
  test.afterEach(() => {
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    });
  });

  for (const method of ["GET", "HEAD", "PATCH"]) {
    for (const status of [200, 401, 403, 409, 502, 503]) {
      test(`${method} preserves ${status}, isolates mixed-case admin identity and prohibits caching/redirects`, async () => {
        const payload = { status: status === 200 ? "success" : "fail", message: "Synthetic response" };
        const mock = installFetchMock((url, init) => {
          expect(url.toString()).toBe("http://admin.fixture.test/private/v1/AdMiN/UsErS/Staff-Ab%252F9/SeLlEr-CoNtAcT-PeRmIsSiOn?review=1");
          expect(init.method).toBe(method);
          expect(init.redirect).toBe("error");
          expect(init.cache).toBe("no-store");
          const headers = new Headers(init.headers);
          expect(headers.get("cookie")).toBe("zogular_admin_session=admin-fixture; _csrf=contact-csrf");
          expect(headers.get("authorization")).toBe("Bearer admin-fixture");
          if (method === "PATCH") expect(headers.get("x-csrf-token")).toBe("contact-csrf");
          expect(init.body === undefined ? undefined : new TextDecoder().decode(init.body as ArrayBuffer))
            .toBe(method === "PATCH" ? body : undefined);
          return new Response(method === "HEAD" ? null : JSON.stringify(payload), { status,
            headers: { "Content-Type": "application/json", "Set-Cookie": "fixture_marker=1; Path=/",
              ...(status % 2 ? {} : { "Cache-Control": "public, max-age=600" }) } });
        });
        try {
          const result = await proxyPatch(request(method), { params: Promise.resolve({ path: segments }) });
          expect(result.status).toBe(status);
          expect(result.headers.get("cache-control")).toBe("private, no-store");
          expect(result.headers.getSetCookie()).toEqual(["fixture_marker=1; Path=/"]);
          expect(await result.text()).toBe(method === "HEAD" ? "" : JSON.stringify(payload));
          expect(mock.calls).toHaveLength(1);
        } finally { mock.restore(); }
      });
    }

    test(`${method} upstream rejection is sanitized, private and never retried`, async () => {
      const mock = installFetchMock((_url, init) => {
        expect(init.redirect).toBe("error");
        throw new TypeError("SECRET redirect or transport diagnostic");
      });
      try {
        const result = await proxyGet(request(method), { params: Promise.resolve({ path: segments }) });
        expect(result.status).toBe(method === "PATCH" ? 502 : 503);
        expect(result.headers.get("cache-control")).toBe("private, no-store");
        expect(result.headers.get("location")).toBeNull();
        expect(await result.json()).toEqual({ status: "fail", message: method === "PATCH"
          ? "We could not confirm whether this permission change completed."
          : "We could not load this permission. Please try again." });
        expect(mock.calls).toHaveLength(1);
      } finally { mock.restore(); }
    });
  }

  for (const mode of ["success", "network", "non-ok", "malformed"] as const) {
    test(`contact CSRF preparation ${mode} uses only admin backend with redirect rejection`, async () => {
      const mock = installFetchMock((url, init) => {
        expect(url.origin).toBe("http://admin.fixture.test");
        expect(init.redirect).toBe("error");
        expect(init.cache).toBe("no-store");
        expect(new Headers(init.headers).get("cookie")).not.toMatch(/buyer-secret|buyer-refresh/);
        if (url.pathname === "/private/v1/auth/csrf-token") {
          expect(init.method).toBe("GET");
          if (mode === "network") throw new TypeError("SECRET csrf redirect diagnostic");
          if (mode === "non-ok") return jsonResponse({ message: "SECRET csrf failure" }, 403);
          if (mode === "malformed") return jsonResponse({ data: {} });
          return jsonResponse({ data: { csrfToken: "fresh-contact-csrf" } }, 200,
            { "Set-Cookie": "_csrf=fresh-contact-csrf; Path=/; HttpOnly" });
        }
        expect(mode).toBe("success");
        expect(init.method).toBe("PATCH");
        expect(new Headers(init.headers).get("x-csrf-token")).toBe("fresh-contact-csrf");
        expect(new Headers(init.headers).get("cookie")).toContain("_csrf=fresh-contact-csrf");
        expect(new TextDecoder().decode(init.body as ArrayBuffer)).toBe(body);
        return jsonResponse({ status: "success" });
      });
      try {
        const result = await proxyPatch(request("PATCH", false), { params: Promise.resolve({ path: segments }) });
        expect(result.status).toBe(mode === "success" ? 200 : 503);
        expect(result.headers.get("cache-control")).toBe("private, no-store");
        expect(await result.json()).toEqual(mode === "success" ? { status: "success" }
          : { status: "fail", message: "We could not prepare this secure request. Please try again." });
        expect(mock.calls.map(call => call.method)).toEqual(mode === "success" ? ["GET", "PATCH"] : ["GET"]);
      } finally { mock.restore(); }
    });
  }

  test("contact classification excludes neighboring, encoded and extra-segment paths", async () => {
    const mock = installFetchMock((_url, init) => {
      expect(init.redirect).toBeUndefined();
      return jsonResponse({ status: "success" });
    });
    try {
      for (const path of [segments.slice(0, 3), [...segments, "extra"],
        ["vendor", ...segments.slice(1)], ["admin", "users", "staff", "preferences"],
        ["AdMiN", "%75sers", "staff", segments[3]], ["AdMiN", "UsErS", "a/b", segments[3]]]) {
        const result = await proxyGet(request("GET", true, path), { params: Promise.resolve({ path }) });
        expect(result.headers.get("cache-control")).toBeNull();
      }
      expect(mock.calls).toHaveLength(6);
    } finally { mock.restore(); }
  });
});

const supportReplyAlias = ["AdMiN", "SuPpOrT", "TiCkEtS", "Ticket-Ab%2F9", "MeSsAgEs"];

function supportProxyRequest(method: string, segments = supportReplyPath) {
  const path = segments.map(encodeURIComponent).join("/");
  return new Request(`http://frontend.test/api/backend/${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Cookie: "_csrf=incoming-csrf",
      "X-CSRF-Token": "incoming-csrf",
    },
    body: method === "GET" ? undefined : JSON.stringify({ message: "Synthetic support reply" }),
  });
}

test("proxy Support reply rejects upstream redirects and preserves 201 and 409 responses", async () => {
  for (const [status, payload] of [
    [201, { status: "success", data: { message: { id: "reply-1" } } }],
    [409, { status: "fail", message: "Ticket changed before the reply was recorded" }],
  ] as const) {
    const fetchMock = installFetchMock((url, init) => {
      expect(url.pathname).toBe("/api/v1/admin/support/tickets/ticket-1/messages");
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("X-CSRF-Token")).toBe("incoming-csrf");
      expect(JSON.parse(new TextDecoder().decode(init.body as ArrayBuffer))).toEqual({ message: "Synthetic support reply" });
      return jsonResponse(payload, status);
    });

    try {
      const response = await proxyPost(supportProxyRequest("POST"), { params: Promise.resolve({ path: supportReplyPath }) });
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(payload);
      expect(fetchMock.calls.map(({ method }) => method)).toEqual(["POST"]);
    } finally {
      fetchMock.restore();
    }
  }
});

test("proxy Support reply returns a sanitized unknown outcome on upstream fetch rejection", async () => {
  const fetchMock = installFetchMock(() => {
    throw new TypeError("Synthetic private upstream diagnostic");
  });
  try {
    for (const path of [supportReplyPath, supportReplyAlias]) {
      const response = await proxyPost(supportProxyRequest("POST", path), { params: Promise.resolve({ path }) });
      expect(response.status).toBe(502);
      expect(response.headers.get("Location")).toBeNull();
      expect(await response.json()).toEqual({ status: "fail", message: "We could not confirm whether your reply was sent." });
    }
    expect(fetchMock.calls.map(({ url, method, redirect }) => ({ path: new URL(url).pathname, method, redirect }))).toEqual([
      { path: "/api/v1/admin/support/tickets/ticket-1/messages", method: "POST", redirect: "error" },
      { path: "/api/v1/AdMiN/SuPpOrT/TiCkEtS/Ticket-Ab%252F9/MeSsAgEs", method: "POST", redirect: "error" },
    ]);
  } finally {
    fetchMock.restore();
  }
});

test("proxy leaves redirect behavior unchanged outside the exact Support reply POST", async () => {
  const scope = [
    ["GET", supportReplyPath, proxyGet],
    ["GET", supportReplyAlias, proxyGet],
    ["PATCH", [...supportReplyPath.slice(0, -1), "status"], proxyPatch],
    ["POST", ["vendor", ...supportReplyPath.slice(1)], proxyPost],
    ["POST", ["AdMiN/SuPpOrT", ...supportReplyAlias.slice(2)], proxyPost],
    ["POST", ["AdMiN", "%53uPpOrT", ...supportReplyAlias.slice(2)], proxyPost],
    ["POST", ["AdMiN", "SuPpOrT", "tic\u212Aets", ...supportReplyAlias.slice(3)], proxyPost],
    ["POST", [...supportReplyAlias, "extra"], proxyPost],
  ] as const;
  const fetchMock = installFetchMock((_url, init) => {
    expect(init.redirect).toBeUndefined();
    return jsonResponse({ status: "success" });
  });

  try {
    for (const [method, segments, handler] of scope) {
      const path = [...segments];
      const response = await handler(supportProxyRequest(method, path), { params: Promise.resolve({ path }) });
      expect(response.status).toBe(200);
    }
    expect(fetchMock.calls.map(({ method }) => method)).toEqual(scope.map(([method]) => method));
  } finally {
    fetchMock.restore();
  }
});

const vendorRevisionPath = ["vendor", "products", "product-fixture", "listing-revisions"];
const adminRevisionPath = ["admin", ...vendorRevisionPath.slice(1)];

test("proxy configures listing revision writes without redirects and preserves upstream status and CSRF", async () => {
  const scope = [
    ["POST", vendorRevisionPath, proxyPost, 201],
    ["POST", [...vendorRevisionPath, "attempts"], proxyPost, 201],
    ["PUT", [...vendorRevisionPath, "attempts", "attempt-fixture", "settlement"], proxyPut, 200],
    ["POST", [...vendorRevisionPath, "remediate-category"], proxyPost, 200],
    ["POST", [...vendorRevisionPath, "revision-fixture", "withdraw"], proxyPost, 200],
    ["POST", [...adminRevisionPath, "revision-fixture", "decisions"], proxyPost, 409],
  ] as const;
  for (const [method, segments, handler, status] of scope) {
    const path = [...segments];
    const fetchMock = installFetchMock((url, init) => {
      expect(url.pathname).toBe("/api/v1/" + path.join("/"));
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("X-CSRF-Token")).toBe("incoming-csrf");
      return jsonResponse({ status: "fixture" }, status);
    });
    try {
      const result = await handler(supportProxyRequest(method, path), { params: Promise.resolve({ path }) });
      expect(result.status).toBe(status);
      expect(await result.json()).toEqual({ status: "fixture" });
      expect(fetchMock.calls.map(call => call.method)).toEqual([method]);
    } finally {
      fetchMock.restore();
    }
  }
});

test("proxy keeps a listing revision upstream failure uncertain and leaves unrelated behavior unchanged", async () => {
  const failure = installFetchMock(() => { throw new TypeError("Fixture upstream diagnostic"); });
  try {
    const path = ["VeNdOr", "PrOdUcTs", "Product-Fixture", "LiStInG-ReViSiOnS", "AtTeMpTs"];
    const result = await proxyPost(supportProxyRequest("POST", path), { params: Promise.resolve({ path }) });
    expect(result.status).toBe(502);
    expect(await result.json()).toEqual({
      status: "fail", message: "We could not confirm whether this listing revision action completed.",
    });
    expect(failure.calls.map(({ redirect }) => redirect)).toEqual(["error"]);
  } finally {
    failure.restore();
  }
  const success = installFetchMock((_url, init) => {
    expect(init.redirect).toBeUndefined();
    return jsonResponse({ status: "success" });
  });
  try {
    const scope = [
      ["GET", [...vendorRevisionPath, "attempts"], proxyGet],
      ["GET", [...adminRevisionPath, "revision-fixture"], proxyGet],
      ["POST", ["admin", "content", "homepage-banners"], proxyPost],
      ["POST", [...vendorRevisionPath, "unknown"], proxyPost],
      ["PUT", [...vendorRevisionPath, "attempts", "attempt-fixture"], proxyPut],
    ] as const;
    for (const [method, segments, handler] of scope) {
      const path = [...segments];
      const response = await handler(supportProxyRequest(method, path), { params: Promise.resolve({ path }) });
      expect(response.status).toBe(200);
    }
    expect(success.calls).toHaveLength(scope.length);
  } finally {
    success.restore();
  }
});

test("proxy bootstraps anonymous CSRF and fails closed when CSRF cannot be prepared", async () => {
  for (const mode of ["success", "non-ok", "malformed", "network"] as const) {
    let forwarded = false;
    const fetchMock = installFetchMock((url, init) => {
      if (url.pathname.endsWith("/auth/csrf-token")) {
        if (mode === "non-ok") return jsonResponse({ status: "fail", message: "SECRET csrf failure" }, 503);
        if (mode === "malformed") return jsonResponse({ status: "success", data: {} });
        if (mode === "network") throw new Error("SECRET network failure");
        return jsonResponse(
          { status: "success", data: { csrfToken: "anonymous-csrf" } },
          200,
          { "Set-Cookie": "_csrf=anonymous-csrf; Path=/; HttpOnly; SameSite=Lax" },
        );
      }
      if (url.pathname.endsWith("/auth/register")) {
        forwarded = true;
        const headers = new Headers(init.headers);
        expect(headers.get("X-CSRF-Token")).toBe("anonymous-csrf");
        expect(headers.get("Cookie")).toContain("_csrf=anonymous-csrf");
        return jsonResponse({ status: "success", message: "Account created." }, 201);
      }
      throw new Error(`Unexpected request ${url.pathname}`);
    });

    try {
      const response = await proxyPost(
        new Request("http://frontend.test/api/backend/auth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
        { params: Promise.resolve({ path: ["auth", "register"] }) },
      );
      if (mode === "success") {
        expect(response.status).toBe(201);
        expect(forwarded).toBe(true);
      } else {
        expect(response.status).toBe(503);
        expect(forwarded).toBe(false);
        await expect(response.json()).resolves.toEqual({
          status: "fail",
          message: "We could not prepare this secure request. Please try again.",
        });
      }
    } finally {
      fetchMock.restore();
    }
  }
});

test("auth CSRF hardening stays in the approved files and direct-backend mode is covered", () => {
  const authSource = fs.readFileSync(path.resolve("src/services/auth.ts"), "utf8");
  const apiSource = fs.readFileSync(path.resolve("src/services/api.ts"), "utf8");
  const proxySource = fs.readFileSync(path.resolve("src/app/api/backend/[...path]/route.ts"), "utf8");

  expect(authSource).toMatch(/csrf:\s*true,\s*body:\s*JSON\.stringify\(input\)/);
  expect(apiSource).toContain("csrfTokenPromise = null;");
  expect(proxySource).toContain("CSRF_PREPARE_ERROR_RESPONSE");
  expect(proxySource).toContain("hasUsableIncomingCsrf(request, requestCookie)");
  expect(proxySource).toContain("return NextResponse.json(CSRF_PREPARE_ERROR_RESPONSE, { status: 503, headers: contactHeaders });");
});
