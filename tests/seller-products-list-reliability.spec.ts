import { expect, test, type BrowserContext } from "@playwright/test";

// Run only against the private production-mode seller fixture app.
const origin = process.env.SELLER_PRODUCTS_FIXTURE_ORIGIN;
const catalog = "/api/backend/vendor/products";
const canary = "SYNTHETIC_INTERNAL_MESSAGE_DO_NOT_DISPLAY";
const time = "2026-10-01T09:00:00.000Z";
const user = { id: "fixture-seller", firstName: "Fixture", lastName: "Seller",
  email: "seller@example.test", role: "VENDOR", emailVerified: true, isActive: true };
const application = { id: "fixture-application", userId: user.id, sellerType: "INDIVIDUAL", status: "APPROVED",
  ownerFullName: "Fixture Seller", storeName: "Fixture Shop", legalBusinessName: "Fixture Shop",
  productCategories: ["Electronics"], createdAt: time, updatedAt: time };
const category = { id: "8a9992ee-bdfe-4cc6-92b8-3dcc9fa0acc0", name: "Desk Lamps", slug: "desk-lamps", parentId: null };
const products = Array.from({ length: 36 }, (_, index) => ({
  id: `ab021bcc-3947-4ab4-a16b-${String(index + 1).padStart(12, "0")}`,
  title: `Desk lamp ${index + 1}`, slug: `desk-lamp-${index + 1}`, description: "An adjustable desk lamp.",
  price: 120, stock: 5, images: [], listingVersion: 1, condition: "NEW", category: "OTHER",
  categoryRef: category, categorySlug: category.slug, subcategorySlug: category.slug,
  createdAt: time, updatedAt: time, status: index === 0 ? "PUBLISHED" : "DRAFT",
  isApproved: index === 0, isSold: false,
}));

test.use({ channel: "chrome", serviceWorkers: "block", launchOptions: { args: [
  "--disable-background-networking", "--disable-quic", "--no-proxy-server",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
] } });
test.skip(!origin, "Requires the isolated Seller Products production-mode fixture.");

async function prepare(context: BrowserContext, failInitialList = false) {
  if (!origin || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error("An isolated loopback origin is required.");
  const state = { failList: failInitialList, failDetail: "", writeStatus: 500,
    writeMessage: canary, writes: [] as string[], reads: [] as URLSearchParams[] };
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", route => {
    const request = route.request();
    const url = new URL(request.url());
    const { pathname } = url;
    if (url.origin !== origin) return route.abort();
    if (!pathname.startsWith("/api/")) return route.continue();
    if (request.method() !== "GET") {
      state.writes.push(`${request.method()} ${pathname}`);
      return route.fulfill({ status: state.writeStatus, json: { status: "fail", message: state.writeMessage } });
    }
    if (pathname === "/api/backend/user/me") return route.fulfill({ json: { status: "success", data: { user } } });
    if (pathname === "/api/backend/vendor/applications/me") return route.fulfill({ json: { status: "success", data: { application } } });
    if (pathname === "/api/backend/auth/csrf-token") return route.fulfill({ json: { data: { csrfToken: "synthetic-csrf" } } });
    if (pathname === "/api/backend/categories") return route.fulfill({ json: { data: { categories: [category] } } });
    if (pathname.endsWith("/attributes")) return route.fulfill({ json: { data: { attributes: [] } } });
    if (pathname === catalog) {
      state.reads.push(url.searchParams);
      if (state.failList) return route.fulfill({ status: 500, json: { status: "fail", message: canary } });
      const page = Number(url.searchParams.get("page") ?? 1);
      const pageSize = Number(url.searchParams.get("limit") ?? 20);
      const rows = products.slice((page - 1) * pageSize, page * pageSize);
      return route.fulfill({ json: { status: "success", results: rows.length,
        pagination: { total: products.length, page, pages: Math.ceil(products.length / pageSize), limit: pageSize },
        data: { products: rows, summary: { total: products.length, buyerVisible: 1, pendingReview: 0, lowStock: 0, outOfStock: 0 },
          facets: { categories: [], statuses: { PUBLISHED: 1, DRAFT: products.length - 1 },
            stock: { inStock: products.length, lowStock: 0, outOfStock: 0 } } } },
      });
    }
    const product = products.find(item => pathname === `${catalog}/${item.id}`);
    if (product?.id === state.failDetail) return route.fulfill({ status: 500, json: { status: "fail", message: canary } });
    if (product) return route.fulfill({ json: { status: "success", data: { product } } });
    return route.fulfill({ status: 404, json: { status: "fail" } });
  });
  return { app: origin, state };
}

test("seller products hides internal read and uncertainty details and never replays a duplicate", async ({ context, page }) => {
  const { app, state } = await prepare(context, true);
  await page.goto(`${app}/seller/products`);
  await expect(page.getByText("Zogular could not load your products right now. Try again shortly.")).toBeVisible({ timeout: 12000 });
  await expect(page.getByText(canary)).toHaveCount(0);
  state.failList = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await page.getByRole("button", { name: "Open product actions for Desk lamp 1", exact: true }).click();
  await page.getByText("Duplicate", { exact: true }).click();
  await expect(page.getByText("We could not confirm the copy. Check Drafts before duplicating again.")).toBeVisible();
  await expect(page.getByText(canary)).toHaveCount(0);
  expect(state.writes).toEqual([`POST ${catalog}/${products[0].id}/duplicate`]);
  await page.getByRole("button", { name: "Open product actions for Desk lamp 1", exact: true }).click();
  await page.getByText("Duplicate", { exact: true }).click();
  await expect(page.getByText("Check Drafts for a copy before duplicating this listing again.")).toBeVisible();
  await page.getByRole("button", { name: "View Drafts", exact: true }).first().click();
  await expect(page).toHaveURL(`${app}/seller/products?tab=draft`);
  await expect.poll(() => state.reads.some(query => query.get("status") === "DRAFT")).toBe(true);
  expect(state.writes).toEqual([`POST ${catalog}/${products[0].id}/duplicate`]);
});

test("seller duplication does not resubmit after a CSRF denial", async ({ context, page }) => {
  const { app, state } = await prepare(context);
  state.writeStatus = 403;
  state.writeMessage = "Invalid csrf token " + canary;
  await page.goto(`${app}/seller/products`);
  await page.getByRole("button", { name: "Open product actions for Desk lamp 1", exact: true }).click();
  await page.getByText("Duplicate", { exact: true }).click();
  await expect(page.getByText("You do not have access to this seller action.")).toBeVisible();
  await expect(page.getByText(canary)).toHaveCount(0);
  expect(state.writes).toEqual([`POST ${catalog}/${products[0].id}/duplicate`]);
});

test("seller products preserves filters and the exact row when returning from the editor", async ({ context, page }) => {
  const { app, state } = await prepare(context);
  await page.setViewportSize({ width: 390, height: 720 });
  const list = "/seller/products?search=Desk+lamp&sort=title-asc&page=2";
  await page.goto(app + list);
  const search = page.getByRole("searchbox", { name: "Search seller products" });
  await expect(search).toHaveAttribute("placeholder", "Search products");
  const action = page.getByRole("button", { name: "Open product actions for Desk lamp 32", exact: true });
  await action.scrollIntoViewIfNeeded();
  await action.click();
  const before = await page.evaluate(() => Math.round(window.scrollY));
  expect(before).toBeGreaterThan(0);
  await page.getByText("Edit", { exact: true }).click();
  const back = page.getByRole("link", { name: "Go back to products" });
  await expect(back).toHaveAttribute("href", list);
  await back.focus();
  await back.press("Enter");
  await expect(page).toHaveURL(app + list);
  await expect(search).toHaveValue("Desk lamp");
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(before);
  expect(state.reads.some(query => query.get("page") === "2" && query.get("search") === "Desk lamp" &&
    query.get("sortBy") === "title" && query.get("sortOrder") === "asc")).toBe(true);

  await action.click();
  await page.getByText("Edit", { exact: true }).click();
  await expect(back).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(app + list);
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(before);
  expect(state.writes).toEqual([]);
});

test("seller product editor does not return to an unrelated internal surface", async ({ context, page }) => {
  const { app, state } = await prepare(context);
  const product = products[3];
  await page.goto(`${app}/seller/products/${product.id}/edit?returnTo=%2Fseller%2Fsettings`);
  await expect(page.getByRole("link", { name: "Go back to product preview" }))
    .toHaveAttribute("href", `/seller/products/${product.id}`);
  const next = products[4];
  state.failDetail = next.id;
  await page.evaluate((id) => {
    const runtime = window as Window & { next?: { router?: { push(path: string): void } } };
    if (!runtime.next?.router) throw new Error("Fixture needs an App Router navigation without a reload.");
    runtime.next.router.push(`/seller/products/${id}/edit`);
  }, next.id);
  await expect(page.getByRole("heading", { name: "Could not open this product" })).toBeVisible();
  await expect(page.locator("#product-title")).toHaveCount(0);
  await expect(page.getByText(canary)).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

for (const width of [320, 640]) {
  test(`seller catalog search stays contained in both views at ${width}px`, async ({ context, page }, testInfo) => {
    const { app, state } = await prepare(context);
    await page.setViewportSize({ width, height: 720 });
    await page.goto(`${app}/seller/products`);
    const search = page.getByRole("searchbox", { name: "Search seller products" });
    await expect(search).toHaveAttribute("placeholder", "Search products");
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    for (const mode of ["List view", "Grid view"]) {
      const toggle = page.getByRole("button", { name: mode, exact: true });
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-pressed", "true");
      const dimensions = await search.evaluate((input: HTMLInputElement) => {
        const style = getComputedStyle(input);
        const placeholder = getComputedStyle(input, "::placeholder");
        const canvas = document.createElement("canvas").getContext("2d")!;
        canvas.font = `${placeholder.fontWeight} ${placeholder.fontSize} ${placeholder.fontFamily}`;
        return {
          width: document.documentElement.scrollWidth,
          fits: canvas.measureText(input.placeholder).width <=
            input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        };
      });
      expect(dimensions).toEqual({ width, fits: true });
      await page.screenshot({ path: testInfo.outputPath(`${mode.split(" ")[0]}-${width}.png`) });
    }
    expect(state.writes).toEqual([]);
  });
}
