"use client";

import { apiClient } from "@/services/api";
import {
  contactRequestId, contactReviewDecisionInput, contactReviewDecisionResponse, contactReviewDetailResponse, contactReviewEndpoint,
  type ContactReviewDecisionInput,
} from "@/features/admin-seller-contact-requests/contact-review-contract";

export async function readContactReviewRequest(id: string, signal: AbortSignal) {
  const requestId = contactRequestId.parse(id).toLowerCase();
  const wire = await apiClient<unknown>(`${contactReviewEndpoint}/${requestId}`, {
    method: "GET", cache: "no-store", signal, skipAuthRefresh: true,
  });
  const { data } = contactReviewDetailResponse.parse(wire);
  if (data.request.id !== requestId) throw new Error("The contact request could not be verified.");
  return data.request;
}

export async function decideSellerContactRequest(id: string, input: ContactReviewDecisionInput) {
  const requestId = contactRequestId.parse(id);
  const decision = contactReviewDecisionInput.parse(input);
  const wire = await apiClient<unknown>(`${contactReviewEndpoint}/${requestId}/decision`, {
    method: "POST",
    body: JSON.stringify(decision),
    csrf: "header",
    noAutoReplay: true,
    cache: "no-store",
  });
  const { data } = contactReviewDecisionResponse.parse(wire);
  if (data.request.id !== requestId || data.request.status !== decision.decision ||
      data.request.version <= decision.expectedRequestVersion) {
    throw new Error("The contact request decision could not be confirmed.");
  }
  return data.request;
}
