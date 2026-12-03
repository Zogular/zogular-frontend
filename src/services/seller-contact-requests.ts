import { z } from "zod";
import { apiClient } from "@/services/api";

const endpoint = "/vendor/settings/me/business-contact-requests";
export const sellerContactPageSize = 20;
const timestamp = z.iso.datetime({ precision: 3 });
const contacts = z.strictObject({
  businessEmail: z.string().nullable(),
  businessPhone: z.string().nullable(),
});

// Contact snapshots belong to the approved application, not to the seller's login identity.
const context = {
  applicationVersion: timestamp,
  approvedContacts: contacts,
};
const request = z.strictObject({
  id: z.uuid(),
  status: z.enum(["PENDING", "APPROVED", "REJECTED"]),
  createdAt: timestamp,
  version: timestamp,
  reviewedAt: timestamp.nullable(),
  baseContacts: contacts,
  proposedContacts: contacts,
}).refine((row) =>
  (row.status === "PENDING") === (row.reviewedAt === null) &&
  (row.proposedContacts.businessEmail !== null || row.proposedContacts.businessPhone !== null),
);
const page = z.strictObject({
  ...context,
  requests: z.array(request).max(sellerContactPageSize),
  pagination: z.strictObject({
    page: z.int().min(1).max(10_000),
    limit: z.literal(sellerContactPageSize),
    hasNextPage: z.boolean(),
  }),
});
const submitted = z.strictObject({ ...context, request });
const envelope = z.strictObject({ status: z.literal("success"), data: z.unknown() });

export type SellerContactRequestPage = z.infer<typeof page>;
export type SellerContactRequest = z.infer<typeof request>;
export type SellerContactRequestInput = {
  expectedApplicationVersion: string;
  businessEmail?: string;
  businessPhone?: string;
};

const invalidResponse = () => new Error("Business contact requests could not be verified.");

function parseData<T extends z.ZodType>(schema: T, payload: unknown): z.infer<T> {
  const outer = envelope.safeParse(payload);
  if (!outer.success) throw invalidResponse();
  const parsed = schema.safeParse(outer.data.data);
  if (!parsed.success) throw invalidResponse();
  return parsed.data;
}

export const sellerContactRequestsApi = {
  async list(pageNumber: number, signal?: AbortSignal): Promise<SellerContactRequestPage> {
    const data = parseData(page, await apiClient<unknown>(endpoint, {
      method: "GET",
      cache: "no-store",
      query: { page: pageNumber, limit: sellerContactPageSize },
      signal,
    }));
    if (data.pagination.page !== pageNumber ||
        (data.pagination.hasNextPage && data.requests.length !== sellerContactPageSize) ||
        new Set(data.requests.map(({ id }) => id)).size !== data.requests.length ||
        data.requests.filter(({ status }) => status === "PENDING").length > 1) {
      throw invalidResponse();
    }
    return data;
  },
  async submit(input: SellerContactRequestInput) {
    const { expectedApplicationVersion, businessEmail, businessPhone } = input;
    const normalizedEmail = businessEmail?.trim().toLowerCase();
    const normalizedPhone = businessPhone?.trim().replace(/^0(?=\d{9}$)/, "+260");
    const body = { expectedApplicationVersion, businessEmail: normalizedEmail, businessPhone: normalizedPhone };
    // A lost response must be reconciled by reading the queue, never by replaying this mutation.
    const data = parseData(submitted, await apiClient<unknown>(endpoint, {
      method: "POST",
      cache: "no-store",
      csrf: "header",
      noAutoReplay: true,
      body: JSON.stringify(body),
    }));
    if (data.applicationVersion !== expectedApplicationVersion || data.request.status !== "PENDING" ||
        data.request.proposedContacts.businessEmail !== (normalizedEmail ?? null) ||
        data.request.proposedContacts.businessPhone !== (normalizedPhone ?? null)) {
      throw invalidResponse();
    }
    return data;
  },
};
