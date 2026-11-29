import { z } from "zod";
import { ApiError, apiClient } from "@/services/api";
import { getAuthSessionSnapshot } from "@/services/auth-session";

const issueScopeSchema = z.strictObject({ orderId: z.uuid(), orderItemId: z.uuid() });
const issueBasisSchema = z.enum(["ONLINE_CANCELLATION", "ORDER_PROBLEM", "VOLUNTARY_RETURN"]);
const issueAcknowledgement = z.strictObject({
  id: z.uuid(), orderItemId: z.uuid(), basis: issueBasisSchema, openedAt: z.iso.datetime(),
});
const statusIssue = issueAcknowledgement.extend({ closedAt: z.iso.datetime().nullable() });
const acknowledgementEnvelope = z.strictObject({
  status: z.literal("success"), data: z.strictObject({ issue: issueAcknowledgement }),
});
const statusEnvelope = z.strictObject({
  status: z.literal("success"), data: z.strictObject({ issue: statusIssue.nullable() }),
});

export const buyerOrderIssueInputSchema = z.strictObject({
  basis: issueBasisSchema,
  details: z.string().trim().min(1).max(2000).refine(value => !value.includes("\0")),
});

export type BuyerOrderIssueScope = z.infer<typeof issueScopeSchema>;
export type BuyerOrderIssueInput = z.input<typeof buyerOrderIssueInputSchema>;
export type BuyerOrderIssue = z.infer<typeof statusIssue>;

function endpoint(scope: BuyerOrderIssueScope) {
  const result = issueScopeSchema.safeParse(scope);
  if (!result.success) throw new ApiError("This order item isn't available.", 400);
  return `/orders/${result.data.orderId}/items/${result.data.orderItemId}/issues`;
}

async function requestForSameBuyer(path: string, options: Parameters<typeof apiClient>[1]) {
  const startingSession = getAuthSessionSnapshot();
  const response = await apiClient<unknown>(path, options);
  if (getAuthSessionSnapshot() !== startingSession) throw new ApiError("Your session changed. Please sign in again.", 401);
  return response;
}

export async function getBuyerOrderIssueStatus(scope: BuyerOrderIssueScope, signal?: AbortSignal): Promise<BuyerOrderIssue | null> {
  const response = await requestForSameBuyer(endpoint(scope), {
    cache: "no-store", redirect: "error", skipAuthRefresh: true, signal,
  });
  const parsed = statusEnvelope.safeParse(response);
  if (!parsed.success || (parsed.data.data.issue && parsed.data.data.issue.orderItemId !== scope.orderItemId)) {
    throw new ApiError("We couldn't check your issue status. Please try again.", 502);
  }
  return parsed.data.data.issue;
}

export async function submitBuyerOrderIssue(scope: BuyerOrderIssueScope, input: BuyerOrderIssueInput, signal?: AbortSignal) {
  const path = endpoint(scope);
  const body = buyerOrderIssueInputSchema.safeParse(input);
  if (!body.success) throw new ApiError("Check the issue details and try again.", 400);

  // An ambiguous write must be reconciled by reading its status, never replayed.
  const response = await requestForSameBuyer(path, {
    method: "POST", body: JSON.stringify(body.data), csrf: "header", noAutoReplay: true, redirect: "error", signal,
  });
  const parsed = acknowledgementEnvelope.safeParse(response);
  if (!parsed.success || parsed.data.data.issue.orderItemId !== scope.orderItemId || parsed.data.data.issue.basis !== body.data.basis) {
    throw new ApiError("We couldn't confirm that your issue was submitted. Check its status before trying again.", 502);
  }
  return parsed.data.data.issue;
}
