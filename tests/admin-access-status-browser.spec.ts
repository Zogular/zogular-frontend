import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { prepareApplication, dispose, vacancy } from "./helpers/access-fixture-launcher.cjs";
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { confirmContactPolicy, type ContactPolicy } from "../src/services/admin/access";

const host = "127.0.0.1";
const appPort = 3244;
const apiPort = 5044;
const appOrigin = `http://${host}:${appPort}`;
const apiOrigin = `http://${host}:${apiPort}`;
const csrfToken = "fixture-access-csrf";
const reason = "Quarterly access review completed.";
const actorId = "actor-fixture";
const subjectId = "staff-fixture";
const targetName = "Mwansa Banda";
const defaultPermissions = ["access_admin_panel", "view_all_users", "manage_roles", "edit_users"];
const createdAt = "2026-01-01T10:00:00.000Z";
const longEmail = `${"accessreview".repeat(5)}@example.test`;

type Mode = "success" | "invalid" | "unauthenticated" | "forbidden" | "conflict" | "wrong-id" | "wrong-status";
type CapturedMutation = { method: string; path: string; csrf: string | undefined; body: unknown };

let fixture: Server | undefined;
let next: ChildProcess | undefined;
let access: ReturnType<typeof createFixtureState>;

function createFixtureState() {
  return {
    actorRole: "SUPER_ADMIN",
    actorId,
    permissions: [...defaultPermissions],
    active: true,
    mode: "success" as Mode,
    listStatus: 200,
    reads: 0,
    mutations: [] as CapturedMutation[],
    contact: { status: 200, writeStatus: 200, canWrite: true, effect: "INHERIT", allowed: true,
      reads: [] as string[], writes: [] as CapturedMutation[], hold: null as Promise<void> | null,
      extra: false, wrongSubject: false, transactions: 0, revision: null as number | null, updatedAt: createdAt,
      invalidAck: null as "flag" | "revision" | "timestamp" | null },
    mutationHold: null as Promise<void> | null,
  };
}

function send(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

async function handleFixture(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", apiOrigin);
  // Synthetic counterpart of the backend's before-auth contact-family privacy contract.
  if (/^\/api\/v1\/admin\/users\/[^/]+\/seller-contact-permission$/i.test(url.pathname)) {
    res.setHeader("Cache-Control", "private, no-store");
  }
  const sessionActor = req.headers.authorization === "Bearer second-admin-fixture-token" ? "second-actor"
    : req.headers.authorization === "Bearer admin-fixture-token" ? access.actorId : null;
  if (req.method === "GET" && url.pathname === "/api/v1/user/me") {
    return send(res, 200, {
      status: "success",
      data: { user: { id: sessionActor, name: "Fixture Reviewer", email: "reviewer@example.test",
        role: access.actorRole, permissions: access.permissions } },
    });
  }
  if (req.method === "GET" && url.pathname === "/api/v1/auth/csrf-token") {
    res.setHeader("Set-Cookie", `_csrf=${csrfToken}; Path=/; HttpOnly; SameSite=Lax`);
    res.setHeader("X-CSRF-Token", csrfToken);
    return send(res, 200, { status: "success", data: { csrfToken } });
  }
  if (req.method === "GET" && url.pathname === "/api/v1/admin/users") {
    access.reads += 1;
    if (access.listStatus !== 200) {
      return send(res, access.listStatus, { status: "fail", message: "internal-fixture-detail" });
    }
    const users = [
      { id: subjectId, firstName: "Mwansa", lastName: "Banda", email: longEmail,
        role: "TECH_ADMIN", isActive: access.active, createdAt },
      { id: sessionActor, firstName: "Fixture", lastName: "Reviewer", email: "reviewer@example.test",
        role: access.actorRole, isActive: true, createdAt },
      { id: "protected-fixture", firstName: "Protected", lastName: "Admin", email: "protected@example.test",
        role: "SUPER_ADMIN", isActive: true, createdAt },
      { id: "second-fixture", firstName: "Second", lastName: "Reviewer", role: "TECH_ADMIN", isActive: true, createdAt },
      { id: "ops-fixture", firstName: "Ops", lastName: "Admin", role: "OPERATIONS", isActive: true, createdAt },
    ];
    return send(res, 200, { status: "success", results: users.length,
      pagination: { total: users.length, page: 1, limit: 100, pages: 1 }, data: { users } });
  }
  const contactTarget = /^\/api\/v1\/admin\/users\/(staff-fixture|second-fixture)\/seller-contact-permission$/.exec(url.pathname)?.[1];
  if (contactTarget) {
    const contact = access.contact;
    const write = req.method === "PATCH";
    const previousUpdatedAt = contact.updatedAt;
    let changed = false;
    if (write) {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      contact.writes.push({ method: "PATCH", path: url.pathname, csrf: req.headers["x-csrf-token"] as string, body });
      if (!sessionActor || sessionActor !== body.expectedActorId) return send(res, 401, { status: "fail", message: "Session changed." });
      if (contact.writeStatus === 200) {
        if (body.expectedUpdatedAt !== contact.updatedAt || body.expectedRevision !== contact.revision) {
          return send(res, 409, { status: "fail", message: "Review changed." });
        }
        changed = body.effect !== contact.effect;
        if (changed) {
          contact.transactions++;
          contact.revision = (contact.revision ?? 0) + 1;
          contact.effect = body.effect;
          contact.allowed = body.effect !== "DENY";
          contact.updatedAt = new Date(Date.parse(contact.updatedAt) + 1).toISOString();
        }
      }
    } else if (req.method === "GET") contact.reads.push(contactTarget);
    else return send(res, 405, {});
    const status = write ? contact.writeStatus : contact.status;
    const result = { status: "success", data: { policy: { userId: contact.wrongSubject ? "wrong" : contactTarget,
      role: "TECH_ADMIN",
      updatedAt: write && contact.invalidAck === "timestamp"
        ? new Date(Date.parse(previousUpdatedAt) - 1).toISOString() : contact.updatedAt,
      revision: write && contact.invalidAck === "revision" ? 3 : contact.revision,
      effect: contact.effect, allowed: contact.allowed, canWrite: contact.canWrite,
      ...(contact.extra ? { privateDiagnostic: "internal-fixture-detail" } : {}) },
      ...(write ? { changed: contact.invalidAck === "flag" ? !changed : changed } : {}) } };
    await contact.hold;
    return send(res, status, status === 200 ? result : {status: "fail", message: "internal-fixture-detail"});
  }
  if (req.method === "PATCH" && /^\/api\/v1\/admin\/users\/[^/]+\/toggle-status$/.test(url.pathname)) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as { isActive: boolean };
    access.mutations.push({ method: req.method, path: url.pathname, csrf: req.headers["x-csrf-token"] as string, body });
    await access.mutationHold;
    const failure = { status: "fail", message: "internal-fixture-detail" };
    if (access.mode === "invalid") return send(res, 400, failure);
    if (access.mode === "unauthenticated") return send(res, 401, failure);
    if (access.mode === "forbidden") return send(res, 403, failure);
    if (access.mode === "conflict") return send(res, 409, failure);
    if (!req.headers.cookie?.includes(`_csrf=${csrfToken}`) || req.headers["x-csrf-token"] !== csrfToken) {
      return send(res, 403, failure);
    }
    if (access.mode === "success") access.active = body.isActive;
    return send(res, 200, { status: "success", data: { user: {
      id: access.mode === "wrong-id" ? "different-fixture" : subjectId,
      isActive: access.mode === "wrong-status" ? !body.isActive : body.isActive,
    } } });
  }
  send(res, 404, { status: "fail", message: "Fixture route not found" });
}

// Only these two loopback services participate in interactive acceptance.
// Build and serve the same fresh scratch with fixed fixture API settings.

test.use({ serviceWorkers: "block", channel: "chrome" });
test.describe.configure({ mode: "default", timeout: 60_000 });
test.beforeAll(async () => {
  test.setTimeout(360_000);
  await vacancy(appPort);
  await vacancy(apiPort);
  const launch = prepareApplication();
  await vacancy(appPort);
  access = createFixtureState();
  fixture = createServer((req, res) => {
    void handleFixture(req, res).catch(() => send(res, 500, { status: "error" }));
  });
  fixture.listen({ host, port: apiPort, exclusive: true });
  await once(fixture, "listening");
  const child = launch();
  next = child;
  let failed = false;
  let listening = false;
  let tail = "";
  child.once("error", () => { failed = true; });
  child.once("exit", () => { failed = true; });
  // In the pinned production CLI this banner is emitted inside server.on("listening").
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (!listening) {
      const message = tail + chunk;
      listening = /(?:^|\n)[^\r\n]{0,12}Ready in \d/.test(message);
      tail = listening ? "" : message.slice(-64);
    }
  });
  for (let attempt = 0; attempt < 60; attempt++) {
    if (failed || child.exitCode !== null || child.signalCode !== null) break;
    if (listening) {
      const response = await fetch(`${appOrigin}/admin/login`, {
        redirect: "error", signal: AbortSignal.timeout(1000),
      }).catch(() => null);
      const ok = response?.status === 200 && response.headers.get("content-type")?.startsWith("text/html");
      await response?.body?.cancel();
      if (ok && !failed && child.exitCode === null && child.signalCode === null) return;
    }
    await new Promise((resolveAttempt) => setTimeout(resolveAttempt, 250));
  }
  throw new Error("Owned Access server did not become ready on the fixture endpoint.");
});

test.afterAll(async () => { await dispose(next, fixture); });

test.beforeEach(async ({ context }) => {
  access = createFixtureState();
  await containNetwork(context);
  await context.addCookies([{ name: "zogular_admin_session", value: "admin-fixture-token", url: appOrigin }]);
});

async function containNetwork(context: BrowserContext) {
  await context.addInitScript(() => { Reflect.deleteProperty(Navigator.prototype, "serviceWorker"); });
  await context.route("**/*", async (route) => {
    const { origin, pathname, protocol } = new URL(route.request().url());
    if (origin === "https://va.vercel-scripts.com" || (origin === appOrigin && pathname.startsWith("/_vercel/"))) {
      return route.fulfill({ status: 204, contentType: "application/javascript", body: "" });
    }
    if (origin === appOrigin || origin === apiOrigin || protocol === "data:" || protocol === "blob:") {
      return route.continue();
    }
    return route.abort("blockedbyclient");
  });
  await context.routeWebSocket("**/*", (socket) => {
    const origin = new URL(socket.url().replace(/^ws/, "http")).origin;
    if (origin === appOrigin || origin === apiOrigin) socket.connectToServer();
    else void socket.close({ code: 1008, reason: "Non-loopback address blocked" });
  });
}

async function openAdmin(page: Page, name = targetName, listScreenshotPath?: string, verifyHeader?: () => Promise<void>) {
  await page.goto(`${appOrigin}/admin/access`, { waitUntil: "domcontentloaded" });
  const row = page.getByRole("button", { name, exact: true });
  await expect(row).toBeVisible();
  if (listScreenshotPath) {
    const table = page.getByRole("table");
    const adminRow = table.getByRole("row").filter({ has: row });
    await expect(adminRow.getByText("Active", { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(adminRow.getByText("TECH ADMIN", { exact: true }).filter({ visible: true })).toBeInViewport({ ratio: 1 });
    expect(await table.evaluate((el) => {
      const scroller = el.parentElement;
      return !!scroller && scroller.scrollWidth <= scroller.clientWidth + 1;
    })).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: listScreenshotPath, animations: "disabled" });
  }
  await verifyHeader?.();
  await row.focus();
  await row.press("Enter");
  const sheet = page.getByRole("dialog", { name: "Administrator Context" });
  await expect(sheet).toBeVisible();
  return sheet;
}

async function openConfirmation(page: Page, action: "Revoke access" | "Restore access") {
  const trigger = page.getByRole("button", { name: action, exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: action, exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function settlePanelMotion(panel: Locator) {
  // Opening translations may intentionally put part of the panel offscreen.
  await panel.evaluate(async (element) => {
    await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
  });
}

function confirmPayload(isActive: boolean) {
  return {
    method: "PATCH",
    path: `/api/v1/admin/users/${subjectId}/toggle-status`,
    csrf: csrfToken,
    body: { isActive, reason, reasonCode: isActive ? "APPROVED_REACTIVATION" : "APPROVED_DEACTIVATION" },
  };
}

const contactPanel = (page: Page) => page.getByRole("region", { name: "Seller contact permission" });

/** A confirmed401 invalidates the complete directory decision context, including open portals. */
async function expectDirectoryPurged(page: Page) {
  await expect(page.getByRole("alert").filter({ hasText: "Your session is no longer authorized." })).toBeVisible();
  await expect(page.getByRole("table")).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Administrator Context" })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Revoke access", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^(Revoke access|Restore access|Confirm change|Refresh permission|Refresh admins)$/ })).toHaveCount(0);
  await expect(contactPanel(page)).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(targetName);
  await expect(page.locator("body")).not.toContainText(longEmail);
  await expect(page.locator("body")).not.toContainText(reason);
  const stored = await page.evaluate(() => [localStorage, sessionStorage].flatMap(storage =>
    Array.from({ length: storage.length }, (_, index) => storage.getItem(storage.key(index)!))));
  expect(JSON.stringify(stored)).not.toContain(targetName);
  expect(JSON.stringify(stored)).not.toContain(longEmail);
  expect(JSON.stringify(stored)).not.toContain(reason);
}
test("contact contract: unchanged decisions retain their revision; resets advance without wrapping or losing the tombstone", () => {
  const current: ContactPolicy = { userId: subjectId, role: "TECH_ADMIN", updatedAt: createdAt, revision: null,
    effect: "INHERIT", allowed: true, canWrite: true };
  const newer = "2026-01-01T10:00:00.001Z";
  const ack = (revision: number | null, changed: boolean, updatedAt = changed ? newer : createdAt) =>
    ({status:"success", data:{policy:{...current,revision,updatedAt},changed}});
  for (const revision of [null, 7, 2147483647]) {
    const before = {...current, revision};
    expect(confirmContactPolicy(before, "INHERIT", ack(revision, false))).toEqual(before);
    expect(() => confirmContactPolicy(before, "INHERIT", ack(revision, true))).toThrow();
    expect(() => confirmContactPolicy(before, "INHERIT", ack(8, false))).toThrow();
  }
  const explicit: ContactPolicy = {...current, effect:"DENY", allowed:false, revision:7};
  expect(confirmContactPolicy(explicit, "INHERIT", ack(8, true))).toMatchObject({ revision: 8, updatedAt: newer });
  expect(() => confirmContactPolicy(explicit, "INHERIT", ack(8, true, createdAt))).toThrow();
  expect(() => confirmContactPolicy(current, "INHERIT", ack(null, false, newer))).toThrow();
  for (const revision of [null, 7, 9]) expect(() => confirmContactPolicy(explicit, "INHERIT", ack(revision, true))).toThrow();
  expect(() => confirmContactPolicy({...explicit,revision:2147483647}, "INHERIT", ack(2147483648, true))).toThrow();
});

test("contact policy: a second decision uses the saved account version", async ({ page }) => {
  await openAdmin(page);
  const panel = contactPanel(page);
  await (await reviewContact(page)).click();
  await expect(panel).toContainText("Permission saved.");
  const savedVersion = access.contact.updatedAt;
  expect(Date.parse(savedVersion)).toBeGreaterThan(Date.parse(createdAt));
  await panel.getByLabel("Assigned rule").selectOption("INHERIT");
  await panel.getByRole("textbox").fill(reason);
  await panel.getByRole("button", { name: "Review change" }).click();
  await panel.getByRole("button", { name: "Confirm change" }).click();
  await expect(panel).toContainText("Effective access: Allowed");
  expect(access.contact.writes).toHaveLength(2);
  expect(access.contact.writes[1].body).toMatchObject({ expectedUpdatedAt: savedVersion, expectedRevision: 1, effect: "INHERIT" });
  expect(access.contact.revision).toBe(2);
});

test("contact policy: an unchanged decision through the proxy retains both versions", async ({ page }) => {
  Object.assign(access.contact, { effect: "DENY", allowed: false, revision: 7 });
  await openAdmin(page);
  const panel = contactPanel(page);
  await expect(panel).toContainText("Effective access: Denied");
  await panel.getByRole("textbox").fill(reason);
  await expect(panel.getByRole("button", { name: "Review change" })).toBeDisabled();
  expect(access.contact.writes).toHaveLength(0);

  const current: ContactPolicy = { userId: subjectId, role: "TECH_ADMIN", updatedAt: createdAt, revision: 7,
    effect: "DENY", allowed: false, canWrite: true };
  const body = { expectedActorId: actorId, expectedRole: current.role, expectedUpdatedAt: current.updatedAt,
    expectedRevision: current.revision, effect: current.effect, reason };
  const result = await page.evaluate(async (input) => {
    const csrf = await fetch("/api/backend/auth/csrf-token", { cache: "no-store", redirect: "error" });
    const csrfPayload = await csrf.json() as { data?: { csrfToken?: unknown } };
    const token = csrfPayload.data?.csrfToken;
    if (!csrf.ok || typeof token !== "string" || !token) throw new Error("Missing fixture CSRF token");
    const response = await fetch(input.path, {
      method: "PATCH", redirect: "error",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
      body: JSON.stringify(input.body),
    });
    return { status: response.status, payload: await response.json() as unknown };
  }, { body, path: `/api/backend/admin/users/${subjectId}/seller-contact-permission` });

  expect(result.status).toBe(200);
  expect(confirmContactPolicy(current, current.effect, result.payload)).toEqual(current);
  expect(access.contact.writes).toHaveLength(1);
  expect(access.contact.writes[0].csrf).toBe(csrfToken);
  expect(access.contact).toMatchObject({ updatedAt: createdAt, revision: 7, transactions: 0 });
});

test("contact policy: unrelated admin role has no contact toggle", async ({ page }) => {
  await openAdmin(page);
  await page.getByRole("button", { name: "Close panel" }).click();
  await page.getByRole("button", { name: "Ops Admin", exact: true }).click();
  await expect(contactPanel(page)).toHaveCount(0);
  expect(access.contact.writes).toHaveLength(0);
});

async function reviewContact(page: Page) {
  const panel = contactPanel(page);
  await panel.getByLabel("Assigned rule").selectOption("DENY");
  const review = panel.getByRole("button", { name: "Review change" });
  await panel.getByRole("textbox").fill("   why   ");
  await expect(review).toBeDisabled();
  await panel.getByRole("textbox").fill(`  ${reason}  `);
  await panel.getByRole("textbox").press("Tab");
  await expect(review).toBeFocused();
  await page.keyboard.press("Enter");
  const back = panel.getByRole("button", {name:"Back",exact:true});
  await expect(back).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(review).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(back).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("button", {name:"Confirm change"})).toBeFocused();
  return panel.getByRole("button", { name: "Confirm change" });
}

for (const width of [320, 1440]) {
  test(`contact policy: separate assigned and effective access, deliberate save at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
    await openAdmin(page);
    const panel = contactPanel(page);
    await expect(panel).toContainText("Assigned rule: Use role default");
    await expect(panel).toContainText("Effective access: Allowed");
    const submit = await reviewContact(page);
    expect(access.contact.writes).toHaveLength(0);
    await submit.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("contact-confirm.png"), animations: "disabled" });
    await submit.click();
    await expect(panel).toContainText("Effective access: Denied");
    await expect(panel).toContainText("Permission saved.");
    expect(access.contact.writes).toEqual([{ method: "PATCH", path: `/api/v1/admin/users/${subjectId}/seller-contact-permission`,
      csrf: csrfToken, body: { expectedActorId: actorId, expectedRole: "TECH_ADMIN", expectedUpdatedAt: createdAt, expectedRevision: null, effect: "DENY", reason } }]);
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    access.contact.canWrite = false;
    await page.getByRole("button", { name: "Close panel" }).click();
    await page.getByRole("button", {name: targetName, exact: true}).click();
    await expect(panel).toContainText("read-only");
    await expect(panel.getByRole("combobox")).toHaveCount(0);
    expect(access.contact.writes).toHaveLength(1);
  });
}

test("contact policy: conflict requires a deliberate fresh read and new confirmation", async ({ page }) => {
  access.contact.writeStatus = 409;
  await openAdmin(page);
  await (await reviewContact(page)).click();
  const panel = contactPanel(page);
  await expect(panel.getByRole("alert")).toContainText("This permission changed");
  await expect(panel.getByRole("button", { name: "Refresh permission" })).toBeFocused();
  await expect(panel.getByRole("combobox")).toHaveCount(0);
  expect(access.contact.reads).toEqual([subjectId]);
  await panel.getByRole("button", { name: "Refresh permission" }).click();
  await expect(panel.getByRole("button", { name: "Review change" })).toBeDisabled();
  expect(access.contact.reads).toEqual([subjectId, subjectId]);
  expect(access.contact.writes).toHaveLength(1);
});

for (const denial of ["forbidden", "unauthenticated", "malformed-401", "malformed-403"] as const) {
  test(`contact policy: ${denial} purges decision fields without replay or diagnostic disclosure`, async ({ page }, info) => {
    const status = denial === "unauthenticated" || denial === "malformed-401" ? 401 : 403;
    access.contact.writeStatus = status;
    const refreshes: string[] = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname.endsWith("/auth/refresh-token")) refreshes.push(request.url());
    });
    if (denial.startsWith("malformed")) await page.route(`**/api/backend/admin/users/${subjectId}/seller-contact-permission`, async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      const response = await route.fetch();
      expect(response.status()).toBe(status);
      expect(response.headers()["cache-control"]).toBe("private, no-store");
      await route.fulfill({ response, body: '{"message":"internal-fixture-detail"', contentType: "application/json" });
    });
    const sheet = await openAdmin(page);
    const submit = await reviewContact(page);
    const response = page.waitForResponse(res => res.url().endsWith(`/admin/users/${subjectId}/seller-contact-permission`) && res.request().method() === "PATCH");
    const held = Promise.withResolvers<void>();
    try {
      if (status === 401) access.contact.hold = held.promise;
      await submit.click();
      if (status === 401) {
        await expect.poll(() => access.contact.writes.length).toBe(1);
        const statusDialog = await openConfirmation(page, "Revoke access");
        await statusDialog.getByRole("textbox", { name: "Reason" }).fill(reason);
      }
    } finally { held.resolve(); access.contact.hold = null; }
    expect((await response).status()).toBe(status);
    expect(await (await response).headerValue("cache-control")).toBe("private, no-store");
    const panel = contactPanel(page);
    if (status === 401) {
      await expectDirectoryPurged(page);
    } else {
      await expect(panel.getByRole("alert")).toContainText("could not be confirmed");
      await expect(panel.getByRole("button", { name: "Refresh permission" })).toBeFocused();
      await expect(panel).not.toContainText("Assigned rule:");
      await expect(panel).not.toContainText("Effective access:");
      await expect(sheet.getByText(`Email: ${longEmail}`, { exact: true })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Revoke access", exact: true })).toBeVisible();
      await expect(page.getByRole("alert").filter({ hasText: "Your session is no longer authorized." })).toHaveCount(0);
    }
    await expect(sheet.getByRole("combobox")).toHaveCount(0);
    await expect(sheet.getByRole("textbox")).toHaveCount(0);
    await expect(sheet.getByRole("button", { name: "Confirm change" })).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(reason);
    await expect(page.locator("body")).not.toContainText(/internal-fixture-detail|SyntaxError|Unexpected|JSON|stack|csrf/i);
    expect(access.contact.writes).toEqual([{ method: "PATCH", path: `/api/v1/admin/users/${subjectId}/seller-contact-permission`,
      csrf: csrfToken, body: { expectedActorId: actorId, expectedRole: "TECH_ADMIN", expectedUpdatedAt: createdAt,
        expectedRevision: null, effect: "DENY", reason } }]);
    expect(access.contact.reads).toEqual([subjectId]);
    expect(access.contact).toMatchObject({ effect: "INHERIT", revision: null, updatedAt: createdAt, transactions: 0 });
    expect(refreshes).toEqual([]);
    expect(access.mutations).toEqual([]);
    expect(access.reads).toBe(1);
    await page.screenshot({ path: info.outputPath(`contact-${denial}-purged.png`), animations: "disabled" });
  });
}

for (const denial of ["unauthenticated", "malformed-401", "forbidden", "malformed-403"] as const) {
  test(`contact policy: GET ${denial} purges only the authorized scope without replay`, async ({ page }, info) => {
    const status = denial === "unauthenticated" || denial === "malformed-401" ? 401 : 403;
    access.contact.status = status;
    const held = Promise.withResolvers<void>();
    access.contact.hold = held.promise;
    const refreshes: string[] = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname.endsWith("/auth/refresh-token")) refreshes.push(request.url());
    });
    if (denial.startsWith("malformed")) await page.route(`**/api/backend/admin/users/${subjectId}/seller-contact-permission`, async route => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      expect(response.status()).toBe(status);
      expect(response.headers()["cache-control"]).toBe("private, no-store");
      await route.fulfill({ response, body: '{"message":"internal-fixture-detail"', contentType: "application/json" });
    });
    try {
      const response = page.waitForResponse(res => res.url().endsWith(`/admin/users/${subjectId}/seller-contact-permission`) && res.request().method() === "GET");
      const sheet = await openAdmin(page);
      await expect.poll(() => access.contact.reads.length).toBe(1);
      const dialog = await openConfirmation(page, "Revoke access");
      await dialog.getByRole("textbox", { name: "Reason" }).fill(reason);
      held.resolve(); access.contact.hold = null;
      expect((await response).status()).toBe(status);
      expect(await (await response).headerValue("cache-control")).toBe("private, no-store");
      if (status === 401) await expectDirectoryPurged(page);
      else {
        await expect(dialog).toBeVisible();
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(contactPanel(page).getByRole("alert")).toContainText("unavailable");
        await expect(sheet.getByText(`Email: ${longEmail}`, { exact: true })).toBeVisible();
        await expect(sheet.getByRole("button", { name: "Revoke access", exact: true })).toBeVisible();
        await expect(page.getByRole("alert").filter({ hasText: "Your session is no longer authorized." })).toHaveCount(0);
      }
      await expect(page.locator("body")).not.toContainText(/internal-fixture-detail|SyntaxError|Unexpected|JSON|stack|csrf/i);
      expect(access.reads).toBe(1);
      expect(access.contact.reads).toEqual([subjectId]);
      expect(access.contact.writes).toEqual([]);
      expect(access.mutations).toEqual([]);
      expect(refreshes).toEqual([]);
      await page.screenshot({ path: info.outputPath(`contact-get-${denial}.png`), animations: "disabled" });
    } finally { held.resolve(); access.contact.hold = null; }
  });
}

for (const failure of ["timeout", "disconnection"] as const) {
  test(`contact policy: ${failure} after an applied save stays uncertain until a fresh read without replay`, async ({ page }, info) => {
    const held = Promise.withResolvers<void>();
    const refreshes: string[] = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname.endsWith("/auth/refresh-token")) refreshes.push(request.url());
    });
    if (failure === "disconnection") await page.route(`**/api/backend/admin/users/${subjectId}/seller-contact-permission`, async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      expect(response.headers()["cache-control"]).toBe("private, no-store");
      expect(access.contact.transactions).toBe(1);
      await route.abort("connectionreset");
    });
    try {
      await openAdmin(page);
      const submit = await reviewContact(page);
      if (failure === "timeout") access.contact.hold = held.promise;
      await submit.click();
      await expect.poll(() => access.contact.transactions).toBe(1);
      const storedVersion = access.contact.updatedAt;
      expect(Date.parse(storedVersion)).toBeGreaterThan(Date.parse(createdAt));
      expect(access.contact).toMatchObject({ effect: "DENY", allowed: false, revision: 1 });
      const panel = contactPanel(page);
      await expect(panel.getByRole("alert")).toContainText("could not be confirmed", { timeout: 15_000 });
      await expect(panel.getByRole("button", { name: "Refresh permission" })).toBeFocused();
      await expect(panel.getByRole("combobox")).toHaveCount(0);
      await expect(panel.getByRole("textbox")).toHaveCount(0);
      await expect(panel.getByRole("button", { name: "Confirm change" })).toHaveCount(0);
      await expect(panel).not.toContainText("Permission saved.");
      await expect(panel).not.toContainText(reason);
      await expect(panel).not.toContainText(/internal-fixture-detail|timed out|Network connection failed|ECONN|TypeError|csrf/i);
      expect(access.contact.reads).toEqual([subjectId]);
      expect(access.contact.writes).toHaveLength(1);
      expect(access.contact.writes[0]).toMatchObject({ csrf: csrfToken, body: {
        expectedActorId: actorId, expectedRole: "TECH_ADMIN", expectedUpdatedAt: createdAt,
        expectedRevision: null, effect: "DENY", reason,
      } });
      await page.screenshot({ path: info.outputPath(`contact-${failure}-uncertain.png`), animations: "disabled" });
      held.resolve(); access.contact.hold = null;
      const readback = page.waitForResponse(res => res.url().endsWith(`/admin/users/${subjectId}/seller-contact-permission`) && res.request().method() === "GET");
      await panel.getByRole("button", { name: "Refresh permission" }).click();
      expect((await readback).status()).toBe(200);
      expect(await (await readback).headerValue("cache-control")).toBe("private, no-store");
      await expect(panel).toContainText("Assigned rule: Deny");
      await expect(panel).toContainText("Effective access: Denied");
      await expect(panel.getByLabel("Assigned rule")).toHaveValue("DENY");
      await expect(panel.getByRole("button", { name: "Review change" })).toBeDisabled();
      await expect(panel).not.toContainText("Permission saved.");
      expect(access.contact.reads).toEqual([subjectId, subjectId]);
      expect(access.contact.writes).toHaveLength(1);
      expect(access.contact).toMatchObject({ revision: 1, updatedAt: storedVersion, transactions: 1 });
      expect(refreshes).toEqual([]);
      await page.screenshot({ path: info.outputPath(`contact-${failure}-readback.png`), animations: "disabled" });
    } finally { held.resolve(); access.contact.hold = null; }
  });
}

for (const gate of ["readonly", "404", "extra", "wrong subject", "inactive", "self", "protected", "role", "permission"] as const) {
  test(`contact policy: ${gate} cannot write`, async ({ page }) => {
    access.contact.canWrite = gate !== "readonly";
    access.contact.status = gate === "404" ? 404 : 200;
    access.contact.extra = gate === "extra";
    access.contact.wrongSubject = gate === "wrong subject";
    access.active = gate !== "inactive";
    if (gate === "role") access.actorRole = "TECH_ADMIN";
    if (gate === "permission") {
      access.permissions = defaultPermissions.filter(p => p !== "manage_roles");
      await page.goto(`${appOrigin}/admin/access`);
      await expect(page.getByRole("heading", { name: "Page unavailable" })).toBeVisible();
      expect(access.contact.reads).toEqual([]);
      expect(access.contact.writes).toEqual([]);
      return;
    }
    const sheet = await openAdmin(page, gate === "self" ? "Fixture Reviewer" : gate === "protected" ? "Protected Admin" : targetName);
    if (gate === "readonly") await expect(contactPanel(page)).toContainText("read-only");
    else if (["404","extra","wrong subject"].includes(gate)) await expect(contactPanel(page)).toContainText("unavailable");
    else { await expect(contactPanel(page)).toHaveCount(0); expect(access.contact.reads).toEqual([]); }
    await expect(sheet).not.toContainText("internal-fixture-detail");
    await expect(sheet.getByRole("combobox")).toHaveCount(0);
    expect(access.contact.writes).toEqual([]);
  });
}

test("contact policy: late target read and save cannot populate another selected account", async ({ page }) => {
  for (const operation of ["read", "save"]) {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    access.contact.hold = operation === "read" ? hold : null;
    try {
      const sheet = await openAdmin(page);
      if (operation === "save") {
        const submit = await reviewContact(page);
        access.contact.hold = hold;
        await submit.click();
        await expect.poll(() => access.contact.writes.length).toBe(1);
      } else await expect.poll(() => access.contact.reads.includes(subjectId)).toBe(true);
      await sheet.getByRole("button", { name: "Close panel" }).click();
      access.contact.hold = null; access.contact.canWrite = false;
      await page.getByRole("button", { name: "Second Reviewer" }).click();
      await expect(contactPanel(page)).toContainText("read-only");
      release();
      await expect(contactPanel(page).getByRole("combobox")).toHaveCount(0);
      await expect(contactPanel(page)).not.toContainText("Permission saved.");
    } finally { release(); access.contact.hold = null; access.contact.canWrite = true; }
  }
});

test("contact policy: a session departure invalidates a prepared decision across targets and account change", async ({ page }) => {
  const sheet = await openAdmin(page);
  await reviewContact(page);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  await expect(sheet.getByRole("button", { name: "Confirm change" })).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText(`Email: ${longEmail}`, { exact: true })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Revoke access", exact: true })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "Your session is no longer authorized." })).toHaveCount(0);
  await sheet.getByRole("button", { name: "Close panel" }).click();
  await page.getByRole("button", { name: "Second Reviewer" }).click();
  access.actorId = "another-actor";
  access.permissions = defaultPermissions.filter(p => p !== "manage_roles");
  await sheet.getByRole("button", { name: /Reopen Access Control/ }).click();
  await expect(page.getByRole("heading", { name: "Page unavailable" })).toBeVisible();
  await expect(contactPanel(page)).toHaveCount(0);
  expect(access.contact.reads).toEqual([subjectId]);
  expect(access.contact.writes).toEqual([]);
});

test("contact policy: a cookie switch in a visible window fences the old actor before any fixture transaction", async ({ context, page }) => {
  await openAdmin(page);
  const submit = await reviewContact(page);
  await context.addCookies([{name:"zogular_admin_session", value:"second-admin-fixture-token", url:appOrigin, httpOnly:true}]);
  expect(await page.evaluate(() => document.visibilityState)).toBe("visible");
  await submit.click();
  await expectDirectoryPurged(page);
  expect(access.contact.writes.map(write => write.body)).toEqual([expect.objectContaining({ expectedActorId: actorId })]);
  expect(access.contact.transactions).toBe(0);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: targetName, exact: true }).click();
  await expect(contactPanel(page)).toContainText("Assigned rule: Use role default");
  expect(access.contact.writes).toHaveLength(1);
  await (await reviewContact(page)).click();
  await expect(contactPanel(page)).toContainText("Permission saved.");
  expect(access.contact.writes[1].body).toMatchObject({expectedActorId:"second-actor"});
  expect(access.contact.transactions).toBe(1);
});

for (const invalid of [
  { effect: "ALLOW", allowed: true, revision: null },
  { effect: "DENY", allowed: false, revision: null },
  { effect: "ALLOW", allowed: false, revision: 1 },
  { effect: "DENY", allowed: true, revision: 1 },
]) {
  test(`contact policy: rejects inconsistent ${invalid.effect} allowed=${invalid.allowed} revision=${invalid.revision}`, async ({page}) => {
    Object.assign(access.contact, invalid);
    await openAdmin(page);
    await expect(contactPanel(page).getByRole("alert")).toContainText("unavailable");
    await expect(contactPanel(page).getByRole("combobox")).toHaveCount(0);
    expect(access.contact.writes).toEqual([]);
  });
}

for (const malformed of ["extra field", "stale timestamp", "wrong change flag", "skipped revision"] as const) {
  test(`contact policy: ${malformed} in save confirmation cannot authorize another write`, async ({ page }) => {
    await openAdmin(page);
    const submit = await reviewContact(page);
    if (malformed === "extra field") access.contact.extra = true;
    else if (malformed === "stale timestamp") access.contact.invalidAck = "timestamp";
    else access.contact.invalidAck = malformed === "wrong change flag" ? "flag" : "revision";
    await submit.click();
    const panel = contactPanel(page);
    await expect(panel.getByRole("alert")).toContainText("could not be confirmed");
    await expect(panel.getByRole("button", { name: "Refresh permission" })).toBeFocused();
    await expect(panel).not.toContainText("internal-fixture-detail");
    await expect(panel.getByRole("button", { name: "Confirm change" })).toHaveCount(0);
    access.contact.extra = false;
    await panel.getByRole("button", { name: "Refresh permission" }).click();
    await expect(panel).toContainText("Effective access: Denied");
    expect(access.contact.writes).toHaveLength(1);
    expect(access.contact.transactions).toBe(1);
  });
}

test("revokes and restores access once per confirmation using the strict audited PATCH contract", async ({ page }) => {
  const sheet = await openAdmin(page);
  const revoke = await openConfirmation(page, "Revoke access");
  const reasonField = revoke.getByRole("textbox", { name: "Reason" });
  const submit = revoke.getByRole("button", { name: "Revoke access", exact: true });
  await reasonField.fill("   too short   ");
  await submit.click();
  await expect(revoke.getByRole("alert")).toContainText("10 and 500 characters");
  await expect(reasonField).toBeFocused();
  expect(access.mutations).toHaveLength(0);
  await reasonField.fill(`  ${reason}  `);
  await submit.click();
  await expect(revoke).toBeHidden();
  await expect(sheet.getByRole("button", { name: "Restore access", exact: true })).toBeFocused();
  expect(access.mutations).toEqual([confirmPayload(false)]);
  expect(access.reads).toBe(1);

  const restore = await openConfirmation(page, "Restore access");
  await restore.getByRole("textbox", { name: "Reason" }).fill(reason);
  await restore.getByRole("button", { name: "Restore access", exact: true }).click();
  await expect(restore).toBeHidden();
  await expect(sheet.getByRole("button", { name: "Revoke access", exact: true })).toBeVisible();
  expect(access.mutations).toEqual([confirmPayload(false), confirmPayload(true)]);
  expect(access.reads).toBe(1);
});

test("does not expose a status action on self or a protected super administrator", async ({ page }) => {
  for (const name of ["Fixture Reviewer", "Protected Admin"]) {
    const sheet = await openAdmin(page, name);
    await expect(sheet.getByRole("button", { name: /revoke access|restore access/i })).toHaveCount(0);
  }
  expect(access.mutations).toHaveLength(0);
});

for (const actor of [
  { role: "SUPER_ADMIN", permissions: defaultPermissions.filter((p) => p !== "edit_users") },
  { role: "OPERATIONS", permissions: defaultPermissions },
]) {
  test(`does not expose a status action for ${actor.role} with incomplete mutation authority`, async ({ page }) => {
    access.actorRole = actor.role;
    access.permissions = actor.permissions;
    const sheet = await openAdmin(page);
    await expect(sheet.getByRole("button", { name: /revoke access|restore access/i })).toHaveCount(0);
    expect(access.mutations).toHaveLength(0);
  });
}

for (const width of [320, 1440]) {
  test(`outer layout denies direct Access navigation without manage_roles at ${width}px`, async ({ page }, testInfo) => {
    access.permissions = defaultPermissions.filter((permission) => permission !== "manage_roles");
    await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
    await page.goto(`${appOrigin}/admin/access`);
    await expect(page).toHaveURL(`${appOrigin}/admin/access`);
    await expect(page.getByRole("heading", { name: "Page unavailable", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Access Control", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: targetName, exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /revoke access|restore access/i })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`access-layout-denied-${width}.png`), animations: "disabled" });
    expect(access.reads).toBe(0);
    expect(access.mutations).toEqual([]);
  });
}

test("does not fetch the directory without view_all_users", async ({ page }) => {
  access.permissions = defaultPermissions.filter((permission) => permission !== "view_all_users");
  await page.goto(`${appOrigin}/admin/access`);
  await expect(page.getByRole("heading", { name: "Access Control" })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "You do not have permission to view the admin directory." })).toBeVisible();
  await expect(page.getByRole("button", { name: targetName, exact: true })).toHaveCount(0);
  expect(access.reads).toBe(0);
});

test("preserves the reason and displays safe inline feedback when the backend rejects sensitive reason content", async ({ page }) => {
  access.mode = "invalid";
  await openAdmin(page);
  const dialog = await openConfirmation(page, "Revoke access");
  const invalid = "Review this link https://example.test/fixture";
  await dialog.getByRole("textbox", { name: "Reason" }).fill(invalid);
  await dialog.getByRole("button", { name: "Revoke access", exact: true }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Reason" })).toHaveValue(invalid);
  await expect(dialog).not.toContainText("internal-fixture-detail");
  expect(access.mutations).toHaveLength(1);
  expect(access.active).toBe(true);
});

for (const mode of ["forbidden", "conflict", "wrong-id", "wrong-status"] as const) {
  test(`holds further status changes after ${mode} until an authoritative refresh`, async ({ page }) => {
    access.mode = mode;
    await openAdmin(page);
    const dialog = await openConfirmation(page, "Revoke access");
    const field = dialog.getByRole("textbox", { name: "Reason" });
    const submit = dialog.getByRole("button", { name: "Revoke access", exact: true });
    await field.fill(reason);
    await submit.click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(field).toHaveValue(reason);
    await expect(submit).toBeDisabled();
    expect(access.mutations).toEqual([confirmPayload(false)]);
    expect(access.active).toBe(true);

    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("button", { name: "Restore access", exact: true })).toHaveCount(0);
    const sheet = page.getByRole("dialog", { name: "Administrator Context" });
    if (await sheet.isVisible()) await sheet.getByRole("button", { name: "Close panel" }).click();
    access.active = false;
    const response = page.waitForResponse((res) => res.url().includes("/api/backend/admin/users") &&
      res.request().method() === "GET");
    await page.getByRole("button", { name: "Refresh admins", exact: true }).click();
    expect((await response).ok()).toBe(true);
    await page.getByRole("button", { name: targetName, exact: true }).click();
    await expect(page.getByRole("button", { name: "Restore access", exact: true })).toBeVisible();
    expect(access.mutations).toHaveLength(1);
  });
}

test("does not replay a decision after session expiry", async ({ page }) => {
  access.mode = "unauthenticated";
  const authRefreshes: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/auth/refresh-token")) authRefreshes.push(request.url());
  });
  await openAdmin(page);
  const dialog = await openConfirmation(page, "Revoke access");
  await dialog.getByRole("textbox", { name: "Reason" }).fill(reason);
  await dialog.getByRole("button", { name: "Revoke access", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Your session is no longer authorized." })).toBeVisible();
  expect(access.mutations).toEqual([confirmPayload(false)]);
  expect(authRefreshes).toHaveLength(0);
});

const refreshFailures = [
  [401, "Your session is no longer authorized."],
  [403, "The server denied access to the admin directory."],
  [500, "The admin directory could not be refreshed. Try again."],
] as const;

for (const [status, feedback] of refreshFailures) {
  test(`drops the stale directory when a recovery refresh returns ${status}`, async ({ page }) => {
    access.mode = "conflict";
    await openAdmin(page);
    const dialog = await openConfirmation(page, "Revoke access");
    await dialog.getByRole("textbox", { name: "Reason" }).fill(reason);
    await dialog.getByRole("button", { name: "Revoke access", exact: true }).click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    const sheet = page.getByRole("dialog", { name: "Administrator Context" });
    if (await sheet.isVisible()) await sheet.getByRole("button", { name: "Close panel" }).click();
    access.listStatus = status;
    const response = page.waitForResponse((res) => res.url().includes("/api/backend/admin/users") &&
      res.request().method() === "GET");
    await page.getByRole("button", { name: "Refresh admins", exact: true }).click();
    expect((await response).status()).toBe(status);
    await expect(page.getByRole("alert").filter({ hasText: feedback })).toBeVisible();
    await expect(page.getByRole("button", { name: targetName, exact: true })).toHaveCount(0);
    expect(access.mutations).toEqual([confirmPayload(false)]);
  });
}

test("locks pending dismissal and repeat submissions, then restores keyboard focus", async ({ page }) => {
  const sheet = await openAdmin(page);
  const trigger = sheet.getByRole("button", { name: "Revoke access", exact: true });
  const canceled = await openConfirmation(page, "Revoke access");
  await page.keyboard.press("Escape");
  await expect(canceled).toBeHidden();
  await expect(trigger).toBeFocused();

  const dialog = await openConfirmation(page, "Revoke access");
  const field = dialog.getByRole("textbox", { name: "Reason" });
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  const submit = dialog.getByRole("button", { name: "Revoke access", exact: true });
  await field.fill(reason);
  await submit.focus();
  await page.keyboard.press("Tab");
  await expect(field).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(submit).toBeFocused();

  const hold = Promise.withResolvers<void>();
  access.mutationHold = hold.promise;
  try {
    await page.keyboard.press("Enter");
    await expect.poll(() => access.mutations.length).toBe(1);
    await expect(cancel).toBeDisabled();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await page.mouse.click(5, 5);
    await expect(dialog).toBeVisible();
    expect(access.mutations).toEqual([confirmPayload(false)]);
  } finally {
    hold.resolve();
  }
  await expect(dialog).toBeHidden();
  await expect(sheet.getByRole("button", { name: "Restore access", exact: true })).toBeFocused();
});

async function verifyAccessHeader(page: Page, width: number, profileScreenshot: string) {
  const header = page.locator("header").filter({ has: page.getByTestId("admin-profile-trigger") });
  const menu = header.getByRole("button", { name: "Open admin menu" });
  const profile = header.getByRole("button", { name: "Open admin profile for Fixture Reviewer" });
  const command = header.getByRole("button", { name: "Navigate admin" });
  const notifications = header.getByRole("button", { name: "Notifications are not available yet" });
  const title = await header.getByText("Admins, Teams, and Roles", { exact: true }).boundingBox();
  expect(title?.width, "route title retains space").toBeGreaterThan(0);
  let rightEdge = 0;
  for (const control of [...(width < 1024 ? [menu] : []), command, notifications, profile]) {
    await expect(control).toBeInViewport({ ratio: 1 });
    const box = await control.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(rightEdge - 1);
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.x + box!.width, "header action right edge").toBeLessThanOrEqual(width);
    if (control === command) expect(box!.x).toBeGreaterThanOrEqual(title!.x + title!.width - 1);
    rightEdge = box!.x + box!.width;
  }
  await expect(notifications).toBeDisabled();
  await expect(notifications).toHaveAttribute("aria-disabled", "true");
  if (width >= 1024) await expect(menu).toBeHidden();
  if (width === 320) {
    await profile.click();
    const profileDialog = page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Sign out" }) });
    await expect(profileDialog).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: profileScreenshot, animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(profile).toHaveAttribute("aria-expanded", "false");
    await command.click();
    await expect(page.getByRole("dialog", { name: "Navigate admin" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Navigate admin" })).toBeHidden();
    expect(access.mutations).toHaveLength(0);
  }
}

for (const width of [320, 375, 390, 430, 768, 1024, 1280, 1440]) {
  test(`contains the access sheet and confirmation at ${width}px`, async ({ page }, testInfo) => {
    const height = width === 320 ? 568 : 844;
    await page.setViewportSize({ width, height });
    const sheet = await openAdmin(
      page,
      targetName,
      testInfo.outputPath(`access-list-${width}.png`),
      [320, 390, 768, 1024, 1440].includes(width)
        ? () => test.step("VIS-03 header containment", () => verifyAccessHeader(page, width, testInfo.outputPath("access-header-profile.png")))
        : undefined,
    );
    const email = sheet.getByText(`Email: ${longEmail}`, { exact: true });
    await expect(email).toBeVisible();
    await settlePanelMotion(sheet);
    const sheetBox = await sheet.boundingBox();
    expect(sheetBox).not.toBeNull();
    expect(sheetBox!.x).toBeGreaterThanOrEqual(-1);
    expect(sheetBox!.x + sheetBox!.width).toBeLessThanOrEqual(width + 1);
    if (width < 640) expect(sheetBox!.width).toBeGreaterThanOrEqual(width - 1);
    else expect(sheetBox!.width).toBeLessThanOrEqual(576 + 1);
    const close = sheet.getByRole("button", { name: "Close panel" });
    await expect(close).toBeInViewport();
    await expect(close).toHaveCSS("color", "rgb(255, 255, 255)");
    const emailBox = await email.boundingBox();
    expect(emailBox).not.toBeNull();
    expect(emailBox!.x + emailBox!.width).toBeLessThanOrEqual(sheetBox!.x + sheetBox!.width);
    expect(await email.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`access-sheet-${width}.png`), animations: "disabled" });
    const dialog = await openConfirmation(page, "Revoke access");
    await dialog.getByRole("textbox", { name: "Reason" }).fill(reason);
    const submit = dialog.getByRole("button", { name: "Revoke access", exact: true });
    await expect(submit).toBeInViewport();
    await settlePanelMotion(dialog);
    if (width < 640) {
      const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
      await expect(cancel).toBeInViewport();
      for (const control of [cancel, submit]) {
        const box = await control.boundingBox();
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      }
    }
    const bounds = await dialog.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1);
    expect(bounds!.y).toBeGreaterThanOrEqual(-1);
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(height + 1);
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`access-confirmation-${width}.png`), animations: "disabled" });
    expect(access.mutations).toHaveLength(0);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    const contactSubmit = await reviewContact(page);
    await contactSubmit.scrollIntoViewIfNeeded();
    const panel = contactPanel(page);
    await expect(panel).toContainText(`Set the seller contact rule for ${targetName} to Deny?`);
    await expect(panel).toContainText(`Reason: ${reason}`);
    for (const control of [panel.getByRole("button", { name: "Back", exact: true }), contactSubmit]) {
      await expect(control).toBeInViewport({ ratio: 1 });
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
      expect(box!.y + box!.height).toBeLessThanOrEqual(height + 1);
      expect(await control.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        return hit !== null && el.contains(hit);
      })).toBe(true);
    }
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`contact-confirmation-${width}.png`), animations: "disabled" });
    expect(access.contact.writes).toEqual([]);
  });
}
