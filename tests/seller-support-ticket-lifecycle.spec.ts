/**
 * @file seller-support-ticket-lifecycle.spec.ts
 * @description
 * Isolated loopback Playwright verification for ZG-SELLER-R1 Support Ticket Lifecycle:
 * - Explicit 127.0.0.1 Next child binding with fail-closed port pre-checks, bounded startup error forwarding, and awaited shutdown
 * - serviceWorkers="block" + explicit HTTP & WebSocket synthetic loopback origin allowlists + inert Vercel analytics stubs
 * - Per-ticket draft, error, and pending-state isolation across real clicks (A -> B -> A) during delayed reply & resolve
 * - Failed reply preserves draft and isolates error to the target ticket; retry + synchronous duplicate submit guard sends 1 request
 * - Edited draft during in-flight reply is preserved
 * - Responsive containment and attached screenshots at 320x568, 390x844, and 1440x900
 */

import { expect, test, type BrowserContext, type Locator, type TestInfo } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http, { type Server } from "node:http";
import net from "node:net";
import path from "node:path";
import { resetApiClientSecurityStateForTests } from "../src/services/api";
import { parseRefundSupportContext, verifiedRefundSupportDraft } from "../src/features/seller-support/lib/refund-support-context";

test.use({ channel: process.env.SELLER_SUPPORT_BROWSER_CHANNEL });

const originalFetch = globalThis.fetch;
const repoRoot = path.resolve(__dirname, "..");
const BROWSER_HOST = "127.0.0.1";
const BROWSER_PORT = 3281;
const BACKEND_PORT = 5081;
const BROWSER_ORIGIN = `http://${BROWSER_HOST}:${BROWSER_PORT}`;
const BACKEND_ORIGIN = `http://${BROWSER_HOST}:${BACKEND_PORT}`;
const ALLOWED_HTTP_ORIGINS = new Set([BROWSER_ORIGIN, BACKEND_ORIGIN]);
const ALLOWED_WS_ORIGINS = new Set([
  `ws://${BROWSER_HOST}:${BROWSER_PORT}`,
  `ws://${BROWSER_HOST}:${BACKEND_PORT}`,
]);
const ALLOWED_NON_HTTP_PROTOCOLS = new Set(["data:", "blob:", "about:"]);
const MAX_STDIO_CHARS = 4096;

const VIEWPORTS = [
  { name: "mobile-320", width: 320, height: 568 },
  { name: "mobile-390", width: 390, height: 844 },
  { name: "desktop-1440", width: 1440, height: 900 },
] as const;

type FixtureTicket = {
  id: string;
  subject: string;
  status: "open" | "waiting-seller" | "waiting-support" | "resolved" | "closed";
  priority: "low" | "medium" | "high" | "urgent";
  category: "order" | "payout" | "inventory" | "tech" | "account" | "general";
  createdAt: string;
  updatedAt: string;
  messages: Array<{
    id: string;
    senderType: "support" | "seller" | "system";
    senderName: string;
    body: string;
    createdAt: string;
  }>;
};

let backendFixture: Server | null = null;
let nextServer: ChildProcess | null = null;
let nextExitPromise: Promise<void> | null = null;

let fixtureTickets: Record<string, FixtureTicket> = {};
let replyCalls: Array<{ ticketId: string; message: string }> = [];
let resolveCalls: string[] = [];
let replyDelaysMsByTicket: Record<string, number> = {};
let resolveDelaysMsByTicket: Record<string, number> = {};
let failNextReplyForTicket: Record<string, number> = {};
const ORDER_ID = "92b832d7-5a42-4bf9-8efb-fb4c1fd27803";
const OTHER_ORDER_ID = "e0872d38-42b2-4b7d-89c1-90c36ef31e9d";
const PUBLIC_REF = "ZMO-20261201-AB12CD34";
let orderCalls: string[] = [];
let createCalls: Record<string, unknown>[] = [];
let orderFailure = 0;
let orderStatus = "REFUNDED";
let orderReturnedId = ORDER_ID;
let orderDelay = 0;
let createFailure = 0;
let currentSellerId = "seller-fixture-1";
let csrfDelay = 0;
let csrfCalls = 0;
let createMalformed = false;
let listCalls = 0;
let listFailure = 0;

function resetFixtureState() {
  orderCalls = []; createCalls = []; orderFailure = 0; orderStatus = "REFUNDED";
  orderReturnedId = ORDER_ID; orderDelay = 0; createFailure = 0;
  currentSellerId = "seller-fixture-1";
  csrfDelay = 0; csrfCalls = 0; createMalformed = false; listCalls = 0; listFailure = 0;
  fixtureTickets = {
    "TKT-101": {
      id: "TKT-101",
      subject: "Payout schedule verification",
      status: "waiting-seller",
      priority: "high",
      category: "payout",
      createdAt: "2026-11-20T09:00:00.000Z",
      updatedAt: "2026-11-24T09:00:00.000Z",
      messages: [
        {
          id: "msg-101-1",
          senderType: "support",
          senderName: "Zogular Operations",
          body: "Please confirm your registered mobile money account name.",
          createdAt: "2026-11-24T09:00:00.000Z",
        },
      ],
    },
    "TKT-102": {
      id: "TKT-102",
      subject: "Product image moderation question",
      status: "open",
      priority: "medium",
      category: "inventory",
      createdAt: "2026-11-21T10:00:00.000Z",
      updatedAt: "2026-11-24T08:00:00.000Z",
      messages: [
        {
          id: "msg-102-1",
          senderType: "seller",
          senderName: "Lusaka Solar Hub",
          body: "Can I upload a spec sheet photo alongside product images?",
          createdAt: "2026-11-24T08:00:00.000Z",
        },
      ],
    },
    "TKT-103": {
      id: "TKT-103",
      subject: "Delivery pickup window inquiry",
      status: "waiting-support",
      priority: "low",
      category: "order",
      createdAt: "2026-11-22T11:00:00.000Z",
      updatedAt: "2026-11-24T07:00:00.000Z",
      messages: [
        {
          id: "msg-103-1",
          senderType: "seller",
          senderName: "Lusaka Solar Hub",
          body: "What is the cutoff time for same-day Lusaka pickup?",
          createdAt: "2026-11-24T07:00:00.000Z",
        },
      ],
    },
  };
  replyCalls = [];
  resolveCalls = [];
  replyDelaysMsByTicket = {};
  resolveDelaysMsByTicket = {};
  failNextReplyForTicket = {};
}

function appendBounded(current: string, chunk: Buffer | string): string {
  const combined = current + (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  return combined.length > MAX_STDIO_CHARS ? combined.slice(-MAX_STDIO_CHARS) : combined;
}

async function assertPortFree(host: string, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once("error", (err: NodeJS.ErrnoException) => {
      reject(new Error(`Required loopback port ${host}:${port} is already in use (${err.code ?? err.message}); failing closed without killing existing processes.`));
    });
    probe.listen(port, host, () => {
      probe.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve();
      });
    });
  });
}

async function waitForNextServer(
  url: string,
  child: ChildProcess,
  getLogs: () => { stdout: string; stderr: string; spawnError: Error | null; exitInfo: string | null },
) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const logs = getLogs();
    if (logs.spawnError) {
      throw new Error(`Next server failed to spawn: ${logs.spawnError.message}\nstderr: ${logs.stderr}\nstdout: ${logs.stdout}`);
    }
    if (logs.exitInfo !== null) {
      throw new Error(`Next server exited early before becoming ready (${logs.exitInfo}).\nstderr: ${logs.stderr}\nstdout: ${logs.stdout}`);
    }
    try {
      const response = await originalFetch(url);
      if (response.status < 500) {
        if (!child.pid || child.exitCode !== null) {
          throw new Error(`Next server did not remain running (pid=${String(child.pid)}, exitCode=${String(child.exitCode)}).`);
        }
        return;
      }
    } catch {
      // Retrying until loopback Next server responds
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const logs = getLogs();
  throw new Error(`Timed out waiting for ${url}.\nstderr: ${logs.stderr}\nstdout: ${logs.stdout}`);
}

async function stopChildProcess(child: ChildProcess | null, exitPromise: Promise<void> | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;

  child.kill("SIGTERM");
  const forceKillTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }, 3000);

  try {
    await (exitPromise ?? new Promise<void>((resolve) => child.once("close", () => resolve())));
  } finally {
    clearTimeout(forceKillTimer);
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

async function installNetworkContainment(context: BrowserContext): Promise<{
  httpViolations: string[];
  wsViolations: string[];
}> {
  const httpViolations: string[] = [];
  const wsViolations: string[] = [];

  await context.routeWebSocket("**/*", (ws) => {
    const url = new URL(ws.url());
    if (ALLOWED_WS_ORIGINS.has(url.origin)) {
      ws.connectToServer();
      return;
    }
    wsViolations.push(url.toString());
    void ws.close({ code: 1008, reason: "Blocked external WebSocket origin in isolated test" });
  });

  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());

    if (ALLOWED_NON_HTTP_PROTOCOLS.has(url.protocol)) {
      return route.continue();
    }

    if (url.origin === BROWSER_ORIGIN && (
      url.pathname.startsWith("/_vercel/insights") ||
      url.pathname.startsWith("/_vercel/speed-insights")
    )) {
      return route.fulfill({
        status: 200,
        contentType: "application/javascript; charset=utf-8",
        body: "/* analytics disabled in isolated fixture */",
      });
    }

    if (ALLOWED_HTTP_ORIGINS.has(url.origin)) {
      return route.continue();
    }

    httpViolations.push(`${route.request().method()} ${url.toString()}`);
    return route.abort("blockedbyclient");
  });

  return { httpViolations, wsViolations };
}

async function attachScreenshot(
  page: { screenshot: (options?: { fullPage?: boolean; path?: string }) => Promise<Buffer> },
  testInfo: TestInfo,
  name: string,
) {
  const screenshotPath = testInfo.outputPath(name);
  await page.screenshot({ fullPage: false, path: screenshotPath });
  await testInfo.attach(name, { path: screenshotPath, contentType: "image/png" });
}

async function assertBoxInsideViewport(locator: Locator, viewportWidth: number) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(-0.5);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewportWidth + 0.5);
  return box!;
}

test.beforeAll(async () => {
  if (process.env.SELLER_SUPPORT_UNIT_ONLY === "true") return;
  await assertPortFree(BROWSER_HOST, BACKEND_PORT);
  await assertPortFree(BROWSER_HOST, BROWSER_PORT);

  backendFixture = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", BACKEND_ORIGIN);
    res.setHeader("content-type", "application/json");

    if (url.pathname === "/__strict") {
      res.setHeader("content-type", "text/html");
      res.end('<!doctype html><html><body><div id="root"></div><script src="/__strict.js"></script></body></html>');
      return;
    }
    if (url.pathname === "/__strict.js" && process.env.SELLER_SUPPORT_STRICT_BUNDLE) {
      res.setHeader("content-type", "application/javascript");
      res.end(fs.readFileSync(process.env.SELLER_SUPPORT_STRICT_BUNDLE));
      return;
    }

    if (url.pathname === "/api/v1/user/me") {
      res.end(
        JSON.stringify({
          status: "success",
          data: {
            user: {
              id: currentSellerId,
              firstName: "Mwape",
              lastName: "Banda",
              email: "seller@example.zm",
              role: "VENDOR",
              emailVerified: true,
            },
          },
        }),
      );
      return;
    }

    if (url.pathname === "/api/v1/vendor/applications/me") {
      res.end(
        JSON.stringify({
          status: "success",
          data: {
            vendorApplication: {
              id: "app-fixture-1",
              userId: currentSellerId,
              sellerType: "REGISTERED_BUSINESS",
              status: "APPROVED",
              ownerFullName: "Mwape Banda",
              storeName: "Lusaka Solar Hub",
              legalBusinessName: "Lusaka Solar Hub Ltd",
              businessAddress: "Cairo Road, Lusaka",
              district: "Lusaka",
              businessPhone: "+260971112233",
              businessEmail: "seller@example.zm",
              productCategories: ["Solar & Energy"],
              createdAt: "2026-10-01T00:00:00.000Z",
              updatedAt: "2026-10-05T00:00:00.000Z",
            },
          },
        }),
      );
      return;
    }

    if (url.pathname === "/api/v1/auth/csrf-token") {
      csrfCalls++;
      if (csrfDelay) await new Promise(resolve => setTimeout(resolve, csrfDelay));
      res.setHeader("set-cookie", "_csrf=test-csrf-cookie; Path=/; HttpOnly; SameSite=Lax");
      res.end(JSON.stringify({ status: "success", data: { csrfToken: "test-csrf-token" } }));
      return;
    }

    if (url.pathname.startsWith("/api/v1/vendor/orders/") && req.method === "GET") {
      const id = url.pathname.split("/").at(-1)!;
      orderCalls.push(id);
      const snapshot = { id: orderReturnedId, status: orderStatus, failure: currentSellerId === "seller-fixture-1" ? orderFailure : 404, delay: orderDelay };
      if (snapshot.delay) await new Promise(resolve => setTimeout(resolve, snapshot.delay));
      if (snapshot.failure || id !== ORDER_ID) {
        res.statusCode = snapshot.failure || 404;
        res.end(JSON.stringify({ message: "Private backend diagnostic must not be shown" }));
      } else {
        res.end(JSON.stringify({ status: "success", data: { order: {
          id: snapshot.id, orderNumber: PUBLIC_REF, status: snapshot.status, sellerStatus: snapshot.status,
          allowedSellerTransitions: [], totalAmount: 100, paymentStatus: null, deliveryMethod: "DELIVERY",
          createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", items: [],
          customer: { name: "BUYER_PRIVATE_TOKEN", email: "private-buyer@example.invalid", phone: "PRIVATE_PHONE" },
        } } }));
      }
      return;
    }

    if (url.pathname === "/api/v1/vendor/support/tickets" && req.method === "POST") {
      const body = await readJsonBody(req);
      createCalls.push(body);
      if (createFailure) {
        res.statusCode = createFailure;
        res.end(JSON.stringify({ message: "Private create diagnostic" }));
        return;
      }
      const ticket: FixtureTicket = { ...fixtureTickets["TKT-103"], id: "TKT-104", subject: String(body.subject),
        category: body.category as FixtureTicket["category"], priority: body.priority as FixtureTicket["priority"],
        status: "open", messages: [] };
      fixtureTickets[ticket.id] = ticket;
      res.end(JSON.stringify(createMalformed ? { status: "success", data: {} } : { status: "success", data: { ticket } }));
      return;
    }

    if (url.pathname === "/api/v1/vendor/support/tickets" && req.method === "GET") {
      listCalls++;
      if (listFailure) {
        res.statusCode = listFailure;
        res.end(JSON.stringify({ message: "Private list diagnostic" }));
        return;
      }
      res.end(
        JSON.stringify({
          status: "success",
          data: {
            tickets: Object.values(fixtureTickets),
          },
        }),
      );
      return;
    }

    const detailMatch = url.pathname.match(/^\/api\/v1\/vendor\/support\/tickets\/([^/]+)$/);
    if (detailMatch && req.method === "GET") {
      const ticket = fixtureTickets[decodeURIComponent(detailMatch[1])];
      if (!ticket) {
        res.statusCode = 404;
        res.end(JSON.stringify({ status: "fail", message: "Ticket not found" }));
        return;
      }
      res.end(JSON.stringify({ status: "success", data: { ticket } }));
      return;
    }

    const replyMatch = url.pathname.match(/^\/api\/v1\/vendor\/support\/tickets\/([^/]+)\/messages$/);
    if (replyMatch && req.method === "POST") {
      const ticketId = decodeURIComponent(replyMatch[1]);
      const ticket = fixtureTickets[ticketId];
      if (!ticket) {
        res.statusCode = 404;
        res.end(JSON.stringify({ status: "fail", message: "Ticket not found" }));
        return;
      }

      const body = await readJsonBody(req);
      const messageText = String(body.message ?? "");
      replyCalls.push({ ticketId, message: messageText });

      const delayMs = replyDelaysMsByTicket[ticketId] ?? 0;
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      const failStatus = failNextReplyForTicket[ticketId];
      if (failStatus) {
        delete failNextReplyForTicket[ticketId];
        res.statusCode = failStatus;
        res.end(JSON.stringify({ status: "error", message: "Simulated support reply failure" }));
        return;
      }

      const nowIso = new Date().toISOString();
      const newMessage = {
        id: `msg-${ticketId}-${ticket.messages.length + 1}`,
        senderType: "seller" as const,
        senderName: "Lusaka Solar Hub",
        body: messageText,
        createdAt: nowIso,
      };
      ticket.messages.push(newMessage);
      ticket.status = "waiting-support";
      ticket.updatedAt = nowIso;

      res.end(JSON.stringify({ status: "success", data: { message: newMessage } }));
      return;
    }

    const resolveMatch = url.pathname.match(/^\/api\/v1\/vendor\/support\/tickets\/([^/]+)\/resolve$/);
    if (resolveMatch && req.method === "PATCH") {
      const ticketId = decodeURIComponent(resolveMatch[1]);
      const ticket = fixtureTickets[ticketId];
      if (!ticket) {
        res.statusCode = 404;
        res.end(JSON.stringify({ status: "fail", message: "Ticket not found" }));
        return;
      }

      resolveCalls.push(ticketId);
      const delayMs = resolveDelaysMsByTicket[ticketId] ?? 0;
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      ticket.status = "resolved";
      ticket.updatedAt = new Date().toISOString();
      res.end(JSON.stringify({ status: "success", data: { ticket } }));
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ status: "fail", message: "Fixture route missing" }));
  });

  await new Promise<void>((resolve, reject) => {
    backendFixture!.once("error", reject);
    backendFixture!.listen(BACKEND_PORT, BROWSER_HOST, resolve);
  });

  let stdout = "";
  let stderr = "";
  let spawnError: Error | null = null;
  let exitInfo: string | null = null;

  nextServer = spawn(
    process.execPath,
    [
      fs.existsSync(path.join(repoRoot, "node_modules", "next", "dist", "bin", "next"))
        ? path.join(repoRoot, "node_modules", "next", "dist", "bin", "next")
        : require.resolve("next/dist/bin/next"),
      "start",
      "--hostname",
      BROWSER_HOST,
      "-p",
      String(BROWSER_PORT),
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        INTERNAL_BACKEND_URL: `${BACKEND_ORIGIN}/api/v1`,
        ADMIN_API_URL: `${BACKEND_ORIGIN}/api/v1`,
        NEXT_PUBLIC_API_URL: `${BACKEND_ORIGIN}/api/v1`,
        NEXT_PUBLIC_API_PROXY_URL: "/api/backend",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  nextServer.stdout?.on("data", (chunk: Buffer | string) => {
    stdout = appendBounded(stdout, chunk);
  });
  nextServer.stderr?.on("data", (chunk: Buffer | string) => {
    stderr = appendBounded(stderr, chunk);
  });
  nextServer.once("error", (err) => {
    spawnError = err;
  });
  nextExitPromise = new Promise<void>((resolve) => {
    nextServer!.once("close", (code, signal) => {
      exitInfo = `code=${String(code)}, signal=${String(signal)}`;
      resolve();
    });
  });

  await waitForNextServer(`${BROWSER_ORIGIN}/seller/login`, nextServer, () => ({
    stdout,
    stderr,
    spawnError,
    exitInfo,
  }));
});

test.afterAll(async () => {
  await stopChildProcess(nextServer, nextExitPromise);
  await new Promise<void>((resolve) => backendFixture?.close(() => resolve()) ?? resolve());
  resetApiClientSecurityStateForTests();
  globalThis.fetch = originalFetch;
});

test.beforeEach(() => {
  resetFixtureState();
});

test("isolates drafts across tickets and keeps delayed reply & resolve scoped across A -> B -> A", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
  });
  const containment = await installNetworkContainment(context);
  const page = await context.newPage();

  await page.goto(`${BROWSER_ORIGIN}/seller/support`, { waitUntil: "domcontentloaded" });

  const ticketAButton = page.getByRole("button", { name: /TKT-101/ });
  const ticketBButton = page.getByRole("button", { name: /TKT-102/ });
  const composer = page.getByLabel("Reply message", { exact: true });

  // Open Ticket A, type draft, and confirm draft does not leak into Ticket B.
  await ticketAButton.click();
  await expect(page.getByRole("heading", { level: 2, name: "Payout schedule verification", exact: true })).toBeVisible();
  await composer.fill("Draft reply for Ticket A");

  await ticketBButton.click();
  await expect(page.getByRole("heading", { level: 2, name: "Product image moderation question", exact: true })).toBeVisible();
  await expect(composer).toHaveValue("");

  // Return to A, trigger delayed reply, and immediately switch to B before it finishes.
  await ticketAButton.click();
  await expect(composer).toHaveValue("Draft reply for Ticket A");

  replyDelaysMsByTicket["TKT-101"] = 350;
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await ticketBButton.click();

  // Ticket B remains active, editable, and unaffected when A's delayed reply finishes.
  await expect(page.getByRole("heading", { level: 2, name: "Product image moderation question", exact: true })).toBeVisible();
  await composer.fill("Ticket B draft stays intact");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();

  await expect.poll(() => replyCalls.length).toBe(1);
  await page.waitForTimeout(450);

  await expect(page.getByRole("heading", { level: 2, name: "Product image moderation question", exact: true })).toBeVisible();
  await expect(composer).toHaveValue("Ticket B draft stays intact");

  // Switching back to A shows A's persisted reply and cleared draft.
  await ticketAButton.click();
  await expect(page.getByText("Draft reply for Ticket A")).toBeVisible();
  await expect(composer).toHaveValue("");

  // Trigger delayed resolve on A, switch to B, and verify B stays open & unaffected.
  resolveDelaysMsByTicket["TKT-101"] = 350;
  await page.getByRole("button", { name: "Mark as Resolved", exact: true }).click();
  await ticketBButton.click();
  await expect(page.getByRole("heading", { level: 2, name: "Product image moderation question", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark as Resolved", exact: true })).toBeEnabled();

  await expect.poll(() => resolveCalls).toEqual(["TKT-101"]);
  await page.waitForTimeout(450);
  await expect(page.getByRole("heading", { level: 2, name: "Product image moderation question", exact: true })).toBeVisible();
  await expect(composer).toBeVisible();

  // Switching back to A reflects resolved state (no composer / resolve button).
  await ticketAButton.click();
  await expect(page.getByRole("button", { name: "Mark as Resolved", exact: true })).toHaveCount(0);
  await expect(composer).toHaveCount(0);

  expect(containment.httpViolations).toEqual([]);
  expect(containment.wsViolations).toEqual([]);
  await context.close();
});

test("preserves failed draft, isolates error to ticket, blocks duplicate pending submit, and preserves edited in-flight draft", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
  });
  const containment = await installNetworkContainment(context);
  const page = await context.newPage();

  await page.goto(`${BROWSER_ORIGIN}/seller/support`, { waitUntil: "domcontentloaded" });

  const ticketBButton = page.getByRole("button", { name: /TKT-102/ });
  const ticketCButton = page.getByRole("button", { name: /TKT-103/ });
  const composer = page.getByLabel("Reply message", { exact: true });
  const sendButton = page.getByRole("button", { name: "Send", exact: true });

  // 1. Failed reply on B preserves draft and scopes error strictly to B.
  await ticketBButton.click();
  await composer.fill("Retryable reply for B");
  failNextReplyForTicket["TKT-102"] = 500;
  await sendButton.click();

  const threadError = page.getByTestId("support-action-error");
  await expect(threadError).toBeVisible();
  await expect(threadError).toHaveAttribute("role", "alert");
  await expect(threadError).toContainText(/could not|try again/i);
  await expect(composer).toHaveValue("Retryable reply for B");

  // Switching to C shows no error from B.
  await ticketCButton.click();
  await expect(threadError).toHaveCount(0);
  await expect(composer).toHaveValue("");

  // 2. Return to B, retry with delayed response + synchronous cancelable submit event -> only 1 retry POST.
  await ticketBButton.click();
  await expect(composer).toHaveValue("Retryable reply for B");
  await expect(threadError).toBeVisible();

  replyDelaysMsByTicket["TKT-102"] = 300;
  await sendButton.click();
  await page.locator("form").evaluate((form) => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

  await expect(page.getByText("Retryable reply for B")).toBeVisible();
  await expect(composer).toHaveValue("");
  expect(replyCalls.filter((call) => call.ticketId === "TKT-102")).toHaveLength(2);

  // 3. Editing C's draft while C's reply is in-flight preserves the new edited draft.
  await ticketCButton.click();
  await composer.fill("Initial C message");
  replyDelaysMsByTicket["TKT-103"] = 300;
  await sendButton.click();
  await composer.fill("Follow-up edit typed while in-flight");

  await expect.poll(() => replyCalls.filter((call) => call.ticketId === "TKT-103").length).toBe(1);
  await page.waitForTimeout(400);
  await expect(page.getByText("Initial C message")).toBeVisible();
  await expect(composer).toHaveValue("Follow-up edit typed while in-flight");

  expect(containment.httpViolations).toEqual([]);
  expect(containment.wsViolations).toEqual([]);
  await context.close();
});

for (const viewport of VIEWPORTS) {
  test(`renders support workspace without clipping at ${viewport.name}`, async ({ browser }, testInfo) => {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      serviceWorkers: "block",
    });
    const containment = await installNetworkContainment(context);
    const page = await context.newPage();

    await page.goto(`${BROWSER_ORIGIN}/seller/support`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "Support Center", exact: true })).toBeVisible();

    const listOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(listOverflow).toBe(false);
    await assertBoxInsideViewport(page.getByRole("button", { name: "Contact Support", exact: true }), viewport.width);
    await assertBoxInsideViewport(page.getByLabel("Filter by Status", { exact: true }), viewport.width);
    await assertBoxInsideViewport(page.getByLabel("Filter by Priority", { exact: true }), viewport.width);
    await attachScreenshot(page, testInfo, `support-list-${viewport.name}.png`);

    await page.getByRole("button", { name: /TKT-101/ }).click();
    await expect(page.getByRole("heading", { level: 2, name: "Payout schedule verification", exact: true })).toBeVisible();

    const detailOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(detailOverflow).toBe(false);
    await assertBoxInsideViewport(page.getByRole("button", { name: "Mark as Resolved", exact: true }), viewport.width);
    await assertBoxInsideViewport(page.getByLabel("Reply message", { exact: true }), viewport.width);
    await assertBoxInsideViewport(page.getByRole("button", { name: "Send", exact: true }), viewport.width);
    await attachScreenshot(page, testInfo, `support-detail-${viewport.name}.png`);

    expect(containment.httpViolations).toEqual([]);
    expect(containment.wsViolations).toEqual([]);
    await context.close();
  });
}

test("refund context contract: singleton encoded UUID query and bounded verified reference", () => {
  expect(parseRefundSupportContext("")).toEqual({ kind: "none" });
  expect(parseRefundSupportContext(`orderId=${ORDER_ID}&topic=refund`)).toEqual({ kind: "order", orderId: ORDER_ID });
  expect(parseRefundSupportContext(`%6FrderId=%39${ORDER_ID.slice(1)}&%74opic=%72efund`)).toEqual({ kind: "order", orderId: ORDER_ID });
  for (const query of [
    "topic=refund", `orderId=${ORDER_ID}`, `orderId=${ORDER_ID}&topic=other`,
    `orderId=${ORDER_ID}&orderId=${ORDER_ID}&topic=refund`,
    `orderId=${ORDER_ID}&%6FrderId=${ORDER_ID}&topic=refund`,
    `orderId=${ORDER_ID}&topic=refund&topic=refund`, `orderId=${ORDER_ID}&topic=refund&extra=true`,
    "orderId=%2539bad&topic=refund", "orderId=%E0%A4%A&topic=refund", "orderId=%2Fetc&topic=refund",
    `orderId=+${ORDER_ID}&topic=refund`, `orderId=${"a".repeat(600)}&topic=refund`,
  ]) expect(parseRefundSupportContext(query)).toEqual({ kind: "invalid" });
  const order = { id: ORDER_ID, status: "refund", orderNumber: PUBLIC_REF };
  expect(verifiedRefundSupportDraft(ORDER_ID, order)).toEqual({ subject: `Refund question: ${PUBLIC_REF}`, category: "order" });
  for (const change of [
    { id: OTHER_ORDER_ID }, { status: "complete" }, { orderNumber: ORDER_ID.toUpperCase() },
    { orderNumber: "https://example.invalid/private" }, { orderNumber: "<buyer>" }, { orderNumber: "A-" + "B".repeat(64) },
  ]) expect(verifiedRefundSupportDraft(ORDER_ID, { ...order, ...change })).toBeNull();
});

for (const width of [320, 1440]) {
  test(`refund context verified editable draft and single keyboard-confined dialog at ${width}`, async ({ browser }, testInfo) => {
    const context = await browser.newContext({ viewport: { width, height: width === 320 ? 568 : 900 }, serviceWorkers: "block" });
    const containment = await installNetworkContainment(context);
    const page = await context.newPage();
    await page.goto(`${BROWSER_ORIGIN}/seller/support?orderId=${ORDER_ID}&topic=refund`);
    const launch = page.getByRole("button", { name: "Start order support request" });
    await expect(launch).toBeVisible();
    expect(createCalls).toEqual([]);
    await expect(page.getByRole("region", { name: "Order support request" })).toContainText(PUBLIC_REF);
    await launch.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveCount(1);
    expect(await page.getByRole("button", { name: "Contact Support", exact: true, includeHidden: true })
      .evaluate(node => getComputedStyle(node).pointerEvents)).toBe("none");
    await expect(page.getByLabel("Subject", { exact: true })).toHaveValue(`Refund question: ${PUBLIC_REF}`);
    await expect(page.getByLabel("Category", { exact: true })).toHaveValue("order");
    const textMetrics = [];
    for (const label of ["Category", "Priority"]) {
      const metric = await page.getByLabel(label, { exact: true }).evaluate((node) => {
        const select = node as HTMLSelectElement;
        const style = getComputedStyle(select);
        const canvas = document.createElement("canvas").getContext("2d")!;
        canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        return { font: canvas.font, text: select.selectedOptions[0].text,
          textWidth: canvas.measureText(select.selectedOptions[0].text).width,
          fieldWidth: select.clientWidth, paddingLeft: parseFloat(style.paddingLeft), paddingRight: parseFloat(style.paddingRight) };
      });
      textMetrics.push({ label, ...metric });
    }
    await testInfo.attach(`refund-support-text-width-${width}`, { body: JSON.stringify(textMetrics, null, 2), contentType: "application/json" });
    for (const metric of textMetrics) {
      expect(metric.textWidth + 8).toBeLessThanOrEqual(metric.fieldWidth - metric.paddingLeft - metric.paddingRight);
    }
    await expect(page.getByLabel("Message", { exact: true })).toHaveValue("");
    await page.getByLabel("Message", { exact: true }).fill("Discard this unsent draft");
    for (let index = 0; index < 12; index++) {
      await page.keyboard.press("Tab");
      expect(await dialog.evaluate(node => node.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press("Shift+Tab");
    expect(await dialog.evaluate(node => node.contains(document.activeElement))).toBe(true);
    for (const label of ["Category", "Priority"]) {
      await page.getByLabel(label, { exact: true }).focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      expect(await page.getByLabel(label, { exact: true }).evaluate(node => getComputedStyle(node).getPropertyValue("--tw-ring-inset").trim())).toBe("inset");
    }
    await page.getByRole("button", { name: "Submit Ticket", exact: true }).scrollIntoViewIfNeeded();
    await expect(page.getByRole("button", { name: "Submit Ticket", exact: true })).toBeInViewport();
    await expect(page.getByRole("button", { name: "Close support contact modal" })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    await attachScreenshot(page, testInfo, `refund-support-dialog-${width}.png`);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(launch).toBeFocused();
    const reads = orderCalls.length;
    await launch.click();
    await expect(dialog).toBeVisible();
    expect(orderCalls.length).toBeGreaterThan(reads);
    await expect(page.getByLabel("Message", { exact: true })).toHaveValue("");
    await page.getByRole("button", { name: "Close support contact modal" }).click();
    await expect(launch).toBeFocused();
    await page.getByRole("button", { name: "Contact Support", exact: true }).click();
    await expect(dialog).toHaveCount(1);
    await expect(page.getByLabel("Subject", { exact: true })).toHaveValue("");
    await expect(page.getByLabel("Category", { exact: true })).toHaveValue("general");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Contact Support", exact: true })).toBeFocused();
    await launch.click();
    await expect(dialog).toBeVisible();
    await page.getByLabel("Subject", { exact: true }).fill(`Refund question: ${PUBLIC_REF} - please clarify`);
    await page.getByLabel("Message", { exact: true }).fill("Please clarify this order status.");
    await page.getByRole("button", { name: "Submit Ticket", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(createCalls).toEqual([{ subject: `Refund question: ${PUBLIC_REF} - please clarify`, category: "order", priority: "medium", message: "Please clarify this order status." }]);
    expect(JSON.stringify(createCalls)).not.toContain(ORDER_ID);
    expect(JSON.stringify(createCalls)).not.toContain("BUYER_PRIVATE_TOKEN");
    expect(containment.httpViolations).toEqual([]); expect(containment.wsViolations).toEqual([]);
    await context.close();
  });
}

test("refund context unavailable remains recoverable and manual blank ticket uses original fields", async ({ browser }, testInfo) => {
  const context = await browser.newContext({ viewport: { width: 320, height: 900 }, serviceWorkers: "block" });
  const containment = await installNetworkContainment(context);
  const page = await context.newPage();
  for (const scenario of ["invalid", "foreign", "failure", "stale", "mismatch"] as const) {
    orderFailure = scenario === "failure" ? 503 : 0;
    orderStatus = scenario === "stale" ? "DELIVERED" : "REFUNDED";
    orderReturnedId = scenario === "mismatch" ? OTHER_ORDER_ID : ORDER_ID;
    const id = scenario === "invalid" ? "%252Fbad" : scenario === "foreign" ? OTHER_ORDER_ID : ORDER_ID;
    const reads = orderCalls.length;
    await page.goto(`${BROWSER_ORIGIN}/seller/support?orderId=${id}&topic=refund`);
    await expect(page.getByRole("region", { name: "Order support request" })).toContainText("We could not confirm this order");
    if (scenario === "invalid") expect(orderCalls.length).toBe(reads);
    expect(createCalls).toEqual([]);
    await expect(page.getByText("Private backend diagnostic must not be shown", { exact: true })).toHaveCount(0);
  }
  await attachScreenshot(page, testInfo, "refund-support-unavailable-320.png");
  orderFailure = 0; orderStatus = "REFUNDED"; orderReturnedId = ORDER_ID;
  await page.getByRole("button", { name: "Check order again" }).click();
  await expect(page.getByRole("button", { name: "Start order support request" })).toBeVisible();
  await page.getByRole("button", { name: "Contact Support", exact: true }).click();
  await expect(page.getByLabel("Subject", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("Category", { exact: true })).toHaveValue("general");
  await page.getByLabel("Subject", { exact: true }).fill("Normal support question");
  await page.getByLabel("Message", { exact: true }).fill("Please help with my store.");
  await page.getByRole("button", { name: "Submit Ticket", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(createCalls).toEqual([{ subject: "Normal support question", category: "general", priority: "medium", message: "Please help with my store." }]);
  expect(containment.httpViolations).toEqual([]); expect(containment.wsViolations).toEqual([]);
  await context.close();
});

test("refund context discards delayed query and seller completions and never treats denial as acknowledgement", async ({ browser }, testInfo) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  const containment = await installNetworkContainment(context);
  const page = await context.newPage();
  orderDelay = 500;
  await page.goto(`${BROWSER_ORIGIN}/seller/support?orderId=${ORDER_ID}&topic=refund`);
  await expect.poll(() => orderCalls.length).toBeGreaterThan(0);
  await page.evaluate(id => history.pushState(null, "", `/seller/support?orderId=${id}&topic=refund`), OTHER_ORDER_ID);
  await expect(page.getByRole("region", { name: "Order support request" })).toContainText("We could not confirm");
  await expect(page.getByText(`Refund question: ${PUBLIC_REF}`, { exact: true })).toHaveCount(0);
  orderDelay = 0;
  await page.goto(`${BROWSER_ORIGIN}/seller/support?orderId=${ORDER_ID}&topic=refund`);
  await page.getByRole("button", { name: "Start order support request" }).click();
  await page.getByLabel("Message", { exact: true }).fill("SELLER_A_DRAFT_PRIVATE");
  currentSellerId = "seller-fixture-2";
  await page.evaluate(() => {
    const user = JSON.parse(localStorage.getItem("zogular_auth_user")!);
    localStorage.setItem("zogular_auth_user", JSON.stringify({ ...user, id: "seller-fixture-2" }));
    dispatchEvent(new Event("zogular:auth-session-changed"));
  });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Order support request" })).toContainText("We could not confirm");
  await page.getByRole("button", { name: "Contact Support", exact: true }).click();
  await expect(page.getByLabel("Subject", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue("");
  createFailure = 500;
  await page.getByLabel("Subject", { exact: true }).fill("Unacknowledged question");
  await page.getByLabel("Message", { exact: true }).fill("Please help.");
  await page.getByRole("button", { name: "Submit Ticket", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByText(/Check your tickets before sending another request/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Submit Ticket", exact: true })).toBeDisabled();
  expect(createCalls).toHaveLength(1);
  expect(JSON.stringify(createCalls)).not.toContain("SELLER_A_DRAFT_PRIVATE");
  await attachScreenshot(page, testInfo, "refund-support-unacknowledged-1440.png");
  expect(containment.httpViolations).toEqual([]); expect(containment.wsViolations).toEqual([]);
  await context.close();
});

test("refund context retirement during delayed real fixture CSRF drops POST while same-session control creates once", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  const containment = await installNetworkContainment(context);
  const page = await context.newPage();
  csrfDelay = 500;
  await page.goto(`${BROWSER_ORIGIN}/seller/support?orderId=${ORDER_ID}&topic=refund`);
  await page.getByRole("button", { name: "Start order support request" }).click();
  await page.getByLabel("Message", { exact: true }).fill("Retire before dispatch");
  const tokenResponse = page.waitForResponse(response => response.url().endsWith("/auth/csrf-token"));
  await page.getByRole("button", { name: "Submit Ticket", exact: true }).click();
  await expect.poll(() => csrfCalls).toBe(1);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("button", { name: "Close support contact modal" })).toBeDisabled();
  await page.evaluate(id => history.pushState(null, "", `/seller/support?orderId=${id}&topic=refund`), OTHER_ORDER_ID);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await (await tokenResponse).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(createCalls).toEqual([]);
  await page.goto(`${BROWSER_ORIGIN}/seller/support`);
  await page.getByRole("button", { name: "Contact Support", exact: true }).click();
  await page.getByLabel("Subject", { exact: true }).fill("Same-session control");
  await page.getByLabel("Message", { exact: true }).fill("Create exactly once");
  await page.getByRole("button", { name: "Submit Ticket", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(createCalls).toHaveLength(1);
  expect(createCalls[0]).toEqual({ subject: "Same-session control", category: "general", priority: "medium", message: "Create exactly once" });
  expect(containment.httpViolations).toEqual([]); expect(containment.wsViolations).toEqual([]);
  await context.close();
});

test("refund context malformed acknowledgement locks resubmit and explicit ticket check has distinct read failure", async ({ browser }, testInfo) => {
  const context = await browser.newContext({ viewport: { width: 320, height: 568 }, serviceWorkers: "block" });
  const containment = await installNetworkContainment(context);
  const page = await context.newPage();
  createMalformed = true;
  await page.goto(`${BROWSER_ORIGIN}/seller/support?orderId=${ORDER_ID}&topic=refund`);
  await page.getByRole("button", { name: "Start order support request" }).click();
  await page.getByLabel("Message", { exact: true }).fill("One potentially committed request");
  await page.getByRole("button", { name: "Submit Ticket", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "We could not confirm" })).toBeVisible();
  const submit = page.getByRole("button", { name: "Submit Ticket", exact: true });
  await expect(submit).toBeDisabled();
  await page.getByRole("dialog").locator("form").evaluate(form => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(createCalls).toHaveLength(1);
  expect(fixtureTickets["TKT-104"]).toBeDefined();
  await page.getByRole("button", { name: "Check tickets", exact: true }).scrollIntoViewIfNeeded();
  await expect(page.getByRole("button", { name: "Close support contact modal" })).toBeInViewport();
  await attachScreenshot(page, testInfo, "refund-support-unconfirmed-modal-320x568.png");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Contact Support", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Start order support request" })).toBeDisabled();
  await expect(page.getByRole("heading", { name: "Support Center", exact: true })).toBeFocused();
  expect(createCalls).toHaveLength(1);
  const reads = listCalls;
  listFailure = 503;
  const check = page.getByRole("button", { name: "Check tickets", exact: true });
  await check.scrollIntoViewIfNeeded();
  await expect(check).toBeInViewport();
  await attachScreenshot(page, testInfo, "refund-support-unconfirmed-320x568.png");
  await check.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Ticket creation check" })).toContainText("We could not load your tickets to check this request");
  expect(listCalls).toBeGreaterThan(reads);
  expect(createCalls).toHaveLength(1);
  listFailure = 0;
  await page.getByRole("button", { name: "Check tickets again", exact: true }).click();
  await expect(page.getByRole("region", { name: "Ticket creation check" })).toContainText("A ticket may still be processing even if it is not listed");
  await expect(page.getByRole("button", { name: /TKT-104/ })).toBeVisible();
  expect(createCalls).toHaveLength(1);
  await page.getByRole("button", { name: "Contact Support", exact: true }).click();
  await expect(page.getByLabel("Subject", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue("");
  await page.getByRole("button", { name: "Close support contact modal" }).click();
  expect(containment.httpViolations).toEqual([]); expect(containment.wsViolations).toEqual([]);
  await context.close();
});

test("refund context StrictMode development effect replay gives the current draft a live scope and retires its attempt", async ({ browser }, testInfo) => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const containment = await installNetworkContainment(context);
  const page = await context.newPage();
  await page.goto(`${BACKEND_ORIGIN}/__strict`);
  await expect(page.getByLabel("Subject", { exact: true })).toBeVisible();
  const replay = await page.evaluate(() => {
    const state = (window as unknown as { strictState: { controllers: AbortController[] } }).strictState;
    return state.controllers.map(controller => controller.signal.aborted);
  });
  expect(replay).toEqual([true, false]);
  await page.getByLabel("Subject", { exact: true }).fill("StrictMode live attempt");
  await page.getByLabel("Message", { exact: true }).fill("Inert lifecycle contract");
  await page.getByRole("button", { name: "Submit Ticket", exact: true }).click();
  const attempt = await page.evaluate(() => {
    const runtime = window as unknown as { strictState: { attemptSignals: AbortSignal[] }; strictUnmount: () => void };
    const before = runtime.strictState.attemptSignals.map(signal => signal.aborted);
    runtime.strictUnmount();
    return { before, after: runtime.strictState.attemptSignals.map(signal => signal.aborted) };
  });
  expect(attempt).toEqual({ before: [false], after: [true] });
  await testInfo.attach("strictmode-effect-replay", { body: JSON.stringify({ replay, attempt }), contentType: "application/json" });
  expect(containment.httpViolations).toEqual([]); expect(containment.wsViolations).toEqual([]);
  await context.close();
});

test("refund context retires an open route draft and delayed contextual launch cannot replace a manual draft", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  const containment = await installNetworkContainment(context);
  const page = await context.newPage();
  await page.goto(`${BROWSER_ORIGIN}/seller/support?orderId=${ORDER_ID}&topic=refund`);
  const launch = page.getByRole("button", { name: "Start order support request" });
  await launch.click();
  await page.getByLabel("Message", { exact: true }).fill("OLD_ORDER_DRAFT");
  await page.evaluate(id => history.pushState(null, "", `/seller/support?orderId=${id}&topic=refund`), OTHER_ORDER_ID);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Order support request" })).toContainText("We could not confirm");
  await page.evaluate(id => history.pushState(null, "", `/seller/support?orderId=${id}&topic=refund`), ORDER_ID);
  await expect(launch).toBeVisible();
  orderDelay = 400;
  const reads = orderCalls.length;
  await launch.click();
  await expect.poll(() => orderCalls.length).toBeGreaterThan(reads);
  await page.getByRole("button", { name: "Contact Support", exact: true }).click();
  await page.getByLabel("Subject", { exact: true }).fill("My normal support question");
  await page.getByLabel("Message", { exact: true }).fill("MANUAL_UNSENT_TEXT");
  await expect.poll(() => page.getByRole("button", { name: "Start order support request", includeHidden: true }).count()).toBe(1);
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await expect(page.getByLabel("Subject", { exact: true })).toHaveValue("My normal support question");
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue("MANUAL_UNSENT_TEXT");
  await page.keyboard.press("Escape");
  await launch.click();
  await expect(page.getByLabel("Subject", { exact: true })).toHaveValue(`Refund question: ${PUBLIC_REF}`);
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue("");
  expect(createCalls).toEqual([]);
  expect(containment.httpViolations).toEqual([]); expect(containment.wsViolations).toEqual([]);
  await context.close();
});

test("refund context drops a pending seller A lookup when the workspace becomes seller B", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  const containment = await installNetworkContainment(context);
  const page = await context.newPage();
  orderDelay = 500;
  await page.goto(`${BROWSER_ORIGIN}/seller/support?orderId=${ORDER_ID}&topic=refund`);
  await expect.poll(() => orderCalls.length).toBeGreaterThan(0);
  currentSellerId = "seller-fixture-2";
  await page.evaluate(() => {
    const user = JSON.parse(localStorage.getItem("zogular_auth_user")!);
    localStorage.setItem("zogular_auth_user", JSON.stringify({ ...user, id: "seller-fixture-2" }));
    dispatchEvent(new Event("zogular:auth-session-changed"));
  });
  await expect(page.getByRole("region", { name: "Order support request" })).toContainText("We could not confirm");
  await expect(page.getByText(`Refund question: ${PUBLIC_REF}`, { exact: true })).toHaveCount(0);
  expect(createCalls).toEqual([]);
  expect(containment.httpViolations).toEqual([]); expect(containment.wsViolations).toEqual([]);
  await context.close();
});
