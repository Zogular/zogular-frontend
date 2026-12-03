import { contactReviewRoute, type ContactReviewStatus } from "./contact-review-contract";

export const contactReviewLabels = { PENDING: "Awaiting review", APPROVED: "Approved", REJECTED: "Rejected" } as const;

export function contactReviewHref(status: ContactReviewStatus, page = 1, id?: string) {
  return `${contactReviewRoute}${id ? `/${id}` : ""}?${new URLSearchParams({ status, page: String(page) })}`;
}

const reviewedDate = new Intl.DateTimeFormat("en-ZM", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lusaka",
});

export function formatContactReviewDate(value: string) {
  return reviewedDate.format(new Date(value));
}
