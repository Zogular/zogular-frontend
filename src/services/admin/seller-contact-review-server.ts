import "server-only";

import { cache } from "react";
import { cookies } from "next/headers";
import type { z } from "zod";
import { buildBackendUrl } from "@/services/admin/backend-session";
import { ADMIN_SESSION_COOKIE } from "@/services/admin/session-cookie";
import {
  contactRequestId,
  contactReviewCapabilityResponse,
  contactReviewDetailResponse,
  contactReviewEndpoint,
  contactReviewPageSize,
  contactReviewQueueResponse,
  type ContactReviewStatus,
} from "@/features/admin-seller-contact-requests/contact-review-contract";

type ReviewFailure = "signedOut" | "denied" | "missing" | "unavailable";
type Outcome<T> = { kind: "ready"; value: T } | { kind: ReviewFailure };

async function readContactReview<T extends z.ZodType>(endpoint: string, contract: T): Promise<Outcome<z.output<T>>> {
  const token = (await cookies()).get(ADMIN_SESSION_COOKIE)?.value;
  if (!token) return { kind: "signedOut" };
  try {
    const response = await fetch(buildBackendUrl(endpoint), {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 401) return { kind: "signedOut" };
      if (response.status === 403) return { kind: "denied" };
      if (response.status === 404) return { kind: "missing" };
      return { kind: "unavailable" };
    }
    const parsed = contract.safeParse(await response.json());
    return parsed.success ? { kind: "ready", value: parsed.data } : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

// React's request-scoped cache only coalesces shell and page admission for this render.
export const readContactReviewCapability = cache(() =>
  readContactReview(`${contactReviewEndpoint}/capability`, contactReviewCapabilityResponse));

export async function readContactReviewQueue(status: ContactReviewStatus, page: number) {
  const query = new URLSearchParams({ status, page: String(page), limit: String(contactReviewPageSize) });
  const result = await readContactReview(`${contactReviewEndpoint}?${query}`, contactReviewQueueResponse);
  if (result.kind !== "ready") return result;
  const { requests, pagination } = result.value.data;
  if (pagination.page !== page || (pagination.hasNextPage && requests.length !== contactReviewPageSize) ||
      new Set(requests.map(({ id }) => id)).size !== requests.length || requests.some((row) => row.status !== status)) {
    return { kind: "unavailable" } as const;
  }
  return result;
}

export async function readContactReviewDetail(id: string) {
  if (!contactRequestId.safeParse(id).success) return { kind: "missing" } as const;
  const result = await readContactReview(`${contactReviewEndpoint}/${id}`, contactReviewDetailResponse);
  if (result.kind === "ready" && result.value.data.request.id !== id.toLowerCase()) {
    return { kind: "unavailable" } as const;
  }
  return result;
}
