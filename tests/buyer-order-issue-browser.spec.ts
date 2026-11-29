import { expect, test } from "@playwright/test";
import { containAuditNetwork, loopbackAuditOrigin } from "./helpers/ui-audit-checks";

const configuredOrigin = process.env.TEST_BASE_URL;
const origin = configuredOrigin ? loopbackAuditOrigin(configuredOrigin) : undefined;
const buyer = { id: "fixture-buyer", firstName: "Buyer", lastName: "Fixture", email: "buyer@example.test", role: "buyer" };
const orderId = "00000000-0000-4000-8000-000000000042";
const lineId = "00000000-0000-4000-8000-000000000043";
const issueId = "00000000-0000-4000-8000-000000000044";
const secondLineId = "00000000-0000-4000-8000-000000000045";
const issuePath = `/api/backend/orders/${orderId}/items/${secondLineId}/issues`;
const now = "2026-11-29T12:00:00.000Z";
const order = {
  id: orderId, orderNumber: "ZG-ISSUE-42", userId: buyer.id, status: "DELIVERED", totalAmount: 180,
  paymentMethod: "CASH_ON_DELIVERY", paymentCollectionMode: "DELIVERY_FEE_THEN_CASH", deliveryFeeAmount: 35,
  cashDueOnDelivery: 180, grandTotalAmount: 215, commitmentFeeStatus: "PENDING", deliveryMethod: "standard",
  createdAt: now, updatedAt: now, shippingAddress: "Lusaka",
  items: [lineId, secondLineId].map((id, index) => ({
    id, productId: "same-product", quantity: 1, price: 90, lineTotal: 90, vendorId: `seller-${index}`,
    vendorStatus: "DELIVERED", product: { id: "same-product", title: "Fixture desk lamp" },
  })),
};
const issue = { id: issueId, orderItemId: secondLineId, basis: "ORDER_PROBLEM", openedAt: now, closedAt: null };

test.use({ serviceWorkers: "block", channel: process.env.PLAYWRIGHT_CHANNEL || "chrome" });
test.skip(!origin, "Mount the frontend with the synthetic buyer issue flag enabled.");

for (const width of [320, 1440]) {
  test(`buyer can check a lost acknowledgement without resubmitting at ${width}px`, async ({ context, page }, testInfo) => {
    await page.setViewportSize({ width, height: 780 });
    await containAuditNetwork(context, [origin!]);
    const writes: unknown[] = [];
    let reads = 0;
    await context.route(`${origin}/api/backend/**`, async route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      const ok = (data: unknown) => route.fulfill({ json: { status: "success", data } });
      if (pathname === "/api/backend/user/me") return ok({ user: buyer });
      if (pathname === `/api/backend/orders/${orderId}`) return ok({ order });
      if (pathname === "/api/backend/auth/csrf-token") return ok({ csrfToken: "fixture-token" });
      if (pathname === issuePath && request.method() === "GET") {
        reads++;
        return ok({ issue: writes.length && reads >= 4 ? issue : null });
      }
      if (pathname === issuePath && request.method() === "POST") {
        writes.push(request.postDataJSON());
        return route.abort("failed");
      }
      return route.fulfill({ status: 404, json: { status: "fail" } });
    });

    await page.goto(`${origin}/account/orders/${orderId}`);
    const trigger = page.getByRole("button", { name: "Report an issue" });
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Report an issue" });
    await expect(dialog).toBeVisible();
    expect(reads).toBe(0);
    await dialog.getByLabel("Order item").selectOption(secondLineId);
    await dialog.getByLabel("Reason").selectOption("ORDER_PROBLEM");
    await dialog.getByLabel("What happened?").fill("The delivered item was different.");
    const bounds = await dialog.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`buyer-issue-form-${width}.png`) });

    await dialog.getByRole("button", { name: "Send report" }).click();
    const recovery = dialog.getByRole("button", { name: "Check issue status" });
    await expect(recovery).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Send report" })).toHaveCount(0);
    expect(writes).toEqual([{ basis: "ORDER_PROBLEM", details: "The delivered item was different." }]);
    await recovery.click();
    await expect(recovery).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Send report" })).toHaveCount(0);
    expect(reads).toBe(2);

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await dialog.getByLabel("Order item").selectOption(secondLineId);
    await expect(recovery).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Send report" })).toHaveCount(0);
    expect(reads).toBe(3);
    await recovery.click();
    await expect(dialog.getByText("A report is open for this item.")).toBeVisible();
    expect(reads).toBe(4);
    expect(writes).toHaveLength(1);
    await page.screenshot({ path: testInfo.outputPath(`buyer-issue-reconciled-${width}.png`) });

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
}

test("an account switch discards a receipt response that is still pending", async ({ context, page }) => {
  await containAuditNetwork(context, [origin!]);
  const secondBuyer = { ...buyer, id: "fixture-second-buyer", firstName: "Second" };
  let activeBuyer = buyer;
  let firstReadStarted = false;
  let firstReadSettled = false;
  let secondReadStarted = false;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await context.route(`${origin}/api/backend/**`, async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/backend/user/me") return route.fulfill({ json: { status: "success", data: { user: activeBuyer } } });
    if (pathname === `/api/backend/orders/${orderId}` && !firstReadStarted) {
      firstReadStarted = true;
      await pending;
      try { await route.fulfill({ json: { status: "success", data: { order } } }); }
      catch (error) { if (!route.request().failure()) throw error; }
      finally { firstReadSettled = true; }
      return;
    }
    if (pathname === `/api/backend/orders/${orderId}`) secondReadStarted = true;
    return route.fulfill({ status: 404, json: { status: "fail", message: "Not found" } });
  });
  try {
    await page.goto(`${origin}/account/orders/${orderId}`);
    await expect.poll(() => firstReadStarted).toBe(true);
    activeBuyer = secondBuyer;
    await page.evaluate(user => {
      const key = "zogular_auth_user";
      const oldValue = localStorage.getItem(key);
      const newValue = JSON.stringify(user);
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue, storageArea: localStorage }));
    }, secondBuyer);
    await expect.poll(() => secondReadStarted).toBe(true);
    release();
    await expect.poll(() => firstReadSettled).toBe(true);
    await expect(page.getByText(`#${order.orderNumber}`, { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Report an issue" })).toHaveCount(0);
  } finally {
    release();
  }
});
