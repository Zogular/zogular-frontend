import { expect, test } from "@playwright/test";
import { resetApiClientSecurityStateForTests } from "../src/services/api";
import { getBuyerOrderIssueStatus, submitBuyerOrderIssue } from "../src/services/buyer-order-issues";
import { GET as proxyGet, POST as proxyPost } from "../src/app/api/backend/[...path]/route";

const scope = {
  orderId: "00000000-0000-4000-8000-000000000001",
  orderItemId: "00000000-0000-4000-8000-000000000002",
};
const form = { basis: "ORDER_PROBLEM", details: "Wrong item received" } as const;
const issue = {
  id: "00000000-0000-4000-8000-000000000003", orderItemId: scope.orderItemId, basis: form.basis,
  openedAt: "2026-11-29T09:04:00.000Z",
};
const envelope = (value: unknown) => Response.json({ status: "success", data: { issue: value } });

function withFetch(verify: () => Promise<void>, fixture: typeof fetch) {
  return async () => {
    const before = globalThis.fetch;
    resetApiClientSecurityStateForTests();
    globalThis.fetch = fixture;
    try { await verify(); } finally { globalThis.fetch = before; resetApiClientSecurityStateForTests(); }
  };
}

test("issue status asks for the exact line with no cache and preserves observed absence", async () => {
  await withFetch(async () => {
    await expect(getBuyerOrderIssueStatus(scope)).resolves.toBeNull();
  }, async (input, init) => {
    expect(new URL(String(input)).pathname).toBe(`/api/v1/orders/${scope.orderId}/items/${scope.orderItemId}/issues`);
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.cache).toBe("no-store");
    expect(init?.redirect).toBe("error");
    return envelope(null);
  })();
});

test("read status rejects a cross-line or expanded payload, and does not equate a 404 with absence", async () => {
  const unrelated = { ...issue, orderItemId: issue.id, closedAt: null };
  for (const payload of [unrelated, { ...issue, closedAt: null, details: "private" }]) {
    await withFetch(async () => {
      await expect(getBuyerOrderIssueStatus(scope)).rejects.toMatchObject({ status: 502 });
    }, async () => envelope(payload))();
  }
  await withFetch(async () => {
    await expect(getBuyerOrderIssueStatus(scope)).rejects.toMatchObject({ status: 404 });
  }, async () => Response.json({ status: "fail", message: "Not found" }, { status: 404 }))();
});

test("an ambiguous write can be checked with GET without replaying the POST", async () => {
  const calls: string[] = [];
  await withFetch(async () => {
    await expect(submitBuyerOrderIssue(scope, form)).rejects.toMatchObject({ status: 503 });
    await expect(getBuyerOrderIssueStatus(scope)).resolves.toEqual({ ...issue, closedAt: null });
    expect(calls).toEqual(["csrf", "POST", "GET"]);
  }, async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith("/auth/csrf-token")) {
      calls.push("csrf");
      return Response.json({ status: "success", data: { csrfToken: "synthetic-token" } });
    }
    expect(pathname).toBe(`/api/v1/orders/${scope.orderId}/items/${scope.orderItemId}/issues`);
    calls.push(init?.method ?? "GET");
    if (init?.method === "POST") {
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("X-CSRF-Token")).toBe("synthetic-token");
      expect(JSON.parse(String(init.body))).toEqual(form);
      throw new Error("Transport failed after dispatch");
    }
    return envelope({ ...issue, closedAt: null });
  })();
});

test("proxy does not follow issue redirects and does not cache issue responses", async () => {
  const segments = ["OrDeRs", scope.orderId, "ItEmS", scope.orderItemId, "IsSuEs"];
  const url = `http://frontend.test/api/backend/${segments.join("/")}`;
  const forwarded: string[] = [];
  await withFetch(async () => {
    const read = await proxyGet(new Request(url), { params: Promise.resolve({ path: segments }) });
    expect(read.status).toBe(200);
    expect(read.headers.get("Cache-Control")).toBe("private, no-store");
    const submitted = await proxyPost(new Request(url, {
      method: "POST", headers: { Cookie: "_csrf=synthetic", "X-CSRF-Token": "synthetic" }, body: JSON.stringify(form),
    }), { params: Promise.resolve({ path: segments }) });
    expect(submitted.status).toBe(502);
    expect(submitted.headers.get("Cache-Control")).toBe("private, no-store");
    expect(submitted.headers.get("Location")).toBeNull();
    expect(await submitted.json()).toEqual({ status: "fail",
      message: "We couldn't confirm that your issue was submitted. Check its status before trying again." });
    const failedRead = await proxyGet(new Request(url), { params: Promise.resolve({ path: segments }) });
    expect(failedRead.status).toBe(502);
    expect(failedRead.headers.get("Cache-Control")).toBe("private, no-store");
    expect(failedRead.headers.get("Location")).toBeNull();
    expect(await failedRead.json()).toEqual({ status: "fail", message: "We couldn't check your issue status. Please try again." });
    expect(forwarded).toEqual(["GET", "POST", "GET"]);
  }, async (input, init) => {
    expect(new URL(String(input)).pathname).toBe(`/api/v1/${segments.join("/")}`);
    expect(init?.redirect).toBe("error");
    forwarded.push(init?.method ?? "GET");
    if (forwarded.length > 1) throw new TypeError("Private upstream redirect diagnostic");
    return envelope(null);
  })();
});

test("CSRF and authentication denial cannot refresh and replay a report", async () => {
  for (const status of [401, 403]) {
    const calls: string[] = [];
    await withFetch(async () => {
      await expect(submitBuyerOrderIssue(scope, form)).rejects.toMatchObject({ status });
      expect(calls).toEqual(["csrf", "POST"]);
    }, async (input, init) => {
      if (new URL(String(input)).pathname.endsWith("/auth/csrf-token")) {
        calls.push("csrf");
        return Response.json({ status: "success", data: { csrfToken: "synthetic-token" } });
      }
      calls.push(init?.method ?? "GET");
      return Response.json({ status: "fail", message: status === 403 ? "Invalid CSRF token." : "Sign in" }, { status });
    })();
  }
});

test("client rejects wrong scope, invalid input, and mismatched acknowledgements", async () => {
  await withFetch(async () => {
    await expect(submitBuyerOrderIssue({ ...scope, orderItemId: "product-not-a-line" }, form)).rejects.toMatchObject({ status: 400 });
    await expect(submitBuyerOrderIssue(scope, { ...form, details: "item\0text" })).rejects.toMatchObject({ status: 400 });
  }, async () => { throw new Error("No fetch should happen"); })();
  await withFetch(async () => {
    await expect(submitBuyerOrderIssue(scope, form)).rejects.toMatchObject({ status: 502 });
  }, async input => new URL(String(input)).pathname.endsWith("/auth/csrf-token")
    ? Response.json({ status: "success", data: { csrfToken: "synthetic-token" } })
    : envelope({ ...issue, basis: "VOLUNTARY_RETURN" }))();
});
