import { expect, test } from "@playwright/test";
import { buildAdminShellNavigation, flattenAdminShellNavigation } from "../src/features/admin-shell/lib/admin-shell-model";
import {
  contactReviewCapabilityResponse, contactReviewDecisionResponse, contactReviewDetailResponse,
  contactReviewQueueResponse, contactReviewRoute,
} from "../src/features/admin-seller-contact-requests/contact-review-contract";
import { decideSellerContactRequest } from "../src/services/admin/seller-contact-review-actions";
import { resetApiClientSecurityStateForTests } from "../src/services/api";
import type { AdminIdentity } from "../src/services/admin/session";

const id = "c1db13a9-53f9-42e2-ac72-80473a78ae40";
const version = "2026-11-28T15:00:00.000Z";
const reviewedVersion = "2026-11-28T15:01:00.000Z";
const item = { id, status: "PENDING", createdAt: version, version, reviewedAt: null };
const request = {
  ...item,
  baseContacts: { businessEmail: "base@example.test", businessPhone: null },
  proposedContacts: { businessEmail: "proposed@example.test", businessPhone: null },
};
const detail = { ...request, vendorApplicationId: "fixture-application", applicationVersion: version, isStale: false, canApprove: true };
const decision = {
  decision: "APPROVED", reasonCode: "BUSINESS_CONTACT_CONFIRMED",
  expectedRequestVersion: version, expectedApplicationVersion: version,
} as const;
const envelope = (data: unknown) => ({ status: "success", data });

test("requires the explicit positive capability without extending admin identity", () => {
  const identity: AdminIdentity = {
    id: "fixture-admin", name: "Fixture Reviewer", email: "admin@example.test", sessionStatus: "authenticated",
    claims: { role: "TECH_ADMIN", permissions: ["access_admin_panel"], authStrength: "password", issuedAt: version },
  };
  const links = (allowed: boolean) => flattenAdminShellNavigation(buildAdminShellNavigation(identity, allowed));
  expect(links(false).some(({ href }) => href === contactReviewRoute)).toBe(false);
  expect(links(true).filter(({ href }) => href === contactReviewRoute)).toHaveLength(1);
  expect(contactReviewCapabilityResponse.safeParse(envelope({ canReview: true })).success).toBe(true);
  expect(contactReviewCapabilityResponse.safeParse(envelope({ canReview: false })).success).toBe(false);
  expect(contactReviewCapabilityResponse.safeParse(envelope({ canReview: true, email: "unneeded@example.test" })).success).toBe(false);
});

test("rejects contact fields in listings and inconsistent decision authority in detail", () => {
  const queue = { requests: [item], pagination: { page: 1, limit: 20, hasNextPage: false } };
  expect(contactReviewQueueResponse.safeParse(envelope(queue)).success).toBe(true);
  expect(contactReviewQueueResponse.safeParse(envelope({ ...queue, requests: [request] })).success).toBe(false);
  expect(contactReviewDetailResponse.safeParse(envelope({ request: detail })).success).toBe(true);
  expect(contactReviewDetailResponse.safeParse(envelope({ request: { ...detail, isStale: true } })).success).toBe(false);
  expect(contactReviewDecisionResponse.safeParse(envelope({ request })).success).toBe(false);
});

for (const outcome of ["confirmed", "wrong-request", "unknown"] as const) {
  test(`one decision submission: ${outcome}`, async () => {
    const restore = globalThis.fetch;
    const seen: string[] = [];
    resetApiClientSecurityStateForTests();
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      seen.push(req.method);
      if (req.method === "GET") return Response.json({ csrfToken: "fixture-csrf" });
      expect(new URL(req.url).pathname).toContain(`/admin/seller-business-contact-requests/${id}/decision`);
      expect(req.headers.get("x-csrf-token")).toBe("fixture-csrf");
      expect(await req.json()).toEqual(decision);
      if (outcome === "unknown") return Response.json({ status: "fail", message: "fixture" }, { status: 502 });
      return Response.json(envelope({ request: {
        ...request,
        id: outcome === "wrong-request" ? "127a28a9-2a52-4bcd-a25a-d29dfdb85cf0" : id,
        status: "APPROVED", version: reviewedVersion, reviewedAt: reviewedVersion,
      } }));
    };
    try {
      const result = decideSellerContactRequest(id, decision);
      if (outcome === "confirmed") await expect(result).resolves.toMatchObject({ id, status: "APPROVED" });
      else await expect(result).rejects.toThrow();
      expect(seen).toEqual(["GET", "POST"]);
    } finally {
      globalThis.fetch = restore;
      resetApiClientSecurityStateForTests();
    }
  });
}
