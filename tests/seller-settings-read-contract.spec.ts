import { expect, test } from "@playwright/test";
import { settingsApi, type StoreSettings } from "../src/services/settings";
import { containAuditNetwork } from "./helpers/ui-audit-checks";

// Wire values from getMyVendorSettings; only the seller identity and contact data are synthetic.
const settings = {
  profile: { name: "Fixture Store", slug: "", logo: "", banner: "", description: "", category: "Electronics" },
  business: { ownerName: "Fixture Seller", phone: "", supportEmail: "support@example.invalid", address: "", city: "", country: "Zambia", taxNumber: "" },
  fulfillment: { deliveryEnabled: false, pickupEnabled: false, defaultDeliveryFee: 0, freeDeliveryThreshold: null, processingTimeDays: 1 },
  operations: { vacationMode: false, storefrontVisible: false, autoAcceptOrders: false, inventoryTracking: false, lowStockAlerts: false, autoReplyMessage: "", returnPolicy: "" },
  seo: { metaTitle: "", metaDescription: "", keywords: "" },
} satisfies StoreSettings;
const envelope = (value: unknown) => ({ status: "success", data: { settings: value } });
const endpoint = "/vendor/settings/me";
const contactEndpoint = `/api/backend${endpoint}/business-contact-requests`;
const fixtureUser = { id: "fixture-seller", firstName: "Fixture", lastName: "Seller", email: "seller@example.invalid", role: "VENDOR", emailVerified: true, isActive: true };
const fixtureApplication = {
  id: "fixture-application", userId: fixtureUser.id, sellerType: "INDIVIDUAL", status: "APPROVED",
  ownerFullName: settings.business.ownerName, storeName: settings.profile.name, legalBusinessName: settings.profile.name,
  productCategories: ["Electronics"], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};

// Exercise the public service and real apiClient. Only fetch is replaced; no URL is contacted.
async function read(payload: unknown) {
  const original = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    requests.push(`${req.method} ${url.pathname.replace(/^\/api\/v1(?=\/)/, "")}${url.search}`);
    return Response.json(payload);
  };
  try {
    return await settingsApi.fetchSettings();
  } finally {
    globalThis.fetch = original;
    expect.soft(requests).toEqual([`GET ${endpoint}`]);
  }
}

test("reads the controller envelope and tolerates additive fields without losing valid values", async () => {
  const payload = envelope({ ...settings, futureSection: {}, business: { ...settings.business, extra: true } });
  const actual = await read({ ...payload, requestReference: "fixture" });
  expect(actual).toEqual({ ...settings, profile: { ...settings.profile, logo: null, banner: null } });
  const varied = { ...settings, fulfillment: { ...settings.fulfillment, pickupEnabled: true, freeDeliveryThreshold: 0, defaultDeliveryFee: 25.5, processingTimeDays: 0 } };
  expect((await read(envelope(varied))).fulfillment).toEqual(varied.fulfillment);
});

test("rejects negative money and invalid processing-day counts without coercion", async () => {
  for (const invalid of [{ defaultDeliveryFee: -1 }, { freeDeliveryThreshold: -1 }, { processingTimeDays: -1 }, { processingTimeDays: 1.5 }]) {
    await expect(read(envelope({ ...settings, fulfillment: { ...settings.fulfillment, ...invalid } }))).rejects.toThrow();
  }
});

for (const [name, payload] of Object.entries({
  bare: settings, unwrapped: { status: "success", data: settings }, noStatus: { data: { settings } },
  failed: { ...envelope(settings), status: "fail" }, nullData: { status: "success", data: null }, arraySettings: envelope([]),
})) {
  test(`rejects invalid response envelope: ${name}`, async () => {
    await expect(read(payload)).rejects.toThrow();
  });
}

for (const [section, fields] of Object.entries(settings)) {
  test(`requires the ${section} object and every typed field`, async () => {
    const remaining = Object.fromEntries(Object.entries(settings).filter(([key]) => key !== section));
    await expect(read(envelope(remaining))).rejects.toThrow();
    await expect(read(envelope({ ...settings, [section]: [] }))).rejects.toThrow();
    for (const field of Object.keys(fields)) {
      await test.step(`${section}.${field}`, async () => {
        const others = Object.fromEntries(Object.entries(fields).filter(([key]) => key !== field));
        await expect(read(envelope({ ...settings, [section]: others }))).rejects.toThrow();
        await expect(read(envelope({ ...settings, [section]: { ...fields, [field]: {} } }))).rejects.toThrow();
      });
    }
  });
}

const origin = "http://127.0.0.1:3398";
test.use({ channel: "chrome", serviceWorkers: "block", viewport: { width: 1440, height: 900 },
    storageState: { cookies: [], origins: [] }, launchOptions: { args: [
      "--disable-background-networking", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ] } });
test.describe("seller settings in Chrome", () => {
  test.skip(process.env.TEST_BASE_URL !== origin, "Requires the isolated frontend on port 3398.");
  for (const width of [320, 1440])
  test(`verified seller can retry an invalid success without any mutation at ${width}px`, async ({ context, page }, info) => {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
    const denied: string[] = [];
    const diagnostic = "FIXTURE_INTERNAL_SETTINGS_DIAGNOSTIC";
    let reads = 0;
    let recover = false;
    await containAuditNetwork(context, [origin]);
    await context.route("**/*", route => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === "GET") {
        if (!/^\/api(?:\/|$)/.test(url.pathname)) return route.fallback();
        if (url.origin === origin && url.pathname === contactEndpoint) {
          return route.fulfill({ status: 404, json: { status: "fail" } });
        }
        if (url.origin === origin && !url.search) {
          if (url.pathname === "/api/backend/user/me") return route.fulfill({ json: { status: "success", data: { user: fixtureUser } } });
          if (url.pathname === "/api/backend/vendor/applications/me") return route.fulfill({ json: { status: "success", data: { application: fixtureApplication } } });
          if (url.pathname === `/api/backend${endpoint}`) {
            reads++;
            const recovered = { ...settings, fulfillment: { ...settings.fulfillment, processingTimeDays: 4, defaultDeliveryFee: 25.5 } };
            return route.fulfill({ json: envelope(recover ? recovered : { ...settings, business: diagnostic }) });
          }
        }
      }
      denied.push(`${request.method()} ${url.pathname}`);
      return route.abort("blockedbyclient");
    });
    await page.goto(`${origin}/seller/settings`);
    if (width === 320) await expect(page.getByRole("banner").getByRole("heading", { name: settings.profile.name })).toBeVisible();
    else await expect(page.getByRole("link", { name: "Open seller settings" })).toContainText("Approved seller");
    await expect(page.getByRole("heading", { name: "Settings could not load" })).toBeVisible();
    await expect(page.getByText(/Zogular could not load your seller settings right now/)).toBeVisible();
    await expect(page.locator("body")).not.toContainText(diagnostic);
    await expect(page.getByRole("heading", { name: "Store Profile & Settings" })).toHaveCount(0);
    await expect(page.locator("html")).toHaveJSProperty("scrollWidth", width);
    await page.screenshot({ path: info.outputPath("settings-error.png") });
    expect(reads).toBe(1);
    recover = true;
    await page.getByRole("button", { name: "Try Again" }).click();
    await expect(page.getByRole("heading", { name: "Store Profile & Settings" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Settings could not load" })).toHaveCount(0);
    await page.getByRole("button", { name: "Business Info" }).click();
    const contact = page.getByRole("region", { name: "Business contact changes" });
    const email = contact.getByText(settings.business.supportEmail, { exact: true });
    await expect(contact.getByText("Support email reference")).toBeVisible();
    await expect(contact.getByRole("textbox")).toHaveCount(0);
    await email.scrollIntoViewIfNeeded();
    await expect(email).toBeInViewport();
    await expect(page.locator("html")).toHaveJSProperty("scrollWidth", width);
    await page.screenshot({ path: info.outputPath("settings-recovered.png") });
    await page.getByRole("button", { name: "Fulfillment", exact: true }).click();
    await expect(page.getByLabel("Planned Delivery Fee (K)", { exact: true })).toHaveValue("25.5");
    await expect(page.getByLabel("Planned Processing Time")).toHaveValue("4");
    await expect(page.getByLabel("Planned Processing Time").locator("option:checked")).toHaveText("4 Business Days");
    expect(reads).toBe(2);
    expect(denied).toEqual([]);
  });

  for (const width of [320, 1440]) {
    test(`seller reviews and submits one contact request at ${width}px`, async ({ context, page }, info) => {
      const version = "2026-11-28T15:00:00.000Z";
      const changedVersion = "2026-11-28T15:01:00.000Z";
      const approvedEmail = "approved@example.invalid";
      const proposedEmail = "proposed@example.invalid";
      const originalApproval = { businessEmail: approvedEmail, businessPhone: null };
      const proposal = { businessEmail: proposedEmail, businessPhone: null };
      const row = {
        id: "127a28a9-2a52-4bcd-a25a-d29dfdb85cf0", status: "PENDING",
        createdAt: version, version, reviewedAt: null, baseContacts: originalApproval, proposedContacts: proposal,
      };
      let phase: "new" | "pending" | "approved" = "new";
      const blocked: string[] = [];
      let posts = 0;
      let reads = 0;
      const unknown = width === 320;
      let releaseWrite!: () => void;
      const heldWrite = new Promise<void>((resolve) => { releaseWrite = resolve; });
      await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
      await containAuditNetwork(context, [origin]);
      await context.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (!/^\/api(?:\/|$)/.test(url.pathname)) return route.fallback();
        if (url.origin === origin && req.method() === "GET") {
          if (url.pathname === "/api/backend/user/me") return route.fulfill({ json: { status: "success", data: { user: fixtureUser } } });
          if (url.pathname === "/api/backend/vendor/applications/me") return route.fulfill({ json: { status: "success", data: { application: fixtureApplication } } });
          if (url.pathname === `/api/backend${endpoint}`) return route.fulfill({ json: envelope(settings) });
          if (url.pathname === "/api/backend/auth/csrf-token") return route.fulfill({ json: { csrfToken: "fixture-token" } });
          if (url.pathname === contactEndpoint) {
            reads++;
            expect([...url.searchParams]).toEqual([["page", "1"], ["limit", "20"]]);
            const reviewed = { ...row, status: "APPROVED", version: changedVersion, reviewedAt: changedVersion };
            return route.fulfill({ json: { status: "success", data: {
              applicationVersion: phase === "approved" ? changedVersion : version,
              approvedContacts: phase === "approved" ? proposal : originalApproval,
              requests: phase === "new" ? [] : [phase === "approved" ? reviewed : row],
              pagination: { page: 1, limit: 20, hasNextPage: false },
            } } });
          }
        }
        if (url.origin === origin && req.method() === "POST" && url.pathname === contactEndpoint) {
          posts++;
          expect(req.headers()["x-csrf-token"]).toBe("fixture-token");
          expect(req.postDataJSON()).toEqual({ expectedApplicationVersion: version, businessEmail: proposedEmail });
          if (unknown) await heldWrite;
          else phase = "pending";
          return unknown
            ? route.fulfill({ status: 502, json: { status: "fail", message: "internal test diagnostic" } })
            : route.fulfill({ status: 201, json: { status: "success", data: {
              applicationVersion: version, approvedContacts: originalApproval, request: row,
            } } });
        }
        blocked.push(`${req.method()} ${url.pathname}`);
        return route.abort("blockedbyclient");
      });
      await page.goto(`${origin}/seller/settings`);
      await page.getByRole("button", { name: "Business Info" }).click();
      const contact = page.getByRole("region", { name: "Business contact changes" });
      await expect(contact.getByText(approvedEmail, { exact: true })).toBeVisible();
      await expect(contact.getByRole("button", { name: "Review changes" })).toBeDisabled();
      await contact.getByLabel("New business email").fill(proposedEmail);
      await contact.getByRole("button", { name: "Review changes" }).click();
      await expect(contact.getByText(`New email: ${proposedEmail}`, { exact: true })).toBeVisible();
      expect(posts).toBe(0);
      await contact.getByRole("button", { name: "Submit for review" }).click();
      if (unknown) {
        try {
          await expect.poll(() => posts).toBe(1);
          await page.getByRole("button", { name: "Store Profile", exact: true }).click();
          await page.getByRole("button", { name: "Business Info" }).click();
          await expect(contact.getByRole("button", { name: "Submitting..." })).toBeDisabled();
          expect(posts).toBe(1);
          expect(reads).toBe(1);
        } finally {
          releaseWrite();
        }
        await expect(contact.getByRole("alert")).toContainText("could not confirm");
        await expect(contact.getByRole("button", { name: "Submit for review" })).toHaveCount(0);
        await expect(page.locator("body")).not.toContainText("internal test diagnostic");
        expect(posts).toBe(1);
        await contact.getByRole("button", { name: "Check requests" }).click();
        await expect(contact.getByRole("alert")).toContainText("has not appeared yet");
        await expect(contact.getByRole("button", { name: "Review changes" })).toHaveCount(0);
        phase = "pending";
        await contact.getByRole("button", { name: "Check requests" }).click();
      }
      await expect(contact.getByRole("status")).toContainText("Awaiting review");
      await expect(contact.getByText(approvedEmail, { exact: true })).toBeVisible();
      await expect(contact.getByText(`Requested email: ${proposedEmail}`)).toBeVisible();
      await expect(page.getByText(settings.business.supportEmail, { exact: true })).toHaveCount(0);
      await expect(page.locator("html")).toHaveJSProperty("scrollWidth", width);
      await page.screenshot({ path: info.outputPath("contact-pending.png"), animations: "disabled" });
      phase = "approved";
      await contact.getByRole("button", { name: "Check status" }).click();
      await expect(contact.getByText(proposedEmail, { exact: true })).toBeVisible();
      await expect(contact.getByText("Approved", { exact: true })).toBeVisible();
      expect(posts).toBe(1);
      expect(reads).toBe(unknown ? 4 : 2);
      expect(blocked).toEqual([]);
    });
  }
});
