"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSellerContactRequests } from "../hooks/useSellerContactRequests";
import type { SellerContactRequestInput } from "@/services/seller-contact-requests";

const statuses = { PENDING: "Awaiting review", APPROVED: "Approved", REJECTED: "Not approved" } as const;
const normalizePhone = (value: string) => value.trim().replace(/^0(?=\d{9}$)/, "+260");

export function SellerContactRequests({ session, reference }: {
  session: string;
  reference: { email: string; phone: string };
}) {
  const { state, load, submit, submitting } = useSellerContactRequests(session);
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [review, setReview] = useState<SellerContactRequestInput | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (state.kind !== "ready" || submitting) return;
    if (review) {
      setReview(null);
      if (await submit(review)) {
        setEmail("");
        setPhone("");
      }
      return;
    }
    const nextEmail = email.trim().toLowerCase();
    const nextPhone = normalizePhone(phone);
    const approved = state.page.approvedContacts;
    const input = {
      expectedApplicationVersion: state.page.applicationVersion,
      ...(nextEmail && nextEmail !== approved.businessEmail?.trim().toLowerCase() ? { businessEmail: nextEmail } : {}),
      ...(nextPhone && nextPhone !== normalizePhone(approved.businessPhone ?? "") ? { businessPhone: nextPhone } : {}),
    };
    if (input.businessEmail || input.businessPhone) setReview(input);
  }

  const ready = state.kind === "ready" ? state.page : null;
  const pending = ready?.requests.find(({ status }) => status === "PENDING");
  const changed = ready && (
    (email.trim() && email.trim().toLowerCase() !== ready.approvedContacts.businessEmail?.trim().toLowerCase()) ||
    (phone.trim() && normalizePhone(phone) !== normalizePhone(ready.approvedContacts.businessPhone ?? ""))
  );

  return (
    <section aria-labelledby="seller-contact-requests" className="min-w-0 space-y-4 rounded-lg border border-zinc-200 bg-white p-4 sm:p-6">
      <div>
        <h2 id="seller-contact-requests" className="text-base font-bold text-zinc-900">Business contact changes</h2>
        <p className="mt-1 text-sm text-zinc-600">Your approved contact details stay the same until we approve a change.</p>
      </div>
      {state.kind === "loading" && <p role="status" className="text-sm text-zinc-600">Loading your requests...</p>}
      {state.kind === "unavailable" && (
        <div className="space-y-3 break-words text-sm text-zinc-600">
          <p>Contact change requests are not available here yet.</p>
          <dl className="grid gap-3 sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="font-medium">Support email reference</dt>
              <dd>{reference.email || "Not provided"}</dd>
            </div>
            <div className="min-w-0">
              <dt className="font-medium">Business phone reference</dt>
              <dd>{reference.phone || "Not provided"}</dd>
            </div>
          </dl>
        </div>
      )}
      {state.kind === "denied" && <p role="status" className="text-sm text-zinc-700">We could not verify your access to contact changes.</p>}
      {state.kind === "signedOut" && (
        <div className="space-y-2 text-sm">
          <p role="status">Sign in again to view your contact requests.</p>
          <Link href="/seller/login" className="font-semibold underline">Sign in</Link>
        </div>
      )}
      {(state.kind === "readError" || state.kind === "checkOutcome") && (
        <div className="space-y-3">
          <p role="alert" className="text-sm text-zinc-700">
            {state.kind === "checkOutcome" ? state.message : "Your contact requests could not be loaded."}
          </p>
          <Button type="button" variant="outline" onClick={() => { setReview(null); void load(); }}>Check requests</Button>
        </div>
      )}
      {ready && (
        <>
          <dl className="grid gap-3 break-words text-sm sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="font-medium">Approved business email</dt>
              <dd className="text-zinc-600">{ready.approvedContacts.businessEmail || "Not provided"}</dd>
            </div>
            <div className="min-w-0">
              <dt className="font-medium">Approved business phone</dt>
              <dd className="text-zinc-600">{ready.approvedContacts.businessPhone || "Not provided"}</dd>
            </div>
          </dl>
          {pending && (
            <div role="status" className="space-y-1 break-words border-l-2 border-amber-500 pl-3 text-sm">
              <p className="font-semibold">Awaiting review</p>
              {pending.proposedContacts.businessEmail && <p>Requested email: {pending.proposedContacts.businessEmail}</p>}
              {pending.proposedContacts.businessPhone && <p>Requested phone: {pending.proposedContacts.businessPhone}</p>}
              <Button type="button" variant="outline" onClick={() => { void load(); }}>Check status</Button>
            </div>
          )}
          {!pending && (
            <form onSubmit={handleSubmit} className="space-y-4">
              {review ? (
                <div className="space-y-1 break-words text-sm">
                  <p className="font-semibold">Review your request</p>
                  {review.businessEmail && <p>New email: {review.businessEmail}</p>}
                  {review.businessPhone && <p>New phone: {review.businessPhone}</p>}
                </div>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="min-w-0 space-y-1 text-sm font-medium">
                    <span>New business email</span>
                    <Input type="email" value={email} maxLength={254} disabled={submitting} onChange={(event) => setEmail(event.target.value)} />
                  </label>
                  <label className="min-w-0 space-y-1 text-sm font-medium">
                    <span>New business phone</span>
                    <Input type="tel" value={phone} maxLength={24} disabled={submitting} onChange={(event) => setPhone(event.target.value)} />
                  </label>
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                {review && <Button type="button" variant="outline" onClick={() => setReview(null)}>Edit request</Button>}
                <Button type="submit" disabled={!changed || submitting}>
                  {submitting ? "Submitting..." : review ? "Submit for review" : "Review changes"}
                </Button>
              </div>
            </form>
          )}
          {!!ready.requests.length && (
            <div>
              <h3 className="mb-2 font-semibold">Recent requests</h3>
              <ul className="divide-y divide-zinc-200 text-sm">
                {ready.requests.map((row) => (
                  <li key={row.id} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-2">
                    <time dateTime={row.createdAt}>{new Intl.DateTimeFormat("en-ZM", {
                      dateStyle: "medium", timeZone: "Africa/Lusaka",
                    }).format(new Date(row.createdAt))}</time>
                    <span>{statuses[row.status]}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
}
