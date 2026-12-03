"use client";

import { useRef, useState } from "react";
import type { z } from "zod";
import { ApiError, isCsrfError } from "@/services/api";
import { decideSellerContactRequest } from "@/services/admin/seller-contact-review-actions";
import { type contactReviewDetailResponse, type ContactReviewDecisionInput } from "./contact-review-contract";

export type ContactReviewRecordData = z.output<typeof contactReviewDetailResponse>["data"]["request"];
export type ContactDecision = "APPROVED" | "REJECTED";
export type ContactDecisionOutcome = "approved" | "rejected" | "refresh" | "unknown" | "denied" | "signedOut";

// Keep the write lifecycle outside the subtree that drops contact data on page hide.
export function useContactReviewDecision() {
  const active = useRef(false);
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<ContactDecisionOutcome | null>(null);

  async function submit(request: ContactReviewRecordData, decision: ContactDecision) {
    if (active.current || outcome || request.status !== "PENDING") return;
    if (decision === "APPROVED" && !request.canApprove) return;
    const versions = { expectedRequestVersion: request.version, expectedApplicationVersion: request.applicationVersion };
    const input: ContactReviewDecisionInput = decision === "APPROVED"
      ? { ...versions, decision, reasonCode: "BUSINESS_CONTACT_CONFIRMED" }
      : { ...versions, decision, reasonCode: request.isStale ? "STALE_REQUEST" : "BUSINESS_CONTACT_NOT_CONFIRMED" };
    active.current = true;
    setSaving(true);
    try {
      const saved = await decideSellerContactRequest(request.id, input);
      setOutcome(saved.status === "APPROVED" ? "approved" : "rejected");
    } catch (error) {
      const status = error instanceof ApiError ? error.status : null;
      setOutcome(status === 401 ? "signedOut"
        : isCsrfError(error) || status === 409 ? "refresh"
          : status === 403 || status === 404 ? "denied" : "unknown");
    } finally {
      active.current = false;
      setSaving(false);
    }
  }

  return { outcome, saving, submit };
}
