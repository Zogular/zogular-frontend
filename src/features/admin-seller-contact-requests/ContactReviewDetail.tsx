"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { contactReviewLabels, formatContactReviewDate } from "./contact-review-presentation";
import type { ContactDecision, ContactDecisionOutcome, ContactReviewRecordData } from "./useContactReviewDecision";

export function ContactReviewDetail({ request, back, outcome, saving, onDecision }: {
  request: ContactReviewRecordData;
  back: string;
  outcome: ContactDecisionOutcome | null;
  saving: boolean;
  onDecision: (decision: ContactDecision) => Promise<void>;
}) {
  const [decision, setDecision] = useState<ContactDecision | null>(null);
  const sourceButton = useRef<HTMLButtonElement | null>(null);
  const cancelButton = useRef<HTMLButtonElement | null>(null);
  const feedback = useRef<HTMLDivElement | null>(null);

  async function submit() {
    if (!decision || saving) return;
    await onDecision(decision);
    setDecision(null);
  }

  if (outcome === "denied" || outcome === "signedOut") {
    return (
      <section className="space-y-4">
        <h1 className="text-2xl font-bold">Business Contact Request</h1>
        <p role="alert">Your access to this request could not be verified.</p>
        <Link href={outcome === "signedOut" ? "/admin/login" : back} className="underline">
          {outcome === "signedOut" ? "Sign in" : "Back to requests"}
        </Link>
      </section>
    );
  }

  const status = outcome === "approved" ? "APPROVED" : outcome === "rejected" ? "REJECTED" : request.status;
  const actions = request.status === "PENDING" && !outcome && !saving;
  return (
    <section className="min-w-0 space-y-5">
      <Link href={back} prefetch={false} className="text-sm underline">Back to requests</Link>
      <div>
        <h1 className="text-2xl font-bold">Business Contact Request</h1>
        <p className="mt-1 text-sm">
          <span className="font-medium">{contactReviewLabels[status]}</span> · <time dateTime={request.createdAt}>{formatContactReviewDate(request.createdAt)}</time>
        </p>
      </div>
      <dl className="grid gap-4 border-y py-4 text-sm sm:grid-cols-2">
        {([
          ["Business email", request.baseContacts.businessEmail, request.proposedContacts.businessEmail],
          ["Business phone", request.baseContacts.businessPhone, request.proposedContacts.businessPhone],
        ] as const).map(([label, base, proposed]) => (
          <div key={label} className="min-w-0 break-words">
            <dt className="mb-2 font-semibold">{label}</dt>
            <dd>At submission: {base || "Not provided"}</dd>
            <dd>Proposed: {proposed === null ? "No change requested" : proposed}</dd>
          </div>
        ))}
      </dl>
      {request.isStale && status === "PENDING" && (
        <p className="text-sm">The business contact information changed after this request was submitted. It can no longer be approved.</p>
      )}
      <div tabIndex={-1} ref={feedback}>
        {saving && <p role="status" className="text-sm">Saving the decision...</p>}
        {(outcome === "refresh" || outcome === "unknown") && (
          <div role="alert" className="space-y-2 text-sm">
            <p>{outcome === "unknown"
              ? "We could not confirm whether the decision was saved. Check the current request before deciding again."
              : "The request could not be reviewed from this view. Check the current details before deciding again."}</p>
            <Button variant="outline" type="button" onClick={() => window.location.reload()}>Check current request</Button>
          </div>
        )}
        {(outcome === "approved" || outcome === "rejected") && (
          <p role="status" className="text-sm">{outcome === "approved" ? "Contact change approved." : "Contact change rejected."}</p>
        )}
      </div>
      {actions && <div className="flex flex-wrap gap-2">
        {request.canApprove && <Button type="button" onClick={(event) => {
          sourceButton.current = event.currentTarget;
          setDecision("APPROVED");
        }}>Approve change</Button>}
        <Button type="button" variant="outline" onClick={(event) => {
          sourceButton.current = event.currentTarget;
          setDecision("REJECTED");
        }}>{request.isStale ? "Reject outdated request" : "Reject request"}</Button>
      </div>}
      <Dialog open={decision !== null} onOpenChange={(open) => { if (!open && !saving) setDecision(null); }}>
        <DialogContent
          onOpenAutoFocus={(event) => { event.preventDefault(); cancelButton.current?.focus(); }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (sourceButton.current?.isConnected) sourceButton.current.focus();
            else feedback.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{decision === "APPROVED" ? "Approve contact change?" : "Reject contact request?"}</DialogTitle>
            <DialogDescription>{decision === "APPROVED"
              ? "The proposed values will become the approved business contact details."
              : "The current approved contact details will stay unchanged."}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button ref={cancelButton} type="button" variant="outline" disabled={saving} onClick={() => setDecision(null)}>Back</Button>
            <Button type="button" disabled={saving} onClick={() => { void submit(); }}>
              {saving ? "Saving..." : decision === "APPROVED" ? "Confirm approval" : "Confirm rejection"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
