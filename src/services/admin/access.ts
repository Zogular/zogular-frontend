import { z } from "zod";
import { ApiError, apiClient } from "@/services/api";
import type { AdminRole } from "../rbac";

const statusRecordSchema = z.object({
  id: z.string().min(1),
  isActive: z.boolean(),
});

// User identity and contact fields can be withheld by the API's field policy.
const adminUserSchema = statusRecordSchema.extend({
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  email: z.string().optional(),
  role: z.string(),
  createdAt: z.string(),
});

const adminUsersResponseSchema = z.object({
  status: z.literal("success"),
  data: z.object({ users: z.array(adminUserSchema) }),
});

const statusResponseSchema = z.object({
  status: z.literal("success"),
  data: z.object({ user: statusRecordSchema }),
});

export type AdminUserRecord = z.infer<typeof adminUserSchema>;
export type AdminAccessStatus = z.infer<typeof statusRecordSchema>;
export const adminAccessReasonSchema = z.string().trim().min(10).max(500);

const contactRole = z.literal("TECH_ADMIN");
const effect = z.enum(["INHERIT", "ALLOW", "DENY"]);
const version = {
  expectedRole: contactRole,
  expectedUpdatedAt: z.iso.datetime({ precision: 3 }),
  expectedRevision: z.int().positive().max(2147483647).nullable(),
};
const policy = z.strictObject({
  userId: z.string().min(1), role: version.expectedRole, updatedAt: version.expectedUpdatedAt,
  revision: version.expectedRevision, effect, allowed: z.boolean(), canWrite: z.boolean(),
}).refine(p => p.effect === "INHERIT" || (p.revision !== null && p.allowed === (p.effect === "ALLOW")), {
  message: "Explicit permission must match a versioned decision.",
});
const readPolicy = z.strictObject({ status: z.literal("success"), data: z.strictObject({ policy }) });
const savedPolicy = z.strictObject({ status: z.literal("success"), data: z.strictObject({ policy, changed: z.boolean() }) });
export const contactReason = z.string().trim().min(5).max(500);
const decision = z.strictObject({ expectedActorId: z.string().min(1), ...version, effect, reason: contactReason });
export type ContactPolicy = z.infer<typeof policy>;
export type ContactRole = ContactPolicy["role"];
export const isContactRole = (role: string): role is ContactRole => contactRole.safeParse(role).success;
const policyPath = (id: string) => `/admin/users/${encodeURIComponent(id)}/seller-contact-permission`;

/** Validate the compare-and-set acknowledgement, including the versioned INHERIT tombstone. */
export function confirmContactPolicy(current: ContactPolicy, next: ContactPolicy["effect"], response: unknown): ContactPolicy {
  const parsed = savedPolicy.safeParse(response);
  const invalid = () => new ApiError("Permission change could not be verified.", 502);
  if (!parsed.success) throw invalid();
  const { policy: result, changed } = parsed.data.data;
  const expectedChange = current.effect !== next;
  const expectedRevision = expectedChange ? (current.revision ?? 0) + 1 : current.revision;
  const currentTimestamp = Date.parse(current.updatedAt);
  const resultTimestamp = Date.parse(result.updatedAt);
  const versionMatches = expectedChange ? resultTimestamp > currentTimestamp : resultTimestamp === currentTimestamp;
  if (result.userId !== current.userId || result.role !== current.role || !versionMatches ||
      result.effect !== next || changed !== expectedChange || result.revision !== expectedRevision) throw invalid();
  return result;
}

export const adminAccessApi = {
  async fetchAdmins(signal: AbortSignal): Promise<AdminUserRecord[]> {
    const response = await apiClient<unknown>("/admin/users", {
      method: "GET",
      query: { limit: 100 },
      cache: "no-store",
      skipAuthRefresh: true,
      signal,
    });
    const result = adminUsersResponseSchema.safeParse(response);
    if (!result.success) throw new ApiError("Admin directory could not be confirmed.", 502);

    return result.data.data.users.filter((user) =>
      ["SUPER_ADMIN", "TECH_ADMIN", "EXECUTIVE", "OPERATIONS"].includes(user.role),
    );
  },
  async readContactPolicy(id: string, role: ContactRole, signal: AbortSignal) {
    const parsed = readPolicy.safeParse(await apiClient<unknown>(policyPath(id), {
      method: "GET", cache: "no-store", skipAuthRefresh: true, signal,
    }));
    if (!parsed.success || parsed.data.data.policy.userId !== id || parsed.data.data.policy.role !== role)
      throw new ApiError("Permission could not be verified.", 502);
    return parsed.data.data.policy;
  },
  async saveContactPolicy(actorId: string, current: ContactPolicy, next: ContactPolicy["effect"], reason: string, signal: AbortSignal) {
    // Precondition only: the server authenticates the actor independently of this body.
    const body = decision.parse({ expectedActorId: actorId, expectedRole: current.role, expectedUpdatedAt: current.updatedAt,
      expectedRevision: current.revision, effect: next, reason });
    const response = await apiClient<unknown>(policyPath(current.userId), {
      method: "PATCH", body: JSON.stringify(body), csrf: true, noAutoReplay: true, skipAuthRefresh: true, signal,
    });
    return confirmContactPolicy(current, next, response);
  },
  async inviteAdmin(firstName: string, lastName: string, email: string, role: AdminRole): Promise<void> {
    await apiClient("/admin/users", {
      method: "POST",
      body: JSON.stringify({
        firstName,
        lastName,
        email,
        password: crypto.randomUUID() + "Aa1!", // Temp password, user should reset
        telephone: "+00000000000", // Placeholder
        role,
      }),
      csrf: true
    });
  },
  async updateStatus(
    adminId: string,
    isActive: boolean,
    reason: string,
    signal: AbortSignal,
  ): Promise<AdminAccessStatus> {
    const result = adminAccessReasonSchema.safeParse(reason);
    if (!result.success) throw new ApiError("Invalid access status reason.", 400);

    const response = await apiClient<unknown>(`/admin/users/${encodeURIComponent(adminId)}/toggle-status`, {
      method: "PATCH",
      body: JSON.stringify({
        isActive,
        reason: result.data,
        reasonCode: isActive ? "APPROVED_REACTIVATION" : "APPROVED_DEACTIVATION",
      }),
      csrf: "header",
      skipAuthRefresh: true,
      signal,
    });
    const confirmation = statusResponseSchema.safeParse(response);
    if (!confirmation.success) throw new ApiError("Access status change could not be confirmed.", 502);

    const { user } = confirmation.data.data;
    if (user.id !== adminId || user.isActive !== isActive) {
      throw new ApiError("Access status change could not be confirmed.", 502);
    }
    return user;
  },
};
