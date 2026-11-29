"use client";

import { useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { MessageSquareWarning } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useBuyerOrderIssue } from "@/features/buyer-orders/hooks/use-buyer-order-issue";
import { buyerOrderIssueInputSchema } from "@/services/buyer-order-issues";
import type { InvoiceItem } from "@/types/order";

const fieldClass = "min-w-0 w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-base text-zinc-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700";

function IssueEditor({ orderId, orderItemId, pendingLines, setWriting }: {
  orderId: string; orderItemId: string; pendingLines: Set<string>; setWriting: (value: boolean) => void;
}) {
  const { state, check, submit } = useBuyerOrderIssue({ orderId, orderItemId }, pendingLines);
  const [validationError, setValidationError] = useState(false);
  const writing = useRef(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writing.current) return;
    const values = new FormData(event.currentTarget);
    const parsed = buyerOrderIssueInputSchema.safeParse({ basis: values.get("basis"), details: values.get("details") });
    setValidationError(!parsed.success);
    if (!parsed.success) return;

    writing.current = true;
    setWriting(true);
    try { await submit(parsed.data); } finally { writing.current = false; setWriting(false); }
  }

  if (state.kind === "loading" || state.kind === "submitting") return (
    <p role="status" className="text-zinc-700">{state.kind === "loading" ? "Checking issue status..." : "Sending your report..."}</p>
  );
  if (state.kind === "unavailable") return (
    <p role="alert" className="text-zinc-700">Online reporting isn&apos;t available for this item. <Link className="font-semibold underline" href="/help">Contact support</Link>.</p>
  );
  if (state.kind === "uncertain" || state.kind === "read-failed") return (
    <div className="space-y-3">
      <p role="alert" className="text-zinc-700">{state.kind === "uncertain"
        ? "We couldn't confirm your submission. Check its status or contact support."
        : "We couldn't check your issue status. Please try again."}</p>
      <Button type="button" variant="outline" onClick={() => void check()}>Check issue status</Button>
      {state.kind === "uncertain" && <Link className="ml-3 font-semibold underline" href="/help">Contact support</Link>}
    </div>
  );
  if (state.kind !== "ready") return null;
  if (state.issue && !state.issue.closedAt) return (
    <p role="status" className="font-medium text-emerald-800">A report is open for this item.</p>
  );

  return (
    <form className="grid min-w-0 gap-4" onSubmit={handleSubmit}>
      {state.issue && <p role="status" className="text-zinc-700">The previous report is closed.</p>}
      <label className="grid gap-1 font-medium">
        Reason
        <select className={fieldClass} name="basis" defaultValue="" required>
          <option value="" disabled>Choose a reason</option>
          <option value="ORDER_PROBLEM">Problem with the item</option>
          <option value="ONLINE_CANCELLATION">Cancellation question</option>
          <option value="VOLUNTARY_RETURN">Return request</option>
        </select>
      </label>
      <label className="grid gap-1 font-medium">
        What happened?
        <textarea className={`${fieldClass} min-h-24 resize-y`} name="details" rows={4} maxLength={2000} required />
      </label>
      {validationError && <p role="alert" className="text-sm font-medium text-red-700">Choose a reason and add a short description.</p>}
      <Button type="submit" className="min-h-11 justify-self-start">Send report</Button>
    </form>
  );
}

export function BuyerOrderIssueDialog({ orderId, items }: { orderId: string; items: InvoiceItem[] }) {
  const [open, setOpen] = useState(false);
  const [writing, setWriting] = useState(false);
  const [choice, setChoice] = useState("");
  const [pendingLines] = useState(() => new Set<string>());
  const lines = items.flatMap(item => item.orderItemId ? [{ id: item.orderItemId, name: item.name }] : []);
  const chosen = lines.find(line => line.id === choice);

  if (lines.length === 0) return null;
  return (
    <Dialog open={open} onOpenChange={next => {
      if (writing) return;
      setOpen(next);
      setChoice(next && lines.length === 1 ? lines[0].id : "");
    }}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" className="min-h-11 max-w-full whitespace-normal">
          <MessageSquareWarning aria-hidden="true" /> Report an issue
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] min-w-0 overflow-y-auto gap-4 p-4 sm:p-6" showCloseButton={!writing}>
        <DialogHeader className="pr-8">
          <DialogTitle>Report an issue</DialogTitle>
          <DialogDescription>Tell us what happened with an item in this order.</DialogDescription>
        </DialogHeader>
        {lines.length > 1 && (
          <label className="grid min-w-0 gap-1 font-medium">
            Order item
            <select className={fieldClass} value={choice} onChange={event => setChoice(event.currentTarget.value)} disabled={writing}>
              <option value="">Choose an item</option>
              {lines.map((line, index) => <option key={line.id} value={line.id}>{index + 1}. {line.name}</option>)}
            </select>
          </label>
        )}
        {open && chosen && <IssueEditor key={chosen.id} orderId={orderId} orderItemId={chosen.id} pendingLines={pendingLines} setWriting={setWriting} />}
      </DialogContent>
    </Dialog>
  );
}
