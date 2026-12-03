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

test("proxy sends admin contact decisions once and does not disclose transport errors", async () => {
  const path = ["admin", "seller-business-contact-requests", "fixture-request", "decision"];
  const fetchMock = installFetchMock((_url, init) => {
    expect(init.redirect).toBe("error");
    throw new TypeError("fixture internal diagnostic");
  });
  try {
    const result = await proxyPost(supportProxyRequest("POST", path), { params: Promise.resolve({ path }) });
    expect(result.status).toBe(502);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(await result.json()).toEqual({
      status: "fail", message: "We could not confirm whether the contact review was saved.",
    });
    expect(fetchMock.calls.map(({ method }) => method)).toEqual(["POST"]);
  } finally {
    fetchMock.restore();
  }
});

test("proxy makes contact review success, denial, conflict and CSRF failure non-cacheable", async () => {
  const base = ["admin", "seller-business-contact-requests"];
  const decision = [...base, "fixture-request", "decision"];
  for (const [method, path, handler, status] of [
    ["GET", [...base, "fixture-request"], proxyGet, 200],
    ["GET", [...base, "capability"], proxyGet, 403],
    ["POST", decision, proxyPost, 409],
  ] as const) {
    const fetchMock = installFetchMock(() => Response.json({ status: "fixture" }, {
      status, headers: { "Cache-Control": "public, max-age=600" },
    }));
    try {
      const segments = [...path];
      const result = await handler(supportProxyRequest(method, segments), { params: Promise.resolve({ path: segments }) });
      expect(result.status).toBe(status);
      expect(result.headers.get("cache-control")).toBe("private, no-store");
    } finally {
      fetchMock.restore();
    }
  }
  const refusal = installFetchMock(() => jsonResponse({ status: "fail" }, 503));
  try {
    const request = new Request("http://frontend.test/api/backend/" + decision.join("/"), { method: "POST", body: "{}" });
    const result = await proxyPost(request, { params: Promise.resolve({ path: decision }) });
    expect(result.status).toBe(503);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(refusal.calls.map(({ method }) => method)).toEqual(["GET"]);
  } finally {
    refusal.restore();
  }
});

test("case-insensitive contact review uses admin backend and keeps buyer cookies out", async () => {
  const keys = ["INTERNAL_BACKEND_URL", "ADMIN_API_URL", "NEXT_PUBLIC_API_URL"] as const;
  const before = keys.map((key) => process.env[key]);
  delete process.env.INTERNAL_BACKEND_URL;
  process.env.ADMIN_API_URL = "http://admin-backend.example.test/api/v1";
  process.env.NEXT_PUBLIC_API_URL = "http://buyer-backend.example.test/api/v1";
  const fetchMock = installFetchMock((url, init) => {
    expect(url.origin).toBe("http://admin-backend.example.test");
    const headers = new Headers(init.headers);
    expect(headers.get("cookie")).not.toContain("accessToken=");
    expect(headers.get("cookie")).not.toContain("refreshToken=");
    expect(headers.get("authorization")).toBe("Bearer synthetic-admin");
    return jsonResponse({ status: "success" });
  });
  try {
    const path = ["AdMiN", "SeLlEr-BuSiNeSs-CoNtAcT-ReQuEsTs", "capability"];
    const local = new Request(`http://frontend.test/api/backend/${path.join("/")}`, {
      headers: { cookie: "accessToken=fixture-buyer; refreshToken=fixture-refresh; zogular_admin_session=synthetic-admin" },
    });
    const result = await proxyGet(local, { params: Promise.resolve({ path }) });
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(fetchMock.calls).toHaveLength(1);
  } finally {
    fetchMock.restore();
    keys.forEach((key, index) => {
      const value = before[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
});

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
  expect(proxySource).toContain("return NextResponse.json(CSRF_PREPARE_ERROR_RESPONSE, { status: 503 });");
});
