import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { expect, test, type Page } from "@playwright/test";
import { ApiError, resetApiClientSecurityStateForTests } from "@/services/api";
import { storeAuthSession, clearStoredAuthSession } from "@/services/auth-session";
import { cancelBuyerOrder, getInvoiceById, OrderContractError, parseBuyerCanCancel } from "@/services/orders";
import type { BackendOrder, BackendOrderStatus } from "@/types/backend-order";
import { containAuditNetwork } from "./helpers/ui-audit-checks";

const FRONTEND_PORT = 3324;
const BACKEND_PORT = 3325;
const FRONTEND_ORIGIN = `http://127.0.0.1:${FRONTEND_PORT}`;
const BACKEND_ORIGIN = `http://127.0.0.1:${BACKEND_PORT}`;
const runBrowserSuite = Boolean(process.env.BUYER_CANCEL_BASE_URL);

test.use({ channel: "chrome" });

function makeBackendOrder(overrides: Omit<Partial<BackendOrder>, "buyerActions"> & { buyerActions?: unknown } = {}): Record<string, unknown> {
  return {
    id: "ord-1",
    orderNumber: "ZG-1001",
    userId: "buyer-1",
    status: "PENDING",
    totalAmount: 250,
    paymentMethod: "CASH_ON_DELIVERY",
    paymentCollectionMode: "UPFRONT_COMMITMENT_FEE",
    deliveryFeeAmount: 35,
    cashDueOnDelivery: 250,
    grandTotalAmount: 285,
    commitmentFeeStatus: "PENDING",
    shippingAddress: {
      fullName: "Chanda Mwamba",
      phone: "+260971000111",
      address: "Plot 12, Kabulonga",
      area: "Kabulonga",
      city: "Lusaka",
    },
    deliveryMethod: "STANDARD",
    createdAt: "2026-11-27T10:00:00.000Z",
    updatedAt: "2026-11-27T10:00:00.000Z",
    items: [
      {
        id: "item-1",
        productId: "prod-1",
        quantity: 1,
        price: 250,
        lineTotal: 250,
        vendorId: "vendor-1",
        vendorStatus: "PENDING",
        product: { id: "prod-1", title: "Maize Meal 25kg", slug: "maize-meal-25kg" },
      },
    ],
    buyerActions: { canCancel: true },
    ...overrides,
  };
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function installBrowserGlobals(userId = "buyer-1") {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const events: string[] = [];
  const win = {
    location: { origin: "http://127.0.0.1:3000" },
    localStorage,
    sessionStorage,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent(event: Event) {
      events.push(event.type);
      return true;
    },
  };
  Object.defineProperty(globalThis, "window", { value: win, configurable: true });
  Object.defineProperty(globalThis, "localStorage", { value: localStorage, configurable: true });
  Object.defineProperty(globalThis, "sessionStorage", { value: sessionStorage, configurable: true });
  storeAuthSession({
    user: {
      id: userId,
      email: "buyer@example.test",
      firstName: "Chanda",
      lastName: "Mwamba",
    },
  });
  return {
    clearAuth: () => clearStoredAuthSession(),
    switchUser: (nextId: string) =>
      storeAuthSession({
        user: {
          id: nextId,
          email: `${nextId}@example.test`,
          firstName: "Other",
          lastName: "Buyer",
        },
      }),
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test.describe("buyer order cancellation contract & transport", () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;

  test.afterEach(() => {
    globalThis.fetch = originalFetch;
    resetApiClientSecurityStateForTests();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true });
    }
  });

  test("parseBuyerCanCancel fails closed for missing or non-boolean true values", () => {
    expect(parseBuyerCanCancel(null)).toBe(false);
    expect(parseBuyerCanCancel({})).toBe(false);
    expect(parseBuyerCanCancel({ buyerActions: null })).toBe(false);
    expect(parseBuyerCanCancel({ buyerActions: [] })).toBe(false);
    expect(parseBuyerCanCancel({ buyerActions: {} })).toBe(false);
    expect(parseBuyerCanCancel({ buyerActions: { canCancel: false } })).toBe(false);
    expect(parseBuyerCanCancel({ buyerActions: { canCancel: "true" } })).toBe(false);
    expect(parseBuyerCanCancel({ buyerActions: { canCancel: 1 } })).toBe(false);
    expect(parseBuyerCanCancel({ buyerActions: { canCancel: true } })).toBe(true);
  });

  test("identical processing status can carry opposite server-issued canCancel flags", async () => {
    installBrowserGlobals();
    resetApiClientSecurityStateForTests();

    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      return jsonResponse({
        status: "success",
        data: {
          order: makeBackendOrder({
            id: call === 1 ? "ord-a" : "ord-b",
            status: "PROCESSING",
            buyerActions: { canCancel: call === 1 },
          }),
        },
      });
    }) as typeof fetch;

    const first = await getInvoiceById("ord-a");
    const second = await getInvoiceById("ord-b");
    expect(first.status).toBe("processing");
    expect(second.status).toBe("processing");
    expect(first.canCancel).toBe(true);
    expect(second.canCancel).toBe(false);
  });

  test("closed orders retain distinct statuses and reject a contradictory cancellation grant", async () => {
    installBrowserGlobals();
    resetApiClientSecurityStateForTests();

    for (const [rawStatus, status] of [["CANCELLED", "cancelled"], ["REFUNDED", "refunded"]] as const) {
      globalThis.fetch = async () => jsonResponse({
        status: "success",
        data: { order: makeBackendOrder({ status: rawStatus, buyerActions: { canCancel: true } }) },
      });

      const invoice = await getInvoiceById("ord-1");
      expect(invoice).toMatchObject({ status, rawStatus, canCancel: false });
    }
  });

  test("cancelBuyerOrder sends one CSRF-protected POST and rejects mismatched ID, active status, or canCancel=true", async () => {
    installBrowserGlobals();
    resetApiClientSecurityStateForTests();

    const calls: Array<{ url: string; method: string; csrf: string | null; body: unknown }> = [];
    let scenario:
      | "ok"
      | "wrong-id"
      | "not-cancelled"
      | "still-cancellable"
      | "missing-actions"
      | "null-can-cancel"
      | "string-false-can-cancel" = "ok";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/auth/csrf-token")) {
        return jsonResponse({ csrfToken: "csrf-1" });
      }
      const headers = new Headers(init?.headers);
      calls.push({ url, method, csrf: headers.get("x-csrf-token"), body: init?.body });

      if (scenario === "wrong-id") {
        return jsonResponse({
          status: "success",
          message: "Order cancelled",
          data: { order: makeBackendOrder({ id: "ord-other", status: "CANCELLED", buyerActions: { canCancel: false } }) },
        });
      }
      if (scenario === "not-cancelled") {
        return jsonResponse({
          status: "success",
          message: "Order cancelled",
          data: { order: makeBackendOrder({ id: "ord-1", status: "PENDING", buyerActions: { canCancel: false } }) },
        });
      }
      if (scenario === "still-cancellable") {
        return jsonResponse({
          status: "success",
          message: "Order cancelled",
          data: { order: makeBackendOrder({ id: "ord-1", status: "CANCELLED", buyerActions: { canCancel: true } }) },
        });
      }
      if (scenario === "missing-actions") {
        return jsonResponse({
          status: "success",
          message: "Order cancelled",
          data: { order: makeBackendOrder({ id: "ord-1", status: "CANCELLED", buyerActions: undefined }) },
        });
      }
      if (scenario === "null-can-cancel") {
        return jsonResponse({
          status: "success",
          message: "Order cancelled",
          data: { order: makeBackendOrder({ id: "ord-1", status: "CANCELLED", buyerActions: { canCancel: null } }) },
        });
      }
      if (scenario === "string-false-can-cancel") {
        return jsonResponse({
          status: "success",
          message: "Order cancelled",
          data: { order: makeBackendOrder({ id: "ord-1", status: "CANCELLED", buyerActions: { canCancel: "false" } }) },
        });
      }

      return jsonResponse({
        status: "success",
        message: "Order cancelled",
        data: { order: makeBackendOrder({ id: "ord-1", status: "CANCELLED", buyerActions: { canCancel: false } }) },
      });
    }) as typeof fetch;

    const ok = await cancelBuyerOrder("ord-1");
    expect(ok.rawStatus).toBe("CANCELLED");
    expect(ok.status).toBe("cancelled");
    expect(ok.canCancel).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: "POST",
      csrf: "csrf-1",
      body: undefined,
    });
    expect(calls[0]?.url).toContain("/orders/ord-1/cancel");

    for (const bad of [
      "wrong-id",
      "not-cancelled",
      "still-cancellable",
      "missing-actions",
      "null-can-cancel",
      "string-false-can-cancel",
    ] as const) {
      scenario = bad;
      await expect(cancelBuyerOrder("ord-1")).rejects.toBeInstanceOf(OrderContractError);
    }
  });

  test("cancelBuyerOrder never auto-replays on 401, CSRF 403, or mid-CSRF session change", async () => {
    const authControl = installBrowserGlobals();
    resetApiClientSecurityStateForTests();

    let postCount = 0;
    let mode: "401" | "csrf403" | "session-change" = "401";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/auth/csrf-token")) {
        if (mode === "session-change") {
          authControl.switchUser("buyer-2");
        }
        return jsonResponse({ csrfToken: "csrf-token-val" });
      }
      if (url.endsWith("/auth/refresh-token")) {
        return jsonResponse({ status: "success" });
      }
      if (url.includes("/orders/ord-1/cancel") && method === "POST") {
        postCount += 1;
        if (mode === "401") return jsonResponse({ status: "fail", message: "Unauthorized" }, 401);
        return jsonResponse({ status: "fail", message: "Invalid CSRF token" }, 403);
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    await expect(cancelBuyerOrder("ord-1")).rejects.toMatchObject({ status: 401 });
    expect(postCount).toBe(1);

    postCount = 0;
    mode = "csrf403";
    await expect(cancelBuyerOrder("ord-1")).rejects.toMatchObject({ status: 403 });
    expect(postCount).toBe(1);

    postCount = 0;
    mode = "session-change";
    resetApiClientSecurityStateForTests();
    await expect(cancelBuyerOrder("ord-1")).rejects.toBeInstanceOf(ApiError);
    expect(postCount).toBe(0);
  });
});

async function checkPort(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const tester = net.createServer();
    tester.once("error", reject);
    tester.once("listening", () => tester.close((error) => error ? reject(error) : resolve()));
    tester.listen({ port, host: "127.0.0.1", exclusive: true });
  });
}

type FrontendStartup = Pick<ChildProcess, "stdout" | "exitCode" | "signalCode"> & {
  once(event: "error" | "close", listener: () => void): unknown;
  off(event: "error" | "close", listener: () => void): unknown;
};

async function waitForServer(
  url: string,
  child: FrontendStartup,
  timeoutMs = 45_000,
): Promise<void> {
  if (!child.stdout) throw new Error("Missing buyer fixture frontend startup stream.");
  const deadline = Date.now() + timeoutMs;
  let listening = false;
  let failed = false;
  let tail = "";
  const stopped = () => { failed = true; };
  const alive = () => !failed && child.exitCode === null && child.signalCode === null;
  const onOutput = (chunk: string) => {
    if (listening) return;
    const message = tail + chunk;
    // The installed production CLI emits this banner after its own listener binds.
    listening = /(?:^|\n)[^\r\n]{0,12}Ready in \d/.test(stripVTControlCharacters(message));
    tail = listening ? "" : message.slice(-256);
  };
  child.once("error", stopped);
  child.once("close", stopped);
  child.stdout.setEncoding("utf8").on("data", onOutput);
  try {
    while (Date.now() < deadline && alive()) {
      if (listening) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(Math.min(1000, remaining)) }).catch(() => null);
        const htmlReady = response?.status === 200 && response.headers.get("content-type")?.startsWith("text/html");
        await response?.body?.cancel();
        if (htmlReady && alive()) return;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now()))));
    }
    throw new Error("Owned buyer fixture frontend did not become ready.");
  } finally {
    child.off("error", stopped);
    child.off("close", stopped);
    child.stdout.off("data", onOutput);
  }
}

async function closesWithin(closed: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      closed.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function stopFrontend(
  child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "kill">,
  closed: Promise<void>,
  timeoutMs = 3000,
): Promise<void> {
  const isRunning = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  if (isRunning()) child.kill("SIGTERM");
  if (await closesWithin(closed, timeoutMs)) return;
  if (isRunning()) child.kill("SIGKILL");
  if (!await closesWithin(closed, timeoutMs)) throw new Error("Buyer fixture frontend close was not observed.");
}

test.describe("buyer order cancellation fixture lifecycle", () => {
  test("waits for close, escalates an unclosed child, and fails if closure cannot be proved", async () => {
    for (const closure of ["SIGTERM", "SIGKILL", null] as const) {
      let resolveClose!: () => void;
      const closed = new Promise<void>((resolve) => { resolveClose = resolve; });
      const signals: Array<NodeJS.Signals | number | undefined> = [];
      const child = {
        pid: 1,
        exitCode: null,
        signalCode: null,
        kill(signal?: NodeJS.Signals | number) {
          signals.push(signal);
          if (signal === closure) resolveClose();
          return true;
        },
      };
      const stopping = stopFrontend(child, closed, 15);
      if (!closure) await expect(stopping).rejects.toThrow("frontend close was not observed");
      else await stopping;
      expect(signals).toEqual(closure === "SIGTERM" ? ["SIGTERM"] : ["SIGTERM", "SIGKILL"]);
    }
  });

  test("fails the vacancy check without affecting an occupied loopback listener", async () => {
    const fixture = net.createServer();
    await new Promise<void>((resolve, reject) => {
      fixture.once("error", reject);
      fixture.listen({ port: 0, host: "127.0.0.1", exclusive: true }, resolve);
    });
    const address = fixture.address();
    if (!address || typeof address === "string") throw new Error("Missing test listener port.");
    try {
      await expect(checkPort(address.port)).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(fixture.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => fixture.close((error) => error ? reject(error) : resolve()));
    }
    await checkPort(address.port);
  });

  test("does not admit another loopback listener before the owned child announces readiness", async () => {
    let requests = 0;
    const foreign = http.createServer((_req, res) => {
      requests++;
      res.writeHead(200, { "Content-Type": "text/html" }).end("<p>Unrelated fixture</p>");
    });
    await new Promise<void>((resolve, reject) => {
      foreign.once("error", reject);
      foreign.listen({ port: 0, host: "127.0.0.1", exclusive: true }, resolve);
    });
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdout, exitCode: null, signalCode: null });
    try {
      const address = foreign.address();
      if (!address || typeof address === "string") throw new Error("Missing test listener port.");
      const pending = waitForServer(`http://127.0.0.1:${address.port}/auth/login`, child, 30);
      child.emit("close");
      await expect(pending).rejects.toThrow("Owned buyer fixture frontend did not become ready");
      expect(requests).toBe(0);
      expect(foreign.listening).toBe(true);
    } finally {
      stdout.destroy();
      await new Promise<void>((resolve, reject) => foreign.close((error) => error ? reject(error) : resolve()));
    }
  });
});

test.describe("buyer order cancellation browser acceptance", () => {
  test.skip(!runBrowserSuite, "BUYER_CANCEL_BASE_URL is required for installed-Chrome acceptance.");
  test.describe.configure({ mode: "serial", timeout: 120_000 });
  test.use({ serviceWorkers: "block" });
  test.beforeEach(async ({ context }) => {
    await containAuditNetwork(context, [FRONTEND_ORIGIN]);
  });

  let backendServer: http.Server | null = null;
  let frontendProcess: ChildProcess | null = null;
  let frontendClosed: Promise<void> | null = null;
  let portsPrechecked = false;
  const heldResponses = new Set<http.ServerResponse>();

  let ordersById: Record<string, Record<string, unknown>> = {};
  let cancelOutcome:
    | "success"
    | "csrf-then-success"
    | "forbidden403"
    | "unauthorized401"
    | "reconcile-401"
    | "ambiguous-string-false"
    | "conflict409"
    | "conflict409-still-eligible"
    | "ambiguous500-cancelled"
    | "ambiguous500-refunded"
    | "ambiguous502-pending"
    | "delayed-success" = "success";
  let forceGetUnauthorized = false;
  let cancelPostCount = 0;
  let getOrderCount = 0;
  let csrfAttempts = 0;
  let releaseDelayedCancel: (() => void) | null = null;

  function resetFixtureState() {
    ordersById = {
      "ord-1": makeBackendOrder({ id: "ord-1", orderNumber: "ZG-1001", status: "PENDING", buyerActions: { canCancel: true } }),
      "ord-2": makeBackendOrder({ id: "ord-2", orderNumber: "ZG-1002", status: "CONFIRMED", buyerActions: { canCancel: true } }),
      "ord-blocked": makeBackendOrder({ id: "ord-blocked", orderNumber: "ZG-1003", status: "PROCESSING", buyerActions: { canCancel: false } }),
      "ord-malformed": makeBackendOrder({ id: "ord-malformed", orderNumber: "ZG-1004", status: "PENDING", buyerActions: "true" }),
    };
    cancelOutcome = "success";
    forceGetUnauthorized = false;
    cancelPostCount = 0;
    getOrderCount = 0;
    csrfAttempts = 0;
    releaseDelayedCancel = null;
  }

  test.beforeAll(async ({}, testInfo) => {
    testInfo.setTimeout(120_000);
    resetFixtureState();
    await checkPort(FRONTEND_PORT);
    await checkPort(BACKEND_PORT);
    portsPrechecked = true;

    backendServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", BACKEND_ORIGIN);
      res.setHeader("content-type", "application/json");
      const cookieHeader = req.headers.cookie ?? "";
      const hasSessionCookie = cookieHeader.includes("accessToken=fixture-buyer-token");

      if (url.pathname === "/api/v1/auth/csrf-token") {
        csrfAttempts += 1;
        res.setHeader("set-cookie", `_csrf=csrf-cookie-${csrfAttempts}; Path=/; HttpOnly; SameSite=Lax`);
        res.end(JSON.stringify({ csrfToken: `fixture-csrf-${csrfAttempts}` }));
        return;
      }
      if (url.pathname === "/api/v1/auth/login" && req.method === "POST") {
        res.setHeader("set-cookie", "accessToken=fixture-buyer-token; Path=/; HttpOnly; SameSite=Lax");
        res.end(
          JSON.stringify({
            status: "success",
            data: {
              user: {
                id: "buyer-1",
                email: "buyer@example.test",
                firstName: "Chanda",
                lastName: "Mwamba",
                role: "CUSTOMER",
              },
            },
          }),
        );
        return;
      }
      if (url.pathname === "/api/v1/auth/logout" && req.method === "POST") {
        res.setHeader("set-cookie", "accessToken=; Path=/; Max-Age=0");
        res.end(JSON.stringify({ status: "success" }));
        return;
      }
      if (url.pathname === "/api/v1/user/me" || url.pathname === "/api/v1/auth/me") {
        if (!hasSessionCookie) {
          res.writeHead(401).end(JSON.stringify({ status: "fail", message: "Not authenticated" }));
          return;
        }
        res.end(
          JSON.stringify({
            status: "success",
            data: {
              user: {
                id: "buyer-1",
                email: "buyer@example.test",
                firstName: "Chanda",
                lastName: "Mwamba",
                role: "CUSTOMER",
              },
            },
          }),
        );
        return;
      }
      if (url.pathname === "/api/v1/orders" && req.method === "GET") {
        if (!hasSessionCookie) {
          res.writeHead(401).end(JSON.stringify({ status: "fail" }));
          return;
        }
        const orders = Object.values(ordersById);
        res.end(
          JSON.stringify({
            status: "success",
            results: orders.length,
            data: { orders },
            pagination: { total: orders.length, page: 1, limit: 20, pages: 1 },
          }),
        );
        return;
      }
      const orderGetMatch = url.pathname.match(/^\/api\/v1\/orders\/([^/]+)$/);
      if (orderGetMatch && req.method === "GET") {
        getOrderCount += 1;
        if (!hasSessionCookie || forceGetUnauthorized) {
          res.writeHead(401).end(JSON.stringify({ status: "fail", message: "Session expired" }));
          return;
        }
        const order = ordersById[orderGetMatch[1]];
        if (!order) {
          res.writeHead(404).end(JSON.stringify({ status: "fail", message: "Order not found" }));
          return;
        }
        res.end(JSON.stringify({ status: "success", data: { order } }));
        return;
      }
      const orderCancelMatch = url.pathname.match(/^\/api\/v1\/orders\/([^/]+)\/cancel$/);
      if (orderCancelMatch && req.method === "POST") {
        cancelPostCount += 1;
        if (!hasSessionCookie) {
          res.writeHead(401).end(JSON.stringify({ status: "fail", message: "Session expired" }));
          return;
        }
        const orderId = orderCancelMatch[1];
        const current = ordersById[orderId];
        if (!current) {
          res.writeHead(404).end(JSON.stringify({ status: "fail", message: "Order not found" }));
          return;
        }

        const completeSuccess = () => {
          const updated = {
            ...current,
            status: "CANCELLED" as BackendOrderStatus,
            buyerActions: { canCancel: false },
          };
          ordersById[orderId] = updated;
          res.end(JSON.stringify({ status: "success", message: "Order cancelled", data: { order: updated } }));
        };

        if (cancelOutcome === "delayed-success") {
          heldResponses.add(res);
          res.once("close", () => heldResponses.delete(res));
          releaseDelayedCancel = completeSuccess;
          return;
        }
        if (cancelOutcome === "csrf-then-success" && cancelPostCount === 1) {
          res.writeHead(403).end(JSON.stringify({ status: "fail", message: "Invalid CSRF token" }));
          return;
        }
        if (cancelOutcome === "forbidden403") {
          res.writeHead(403).end(JSON.stringify({ status: "fail", message: "Forbidden" }));
          return;
        }
        if (cancelOutcome === "unauthorized401") {
          res.writeHead(401).end(JSON.stringify({ status: "fail", message: "Unauthorized" }));
          return;
        }
        if (cancelOutcome === "reconcile-401") {
          forceGetUnauthorized = true;
          res.writeHead(500).end(JSON.stringify({ status: "error", message: "Temporary gateway error" }));
          return;
        }
        if (cancelOutcome === "ambiguous-string-false") {
          ordersById[orderId] = {
            ...current,
            status: "CANCELLED",
            buyerActions: { canCancel: false },
          };
          res.end(
            JSON.stringify({
              status: "success",
              message: "Order cancelled",
              data: {
                order: {
                  ...current,
                  status: "CANCELLED",
                  buyerActions: { canCancel: "false" },
                },
              },
            }),
          );
          return;
        }
        if (cancelOutcome === "conflict409-still-eligible" && cancelPostCount === 1) {
          res.writeHead(409).end(JSON.stringify({ status: "fail", message: "Please retry." }));
          return;
        }
        if (cancelOutcome === "conflict409") {
          ordersById[orderId] = {
            ...current,
            status: "PROCESSING",
            buyerActions: { canCancel: false },
          };
          res.writeHead(409).end(JSON.stringify({ status: "fail", message: "Order is already being prepared." }));
          return;
        }
        if (cancelOutcome === "ambiguous500-cancelled") {
          ordersById[orderId] = {
            ...current,
            status: "CANCELLED",
            buyerActions: { canCancel: false },
          };
          res.writeHead(500).end(JSON.stringify({ status: "error", message: "Temporary gateway error" }));
          return;
        }
        if (cancelOutcome === "ambiguous500-refunded") {
          ordersById[orderId] = {
            ...current,
            status: "REFUNDED",
            buyerActions: { canCancel: false },
          };
          res.writeHead(500).end(JSON.stringify({ status: "error", message: "Temporary gateway error" }));
          return;
        }
        if (cancelOutcome === "ambiguous502-pending") {
          res.writeHead(502, { "Cache-Control": "private, no-store" }).end(JSON.stringify({
            status: "fail", message: "We could not confirm whether your order was cancelled.",
          }));
          return;
        }

        completeSuccess();
        return;
      }

      res.writeHead(404).end(JSON.stringify({ status: "fail", message: `Unhandled fixture route: ${url.pathname}` }));
    });

    await new Promise<void>((resolve, reject) => {
      const server = backendServer!;
      server.once("error", reject);
      server.listen({ port: BACKEND_PORT, host: "127.0.0.1", exclusive: true }, () => {
        server.off("error", reject);
        resolve();
      });
    });

    const nextBin = path.resolve("node_modules/next/dist/bin/next");
    frontendProcess = spawn(
      process.execPath,
      [nextBin, "start", "-H", "127.0.0.1", "-p", String(FRONTEND_PORT)],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          INTERNAL_BACKEND_URL: `${BACKEND_ORIGIN}/api/v1`,
          NEXT_PUBLIC_API_URL: `${BACKEND_ORIGIN}/api/v1`,
        },
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const child = frontendProcess;
    frontendClosed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    await waitForServer(`${FRONTEND_ORIGIN}/auth/login`, child);
  });

  test.afterAll(async () => {
    releaseDelayedCancel = null;
    for (const response of heldResponses) response.destroy();
    const closures: Promise<void>[] = [];
    if (frontendProcess && frontendClosed) closures.push(stopFrontend(frontendProcess, frontendClosed));
    if (backendServer?.listening) {
      const server = backendServer;
      const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeAllConnections();
      closures.push(closesWithin(closed, 3000).then((ok) => {
        if (!ok) throw new Error("Buyer fixture API close was not observed.");
      }));
    }
    const results = await Promise.allSettled(closures);
    if (portsPrechecked) {
      results.push(...await Promise.allSettled([checkPort(FRONTEND_PORT), checkPort(BACKEND_PORT)]));
    }
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "Buyer cancellation fixture teardown was not verified.");
  });

  async function signInAsBuyer(page: Page, nextPath = "/account/orders/ord-1") {
    await page.context().clearCookies();
    await page.goto(`${FRONTEND_ORIGIN}/auth/login?next=${encodeURIComponent(nextPath)}`, {
      waitUntil: "networkidle",
    });
    await page.getByRole("textbox", { name: /email/i }).fill("buyer@example.test");
    await page.getByRole("textbox", { name: "Password" }).fill("BuyerPass123!");
    await page.getByRole("button", { name: /continue to your account/i }).click();
    await page.waitForURL((url) => url.pathname.startsWith("/account"), { timeout: 15_000 });
  }

  for (const viewport of [
    { width: 320, height: 568 },
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    test(`keep, confirm, duplicate-click guard, and return-to-orders at ${viewport.width}x${viewport.height}`, async ({ page }) => {
      resetFixtureState();
      await page.setViewportSize(viewport);
      await signInAsBuyer(page, "/account/orders");
      await page.waitForSelector(`text=ZG-1001`);

      await page.locator("#buyer-order-link-ord-1").click();
      await expect(page).toHaveURL(/\/account\/orders\/ord-1/);

      const cancelTrigger = page.getByRole("button", { name: "Cancel order" });
      await expect(cancelTrigger).toBeVisible();
      await cancelTrigger.click();

      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("Cancel order #ZG-1001?");
      await expect(dialog).toContainText("whole order");
      const keepButton = dialog.getByRole("button", { name: "Keep order" });
      await expect(keepButton).toBeFocused();

      await page.screenshot({
        path: path.resolve(`output/playwright/buyer-order-cancel/dialog-${viewport.width}x${viewport.height}.png`),
        animations: "disabled",
        fullPage: false,
      });

      // Keep order sends 0 POSTs and restores focus to trigger
      await keepButton.click();
      await expect(dialog).toHaveCount(0);
      expect(cancelPostCount).toBe(0);
      await expect(cancelTrigger).toBeFocused();

      // Escape sends 0 POSTs and restores focus to trigger
      await cancelTrigger.click();
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      expect(cancelPostCount).toBe(0);
      await expect(cancelTrigger).toBeFocused();

      // Confirm cancellation with duplicate-click guard
      cancelOutcome = "delayed-success";
      await cancelTrigger.click();
      const confirmButton = page.getByRole("dialog").getByRole("button", { name: /Confirm cancellation|Cancelling/i });
      await confirmButton.click();
      await expect(confirmButton).toBeDisabled();
      await confirmButton.click({ force: true });
      await expect.poll(() => cancelPostCount).toBe(1);

      releaseDelayedCancel?.();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Cancel order" })).toHaveCount(0);
      await expect(page.getByText("Your order has been cancelled.")).toBeVisible();
      await expect(page.getByRole("heading", { name: "Order Cancelled" })).toBeVisible();

      await page.screenshot({
        path: path.resolve(`output/playwright/buyer-order-cancel/cancelled-${viewport.width}x${viewport.height}.png`),
        fullPage: false,
      });

      await page.getByRole("link", { name: "Back to Orders" }).click();
      await expect(page).toHaveURL(/\/account\/orders/);
      const orderCard = page.locator("[data-order-history-list] > *").filter({ hasText: "ZG-1001" }).first();
      await expect(orderCard).toContainText(/cancelled/i);
    });
  }

  test("denied/malformed capabilities, 403 hide, 401 sign-in, 409 refresh, and ambiguous reconciliation", async ({ page }) => {
    resetFixtureState();
    await page.setViewportSize({ width: 390, height: 844 });

    // Ineligible & malformed buyerActions -> no Cancel button
    await signInAsBuyer(page, "/account/orders/ord-blocked");
    await expect(page.getByText("#ZG-1003")).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel order" })).toHaveCount(0);

    await page.goto(`${FRONTEND_ORIGIN}/account/orders/ord-malformed`, { waitUntil: "networkidle" });
    await expect(page.getByText("#ZG-1004")).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel order" })).toHaveCount(0);

    // 409 conflict refreshes order and removes Cancel button when no longer eligible
    await page.goto(`${FRONTEND_ORIGIN}/account/orders/ord-1`, { waitUntil: "networkidle" });
    cancelOutcome = "conflict409";
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm cancellation" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByText(/This order changed and can no longer be cancelled online/i)).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel order" })).toHaveCount(0);

    // 409 serialization conflict where GET returns still eligible: reconciles copy, 1 POST until deliberate reconfirmation
    resetFixtureState();
    await page.goto(`${FRONTEND_ORIGIN}/account/orders/ord-1`, { waitUntil: "networkidle" });
    cancelOutcome = "conflict409-still-eligible";
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm cancellation" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByText(/Your cancellation could not be completed because the order was updated at the same time\. Select Cancel order to try again\./i)).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel order" })).toBeVisible();
    expect(cancelPostCount).toBe(1);
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm cancellation" }).click();
    await expect(page.getByText("Your order has been cancelled.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel order" })).toHaveCount(0);
    expect(cancelPostCount).toBe(2);

    // Ambiguous 500 -> reconciled CANCELLED
    await page.goto(`${FRONTEND_ORIGIN}/account/orders/ord-2`, { waitUntil: "networkidle" });
    cancelOutcome = "ambiguous500-cancelled";
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm cancellation" }).click();
    await expect(page.getByText("Order cancellation was confirmed.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Order Cancelled" })).toBeVisible();

    // Ambiguous 500 -> reconciled REFUNDED
    resetFixtureState();
    await page.goto(`${FRONTEND_ORIGIN}/account/orders/ord-2`, { waitUntil: "networkidle" });
    cancelOutcome = "ambiguous500-refunded";
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm cancellation" }).click();
    await expect(page.getByText("This order is marked as refunded.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Order marked refunded", exact: true })).toBeVisible();

    // An ambiguous proxy outcome must reconcile by GET without replaying the write.
    resetFixtureState();
    await page.goto(`${FRONTEND_ORIGIN}/account/orders/ord-2`, { waitUntil: "networkidle" });
    cancelOutcome = "ambiguous502-pending";
    const getsBeforeUncertain = getOrderCount;
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm cancellation" }).click();
    await expect(page.getByText(/could not confirm whether your cancellation completed/i)).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel order" })).toHaveCount(0);
    const checkStatusButton = page.getByRole("button", { name: "Check order status" });
    await expect(checkStatusButton).toBeVisible();

    const postsBeforeCheck = cancelPostCount;
    const getsBeforeCheck = getOrderCount;
    expect(postsBeforeCheck).toBe(1);
    expect(getsBeforeCheck).toBe(getsBeforeUncertain + 1);
    ordersById["ord-2"] = { ...ordersById["ord-2"], status: "CANCELLED", buyerActions: { canCancel: false } };
    await checkStatusButton.click();
    await expect(page.getByText("Order cancellation was confirmed.")).toBeVisible();
    expect(cancelPostCount).toBe(postsBeforeCheck);
    expect(getOrderCount).toBe(getsBeforeCheck + 1);

    // Ambiguous POST with string "false" canCancel -> rejects POST envelope (1 POST) and reconciles via GET
    resetFixtureState();
    await page.goto(`${FRONTEND_ORIGIN}/account/orders/ord-1`, { waitUntil: "networkidle" });
    cancelOutcome = "ambiguous-string-false";
    const getsBeforeAmbiguous = getOrderCount;
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm cancellation" }).click();
    await expect(page.getByText("Order cancellation was confirmed.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Order Cancelled" })).toBeVisible();
    expect(cancelPostCount).toBe(1);
    expect(getOrderCount).toBeGreaterThanOrEqual(getsBeforeAmbiguous + 1);

    // CSRF 403 keeps invoice visible and allows deliberate second click
    resetFixtureState();
    await page.goto(`${FRONTEND_ORIGIN}/account/orders/ord-1`, { waitUntil: "networkidle" });
    cancelOutcome = "csrf-then-success";
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm cancellation" }).click();
    await expect(page.getByText(/verification expired/i)).toBeVisible();
    expect(cancelPostCount).toBe(1);
    await expect(page.getByText("+260971000111")).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm cancellation" }).click();
    await expect(page.getByText("Your order has been cancelled.")).toBeVisible();
    expect(cancelPostCount).toBe(2);

    // 401 on cancel -> 1 POST, clears PII & Cancel button, renders usable Sign in recovery
    resetFixtureState();
    await page.goto(`${FRONTEND_ORIGIN}/account/orders/ord-1`, { waitUntil: "networkidle" });
    cancelOutcome = "unauthorized401";
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm cancellation" }).click();
    await expect(page.getByText(/Your session expired/i)).toBeVisible();
    expect(cancelPostCount).toBe(1);
    await expect(page.getByText("+260971000111")).toHaveCount(0);
    await expect(page.getByText(/Plot 12, Kabulonga/)).toHaveCount(0);
    await expect(page.getByText("#ZG-1001")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Cancel order" })).toHaveCount(0);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/auth\/login\?reason=signin-again/);

    // 401 on reconciliation GET (after POST 500) -> 1 POST, clears PII & Cancel button, navigates to Sign in
    resetFixtureState();
    await signInAsBuyer(page, "/account/orders/ord-1");
    cancelOutcome = "reconcile-401";
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm cancellation" }).click();
    await page.waitForURL(/\/auth\/login/, { timeout: 10_000 });
    expect(cancelPostCount).toBe(1);
    await expect(page.getByText("+260971000111")).toHaveCount(0);
    await expect(page.getByText(/Plot 12, Kabulonga/)).toHaveCount(0);
    await expect(page.getByText("#ZG-1001")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Cancel order" })).toHaveCount(0);

    // 403 non-CSRF -> hides private order detail & Cancel button
    resetFixtureState();
    await signInAsBuyer(page, "/account/orders/ord-1");
    cancelOutcome = "forbidden403";
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm cancellation" }).click();
    await expect(page.getByRole("button", { name: "Cancel order" })).toHaveCount(0);
    await expect(page.getByText("#ZG-1001")).toHaveCount(0);
  });

  test("switch-away from Order A to Order B while cancel is pending discards late result", async ({ page }) => {
    resetFixtureState();
    await page.setViewportSize({ width: 390, height: 844 });
    await signInAsBuyer(page, "/account/orders/ord-1");
    await expect(page.getByText("#ZG-1001")).toBeVisible();

    cancelOutcome = "delayed-success";
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm cancellation" }).click();
    await expect.poll(() => cancelPostCount).toBe(1);

    // Navigate away to Order B while Order A cancel is still in flight
    await page.goto(`${FRONTEND_ORIGIN}/account/orders/ord-2`, { waitUntil: "networkidle" });
    await expect(page.getByText("#ZG-1002")).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Cancel order" })).toBeVisible();

    // Now resolve the stale Order A response; Order B must remain unaffected
    releaseDelayedCancel?.();
    await page.waitForTimeout(200);
    await expect(page.getByText("#ZG-1002")).toBeVisible();
    await expect(page.getByText("Your order has been cancelled.")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Cancel order" })).toBeVisible();
  });
});
