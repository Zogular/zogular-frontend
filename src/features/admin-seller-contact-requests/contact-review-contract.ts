import { z } from "zod";

export const contactReviewEndpoint = "/admin/seller-business-contact-requests";
export const contactReviewRoute = "/admin/seller-contact-requests";
export const contactReviewPageSize = 20;
export const contactRequestId = z.uuid();
export const contactReviewStatus = z.enum(["PENDING", "APPROVED", "REJECTED"]);
export type ContactReviewStatus = z.infer<typeof contactReviewStatus>;
const timestamp = z.iso.datetime({ precision: 3 });

export const contactReviewQuery = z.strictObject({
  status: contactReviewStatus.default("PENDING"),
  page: z.string().regex(/^[1-9][0-9]{0,4}$/).transform(Number).pipe(z.int().max(10_000)).default(1),
});
const response = <T extends z.ZodType>(data: T) => z.strictObject({ status: z.literal("success"), data });

const summary = z.strictObject({
  id: contactRequestId,
  status: contactReviewStatus,
  createdAt: timestamp,
  version: timestamp,
  reviewedAt: timestamp.nullable(),
});
const consistentStatus = ({ status, reviewedAt }: z.infer<typeof summary>) =>
  (status === "PENDING") === (reviewedAt === null);
const contacts = z.strictObject({ businessEmail: z.string().nullable(), businessPhone: z.string().nullable() });
const detail = summary.extend({
  baseContacts: contacts,
  proposedContacts: contacts,
});
const protectedDetail = detail.extend({
  vendorApplicationId: z.string().min(1),
  applicationVersion: timestamp,
  isStale: z.boolean(),
  canApprove: z.boolean(),
});
const hasProposal = ({ proposedContacts }: z.infer<typeof detail>) =>
  proposedContacts.businessEmail !== null || proposedContacts.businessPhone !== null;

export const contactReviewCapabilityResponse = response(z.strictObject({ canReview: z.literal(true) }));
export const contactReviewQueueResponse = response(z.strictObject({
  requests: z.array(summary.refine(consistentStatus)).max(contactReviewPageSize),
  pagination: z.strictObject({ page: z.int().min(1).max(10_000), limit: z.literal(contactReviewPageSize), hasNextPage: z.boolean() }),
}));
export const contactReviewDetailResponse = response(z.strictObject({
  request: protectedDetail.refine((row) =>
    consistentStatus(row) && hasProposal(row) &&
    (row.status === "PENDING" || (!row.canApprove && !row.isStale)) &&
    !(row.canApprove && row.isStale),
  ),
}));

export const contactReviewDecisionResponse = response(z.strictObject({
  request: detail.refine((row) => row.status !== "PENDING" && consistentStatus(row) && hasProposal(row)),
}));
const versions = { expectedRequestVersion: timestamp, expectedApplicationVersion: timestamp };
export const contactReviewDecisionInput = z.discriminatedUnion("decision", [
  z.strictObject({ ...versions, decision: z.literal("APPROVED"), reasonCode: z.literal("BUSINESS_CONTACT_CONFIRMED") }),
  z.strictObject({
    ...versions,
    decision: z.literal("REJECTED"),
    reasonCode: z.enum(["BUSINESS_CONTACT_NOT_CONFIRMED", "STALE_REQUEST"]),
  }),
]);
export type ContactReviewDecisionInput = z.infer<typeof contactReviewDecisionInput>;
