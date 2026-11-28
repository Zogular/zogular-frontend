import type { ReactNode } from "react";
import { notFound, redirect } from "next/navigation";
import { readContactReviewCapability } from "@/services/admin/seller-contact-review-server";

export default async function ContactReviewLayout({ children }: { children: ReactNode }) {
  const access = await readContactReviewCapability();
  if (access.kind === "signedOut") redirect("/admin/login");
  if (access.kind === "denied" || access.kind === "missing") notFound();
  if (access.kind !== "ready") {
    return <p role="alert" className="py-6 text-sm">We could not verify access to business contact requests. Reload to try again.</p>;
  }
  return children;
}
