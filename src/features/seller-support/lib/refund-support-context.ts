import { z } from "zod";

/** URL context is a read hint, never a ticket association or refund authority. */
export type RefundSupportContext = { kind: "none" | "invalid" } | { kind: "order"; orderId: string };
export type RefundSupportDraft = { subject: string; category: "order" };

export function parseRefundSupportContext(query: string): RefundSupportContext {
  const params = new URLSearchParams(query);
  if (!params.has("orderId") && !params.has("topic")) return { kind: "none" };
  if (query.length > 512 || params.size !== 2 || params.getAll("orderId").length !== 1 ||
    params.getAll("topic").length !== 1 || params.get("topic") !== "refund") return { kind: "invalid" };
  const orderId = params.get("orderId");
  return typeof orderId === "string" && orderId.length === 36 && z.uuid().safeParse(orderId).success
    ? { kind: "order", orderId } : { kind: "invalid" };
}

/** Only an exact seller-scoped response's bounded public reference can enter editable text. */
export function verifiedRefundSupportDraft(orderId: string, order: {
  id: string; status: string; orderNumber: string;
}): RefundSupportDraft | null {
  const ref = order.orderNumber;
  if (order.id !== orderId || order.status !== "refund" || typeof ref !== "string" ||
    ref.length > 64 || !/^[A-Z0-9]+(?:-[A-Z0-9]+)+$/.test(ref) || z.uuid().safeParse(ref).success) return null;
  return { subject: `Refund question: ${ref}`, category: "order" };
}
