import { createServer, type Server } from "node:http";
import { expect, test } from "@playwright/test";
import { containAuditNetwork } from "./helpers/ui-audit-checks";

const host = "127.0.0.1";
const origin = `http://${host}:3398`;
const apiPort = 5398;
const queuePath = "/admin/seller-contact-requests";
const apiPath = "/api/v1/admin/seller-business-contact-requests";
const id = "c1db13a9-53f9-42e2-ac72-80473a78ae40";
const version = "2026-11-28T15:00:00.000Z";
const reviewedAt = "2026-11-28T15:02:00.000Z";
const baseEmail = "previous-contact@example.test";
const newEmail = "proposed-contact@example.test";
const csrf = "a".repeat(64);
const diagnostic = "fixture read internal diagnostic";
const summary = { id, status: "PENDING", createdAt: version, version, reviewedAt: null };
const details = {
  baseContacts: { businessEmail: baseEmail, businessPhone: null },
  proposedContacts: { businessEmail: newEmail, businessPhone: null },
};

type Scenario = "approve" | "stale" | "deny" | "outage" | "revoked" | "conflict" | "held";
let scenario: Scenario;
let fixture: Server | undefined;
let decisionStatus: "APPROVED" | "REJECTED" | null;
let decisionCalls: Array<{ body: unknown; cookie: boolean; csrf: boolean }>;
let fixtureErrors: string[];
let authorizedDetailReads: number;
let denseQueue: boolean;
let heldDecision: Promise<void> | undefined;

test.use({
  channel: "chrome", serviceWorkers: "block", storageState: { cookies: [], origins: [] },
  launchOptions: { args: [
    "--disable-background-networking", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ] },
});
test.describe.configure({ timeout: 35_000 });
test.skip(process.env.ADMIN_CONTACT_REVIEW_FIXTURE_ORIGIN !== origin, "Requires private Next fixture at 127.0.0.1:3398.");

test.beforeAll(async () => {
  fixture = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${host}:${apiPort}`);
    const json = (status: number, body: unknown) => res.writeHead(status, {
      "Content-Type": "application/json", "Cache-Control": "private, no-store",
    }).end(JSON.stringify(body));
    const ok = (data: unknown) => json(200, { status: "success", data });
    const fail = (status: number) => json(status, { status: "fail", message: diagnostic });
    try {
      const authorized = req.headers.authorization === "Bearer fixture-admin-session";
      if (url.pathname === "/api/v1/auth/csrf-token" && req.method === "GET") {
        res.setHeader("Set-Cookie", `_csrf=${csrf}; Path=/; HttpOnly`);
        return ok({ csrfToken: csrf });
      }
      if (!authorized) return fail(401);
      if (url.pathname === "/api/v1/user/me" && req.method === "GET") {
        return ok({ user: { id: "fixture-admin", name: "Fixture Admin", email: "fixture-admin@example.test",
          role: scenario === "approve" ? "SUPER_ADMIN" : "TECH_ADMIN", permissions: ["access_admin_panel"] } });
      }
      if (url.pathname === `${apiPath}/capability` && req.method === "GET") {
        if (scenario === "deny" || scenario === "revoked") return fail(403);
        if (scenario === "outage") return fail(503);
        return ok({ canReview: true });
      }
      if (url.pathname === apiPath && req.method === "GET") {
        if (scenario === "deny" || scenario === "revoked") return fail(403);
        if (scenario === "outage") return fail(503);
        const page = Number(url.searchParams.get("page"));
        const row = url.searchParams.get("status") === "APPROVED"
          ? { ...summary, status: "APPROVED", version: reviewedAt, reviewedAt }
          : summary;
        const requests = denseQueue ? Array.from({ length: 20 }, (_, index) => index === 19 ? row : {
          ...row, id: `a${String(index).padStart(7, "0")}-53f9-42e2-ac72-80473a78ae40`,
        }) : [row];
        return ok({ requests, pagination: { page, limit: 20, hasNextPage: denseQueue && page === 1 } });
      }
      if (url.pathname === `${apiPath}/${id}` && req.method === "GET") {
        if (scenario === "deny" || scenario === "revoked") return fail(403);
        if (scenario === "outage") return fail(503);
        authorizedDetailReads++;
        const record = decisionStatus ? { ...summary, status: decisionStatus, version: reviewedAt, reviewedAt } : summary;
        const isStale = record.status === "PENDING" && (scenario === "stale" || (scenario === "conflict" && decisionCalls.length > 0));
        return ok({ request: { ...record, ...details, isStale,
          canApprove: record.status === "PENDING" && !isStale, applicationVersion: version, vendorApplicationId: "fixture-application",
        } });
      }
      if (url.pathname === `${apiPath}/${id}/decision` && req.method === "POST") {
        let input = "";
        for await (const part of req) {
          input += String(part);
          if (input.length > 1000) return fail(413);
        }
        const body = JSON.parse(input) as { decision: "APPROVED" | "REJECTED" };
        const cookie = Boolean(req.headers.cookie?.includes(`_csrf=${csrf}`));
        const token = req.headers["x-csrf-token"] === csrf;
        decisionCalls.push({ body, cookie, csrf: token });
        if (scenario === "held") await heldDecision;
        if (!token || !cookie || scenario === "revoked") return fail(403);
        if (scenario === "conflict") return fail(409);
        decisionStatus = body.decision;
        return ok({ request: { ...summary, ...details, status: decisionStatus, version: reviewedAt, reviewedAt } });
      }
      // The existing shell may probe data counts; never forward those requests.
      return fail(404);
    } catch {
      fixtureErrors.push("fixture handler failed");
      return fail(500);
    }
  });
  await new Promise<void>((resolve, reject) => {
    fixture!.once("error", reject);
    fixture!.listen({ host, port: apiPort, exclusive: true }, resolve);
  });
});

test.beforeEach(async ({ context }) => {
  scenario = "approve";
  authorizedDetailReads = 0;
  decisionStatus = null;
  decisionCalls = [];
  fixtureErrors = [];
  denseQueue = false;
  heldDecision = undefined;
  await containAuditNetwork(context, [origin]);
  await context.addCookies([
    { name: "zogular_admin_session", value: "fixture-admin-session", domain: host, path: "/", httpOnly: true },
    { name: "_csrf", value: csrf, domain: host, path: "/" },
  ]);
});

test.afterEach(() => expect(fixtureErrors).toEqual([]));
test.afterAll(async () => {
  const owned = fixture;
  if (!owned?.listening) return;
  const closed = new Promise<void>((resolve, reject) => owned.close((error) => error ? reject(error) : resolve()));
  owned.closeAllConnections();
  await closed;
});

for (const width of [320, 1440]) {
  test(`authorized review confirms one decision at ${width}px`, async ({ page }, info) => {
    const stale = width === 320;
    scenario = stale ? "stale" : "approve";
    await page.setViewportSize({ width, height: stale ? 568 : 900 });
    await page.goto(origin + queuePath);
    await expect(page.getByRole("heading", { name: "Business Contact Requests" })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(newEmail);
    expect(authorizedDetailReads).toBe(0);
    if (!stale) await expect(page.getByRole("link", { name: "Business Contact Requests" })).toBeVisible();
    await page.getByRole("link", { name: /^Review request/ }).click();
    await expect(page.getByText(`Proposed: ${newEmail}`, { exact: true })).toBeVisible();
    await expect(page.locator("html")).toHaveJSProperty("scrollWidth", width);
    const trigger = page.getByRole("button", { name: stale ? "Reject outdated request" : "Approve change" });
    if (stale) await expect(page.getByRole("button", { name: "Approve change" })).toHaveCount(0);
    await trigger.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: "Back", exact: true })).toBeFocused();
    await page.screenshot({ path: info.outputPath("review-confirm.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(decisionCalls).toHaveLength(0);
    await trigger.click();
    await dialog.getByRole("button", { name: stale ? "Confirm rejection" : "Confirm approval" }).click();
    await expect(page.getByRole("status").filter({ hasText: stale ? "Contact change rejected." : "Contact change approved." })).toBeVisible();
    expect(decisionCalls).toEqual([{
      body: { decision: stale ? "REJECTED" : "APPROVED", reasonCode: stale ? "STALE_REQUEST" : "BUSINESS_CONTACT_CONFIRMED",
        expectedApplicationVersion: version, expectedRequestVersion: version },
      cookie: true, csrf: true,
    }]);
  });
}

test("keeps filtered page and queue scroll for both return paths", async ({ page }) => {
  denseQueue = true;
  decisionStatus = "APPROVED";
  const queue = `${origin}${queuePath}?status=APPROVED&page=2`;
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(queue);
  await expect(page.getByRole("link", { name: "Approved", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("Page 2", { exact: true })).toBeVisible();
  const row = page.getByRole("link", { name: "View request c1db13a9", exact: true });
  const scrollPosition = () => page.getByTestId("admin-main-scroll").evaluate((element) => element.scrollTop);
  for (const back of ["browser", "explicit"]) {
    await row.scrollIntoViewIfNeeded();
    const saved = await scrollPosition();
    expect(saved).toBeGreaterThan(200);
    await row.click();
    await expect(page.getByRole("heading", { name: "Business Contact Request", exact: true })).toBeVisible();
    if (back === "browser") await page.goBack();
    else await page.getByRole("link", { name: "Back to requests", exact: true }).click();
    await expect(page).toHaveURL(queue);
    await expect(page.getByText("Page 2", { exact: true })).toBeVisible();
    await expect.poll(async () => Math.abs(await scrollPosition() - saved)).toBeLessThanOrEqual(8);
  }
});

test("revocation blocks a direct detail after using browser Back", async ({ page }) => {
  const response = await page.goto(`${origin}${queuePath}/${id}`);
  expect(await response!.text()).not.toContain(newEmail);
  await expect(page.getByText(`Proposed: ${newEmail}`, { exact: true })).toBeVisible();
  const readsBeforeRevocation = authorizedDetailReads;
  await page.getByRole("link", { name: "Back to requests", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Business Contact Requests", exact: true })).toBeVisible();
  scenario = "revoked";
  await page.goBack();
  await expect(page.getByRole("alert").filter({ hasText: "Your access" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(newEmail);
  await expect(page.getByRole("button", { name: "Approve change" })).toHaveCount(0);
  expect(decisionCalls).toHaveLength(0);
  expect(authorizedDetailReads).toBe(readsBeforeRevocation);
});

test("hiding contact data cannot release an in-flight decision lock", async ({ page }) => {
  scenario = "held";
  let release!: () => void;
  heldDecision = new Promise<void>((resume) => { release = resume; });
  try {
    await page.goto(`${origin}${queuePath}/${id}`);
    await page.getByRole("button", { name: "Approve change" }).click();
    await page.getByRole("button", { name: "Confirm approval" }).click();
    await expect.poll(() => decisionCalls.length).toBe(1);
    // Exercise the page lifecycle while the real, loopback POST is held in the fixture.
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    await expect(page.locator("body")).not.toContainText(newEmail);
    await expect(page.getByRole("button", { name: "Approve change" })).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await expect(page.getByText(`Proposed: ${newEmail}`, { exact: true })).toBeVisible();
    await expect(page.getByText("Saving the decision...", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve change" })).toHaveCount(0);
    expect(decisionCalls).toHaveLength(1);
  } finally {
    release();
  }
  await expect(page.getByRole("status").filter({ hasText: "Contact change approved." })).toBeVisible();
  expect(decisionCalls).toHaveLength(1);
});

for (const failure of ["deny", "outage", "revoked", "conflict"] as const) {
  test(`review holds on ${failure}`, async ({ page }) => {
    const writeFailure = failure === "revoked" || failure === "conflict";
    scenario = writeFailure ? "approve" : failure;
    await page.goto(`${origin}${queuePath}/${id}`);
    if (writeFailure) {
      await expect(page.getByText(`Proposed: ${newEmail}`, { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Approve change" }).click();
      scenario = failure;
      await page.getByRole("button", { name: "Confirm approval" }).click();
      await expect.poll(() => decisionCalls.length).toBe(1);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Approve change" })).toHaveCount(0);
      if (failure === "revoked") {
        await expect(page.locator("body")).not.toContainText(newEmail);
        await expect(page.getByRole("alert").filter({ hasText: "Your access" })).toBeVisible();
      } else {
        await page.getByRole("button", { name: "Check current request" }).click();
        await expect(page.getByRole("button", { name: "Reject outdated request" })).toBeVisible();
        expect(decisionCalls).toHaveLength(1);
      }
    } else {
      await expect(page.locator("body")).not.toContainText(newEmail);
      await expect(page.getByRole("link", { name: "Business Contact Requests" })).toHaveCount(0);
      if (failure === "outage") await expect(page.getByRole("alert").filter({ hasText: "could not verify access" })).toBeVisible();
      expect(authorizedDetailReads).toBe(0);
      expect(decisionCalls).toHaveLength(0);
    }
    await expect(page.locator("body")).not.toContainText(diagnostic);
  });
}
