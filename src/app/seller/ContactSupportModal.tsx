"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useSearchParams } from "next/navigation";
import { X, Mail, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { BRAND } from "@/config/brand";
import { supportApi, TicketCategory, TicketPriority } from "@/services/support";
import { getAuthSessionSnapshot, getStoredAuthUser, subscribeToAuthSession } from "@/services/auth-session";
import { useSellerApplication } from "@/components/seller/SellerApplicationContext";
import { hasSellerCapability } from "@/services/vendor-application";
import { sellerOrdersApi } from "@/services/seller-orders";
import { parseRefundSupportContext, verifiedRefundSupportDraft, type RefundSupportDraft } from "@/features/seller-support/lib/refund-support-context";

interface ContactSupportModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (ticketId: string) => void;
  initialDraft?: RefundSupportDraft;
  isContextCurrent?: () => boolean;
  returnFocusTo?: HTMLElement;
  onCheckTickets: () => void;
  onUnconfirmed: () => void;
}

export function ContactSupportModal({
  isOpen, ...props
}: ContactSupportModalProps) {
  const session = useSyncExternalStore(subscribeToAuthSession, getAuthSessionSnapshot, () => "");
  useSearchParams(); // Route changes retire contextual text before it can be reused.
  const validContext = props.isContextCurrent?.() ?? true;
  const { onClose } = props;
  useEffect(() => {
    if (isOpen && !validContext) onClose();
  }, [isOpen, validContext, onClose]);
  // Conditional child mounting destroys unsent text on dismissal and account changes.
  return isOpen && validContext ? <SupportDraft key={session} {...props} session={session} /> : null;
}

function SupportDraft({
  onClose,
  onSuccess,
  initialDraft,
  isContextCurrent,
  returnFocusTo,
  onCheckTickets,
  onUnconfirmed,
  session,
}: Omit<ContactSupportModalProps, "isOpen"> & { session: string }) {
  const [subject, setSubject] = useState(initialDraft?.subject ?? "");
  const [category, setCategory] = useState<TicketCategory>(initialDraft?.category ?? "general");
  const [priority, setPriority] = useState<TicketPriority>("medium");
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const attemptedWithoutReceipt = useRef(false);
  const requestScope = useRef<AbortController | null>(null);
  const supportEmail = BRAND.supportEmail;
  const mounted = useRef(false);
  const pending = useRef(false);
  const [opener] = useState(() => returnFocusTo ?? (typeof document !== "undefined" ? document.activeElement : null));
  // Retire before passive effects: a delayed CSRF prerequisite must not dispatch a retired draft.
  useLayoutEffect(() => {
    const controller = new AbortController();
    requestScope.current = controller;
    mounted.current = true;
    const unsubscribe = subscribeToAuthSession(() => {
      if (session !== getAuthSessionSnapshot()) controller.abort();
    });
    return () => {
      mounted.current = false;
      controller.abort();
      if (requestScope.current === controller) requestScope.current = null;
      unsubscribe();
    };
  }, [session]);
  const current = () => mounted.current && session !== "" && session === getAuthSessionSnapshot() && (isContextCurrent?.() ?? true);

  const resetForm = () => {
    setSubject("");
    setCategory("general");
    setPriority("medium");
    setMessage("");
    setError(null);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending.current || attemptedWithoutReceipt.current) return;
    if (!current()) { onClose(); return; }
    const controller = requestScope.current;
    if (!controller || controller.signal.aborted) { onClose(); return; }

    if (!subject.trim() || !message.trim()) {
      setError("Please add a subject and message before submitting.");
      return;
    }

    try {
      pending.current = true;
      setLoading(true);
      setError(null);
      const ticket = await supportApi.createTicket(
        subject.trim(),
        category,
        priority,
        message.trim(),
        controller.signal,
      );

      if (!current()) return;
      resetForm();
      onSuccess?.(ticket.id);
      onClose();
    } catch {
      attemptedWithoutReceipt.current = true;
      if (current()) {
        onUnconfirmed();
        setUnconfirmed(true);
        setError("We could not confirm that your ticket was created. Check your tickets before sending another request.");
      }
    } finally {
      pending.current = false;
      if (current()) setLoading(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next && !pending.current) onClose(); }}>
      <DialogContent showCloseButton={false}
        onEscapeKeyDown={(event) => { if (pending.current) event.preventDefault(); }}
        onInteractOutside={(event) => { if (pending.current) event.preventDefault(); }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (opener instanceof HTMLElement && opener.isConnected && !(opener instanceof HTMLButtonElement && opener.disabled)) opener.focus();
          else document.getElementById("seller-support-heading")?.focus();
        }}
        className="flex max-h-[90vh] w-[calc(100%-2rem)] max-w-lg flex-col gap-0 overflow-hidden rounded-3xl bg-white p-6 shadow-2xl sm:max-w-lg">
        <div className="absolute right-4 top-4">
          <Button
            aria-label="Close support contact modal"
            variant="ghost"
            size="icon"
            onClick={onClose}
            disabled={loading}
            className="h-8 w-8 rounded-full text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <DialogTitle className="mb-1 text-xl font-black text-zinc-900">
          Create Support Ticket
        </DialogTitle>
        <DialogDescription className="mb-6 text-xs font-medium text-zinc-500">
          Open a support ticket here so the operations team can review it in-app.
        </DialogDescription>

        {error ? (
          <div role="alert" className="mb-6 flex items-start gap-3 rounded-2xl border border-red-200 bg-red-50 p-4">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-500" />
            <p className="text-sm font-bold leading-tight text-red-900">{error}</p>
          </div>
        ) : null}

        <form onSubmit={handleSubmit} className="flex-1 space-y-4 overflow-y-auto pr-2">
          <div>
            <label htmlFor="support-subject" className="mb-1.5 block text-xs font-black uppercase tracking-wider text-zinc-500">
              Subject
            </label>
            <Input
              id="support-subject"
              value={subject}
              onChange={(event) => setSubject(event.target.value)}
              disabled={loading || unconfirmed}
              placeholder="Brief summary of the issue"
              className="h-11 rounded-xl bg-zinc-50 text-sm font-bold shadow-inner focus-visible:ring-zinc-900"
            />
          </div>

          <div className="grid grid-cols-1 gap-4 min-[375px]:grid-cols-2">
            <div>
              <label htmlFor="support-category" className="mb-1.5 block text-xs font-black uppercase tracking-wider text-zinc-500">
                Category
              </label>
              <select
                id="support-category"
                value={category}
                onChange={(event) =>
                  setCategory(event.target.value as TicketCategory)
                }
                disabled={loading || unconfirmed}
                className="h-11 w-full appearance-none rounded-xl border border-zinc-200 bg-zinc-50 px-4 text-sm font-bold shadow-inner outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-900"
              >
                <option value="general">General</option>
                <option value="order">Order Issue</option>
                <option value="payout">Payout</option>
                <option value="inventory">Inventory</option>
                <option value="tech">Technical</option>
                <option value="account">Account</option>
              </select>
            </div>

            <div>
              <label htmlFor="support-priority" className="mb-1.5 block text-xs font-black uppercase tracking-wider text-zinc-500">
                Priority
              </label>
              <select
                id="support-priority"
                value={priority}
                onChange={(event) =>
                  setPriority(event.target.value as TicketPriority)
                }
                disabled={loading || unconfirmed}
                className="h-11 w-full appearance-none rounded-xl border border-zinc-200 bg-zinc-50 px-4 text-sm font-bold shadow-inner outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-900"
              >
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="urgent">Urgent</option>
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="support-message" className="mb-1.5 block text-xs font-black uppercase tracking-wider text-zinc-500">
              Message
            </label>
            <textarea
              id="support-message"
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              disabled={loading || unconfirmed}
              placeholder="Please provide details about your issue..."
              className="h-32 w-full resize-none rounded-xl border border-zinc-200 bg-zinc-50 p-3 text-sm font-medium shadow-inner outline-none focus-visible:ring-2 focus-visible:ring-zinc-900"
            />
          </div>

          {unconfirmed ? <Button type="button" onClick={onCheckTickets} className="h-11 w-full rounded-xl bg-zinc-900 font-bold text-white">
            Check tickets
          </Button> : null}
          <Button
            type="submit"
            disabled={loading || unconfirmed}
            className="h-11 w-full rounded-xl bg-zinc-900 font-bold text-white shadow-md hover:bg-zinc-800 transition-all active:scale-95"
          >
            {loading ? "Creating Ticket..." : "Submit Ticket"}
          </Button>
        </form>

        {supportEmail ? (
          <div className="mt-6 flex items-center justify-between border-t border-zinc-100 pt-5">
            <span className="text-[10px] font-black uppercase tracking-wider text-zinc-400">
              Email fallback
            </span>
            <a
              href={`mailto:${supportEmail}`}
              className="flex items-center text-xs font-bold text-zinc-500 transition-colors hover:text-zinc-900"
            >
              <Mail className="mr-1.5 h-3.5 w-3.5" /> {supportEmail}
            </a>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** Session/query keys retire all contextual drafts before a new seller or order can reuse them. */
export function RefundSupportContext({ onDraftReady, draftBlocked = false }: {
  onDraftReady: (draft: RefundSupportDraft, current: () => boolean, opener?: HTMLElement) => void; draftBlocked?: boolean;
}) {
  const query = useSearchParams().toString();
  const session = useSyncExternalStore(subscribeToAuthSession, getAuthSessionSnapshot, () => "");
  const { application, status } = useSellerApplication();
  const context = parseRefundSupportContext(query);
  if (context.kind === "none") return null;
  const user = getStoredAuthUser();
  const authorized = Boolean(session && user?.role === "seller" && user.id && application?.userId === user.id && hasSellerCapability(status, "canReceiveOrders"));
  return <RefundContextDraft key={`${session}:${application?.id}:${status}:${query}`} query={query}
    session={session} orderId={context.kind === "order" && authorized ? context.orderId : null} onDraftReady={onDraftReady} draftBlocked={draftBlocked} />;
}

function RefundContextDraft({ query, session, orderId, onDraftReady, draftBlocked }: {
  query: string; session: string; orderId: string | null;
  onDraftReady: (draft: RefundSupportDraft, current: () => boolean, opener?: HTMLElement) => void;
  draftBlocked: boolean;
}) {
  const [phase, setPhase] = useState<"checking" | "ready" | "unavailable">("checking");
  const [draft, setDraft] = useState<RefundSupportDraft | null>(null);
  const mounted = useRef(false);
  const sequence = useRef(0);
  const current = useCallback(() => mounted.current && session === getAuthSessionSnapshot() &&
    new URLSearchParams(window.location.search).toString() === query, [session, query]);
  const verify = useCallback(async (openDraft: boolean, opener?: HTMLElement) => {
    const request = ++sequence.current;
    setDraft(null);
    setPhase("checking");
    try {
      if (!orderId || !current()) throw new Error("Context unavailable");
      const order = await sellerOrdersApi.fetchById(orderId);
      if (!current() || request !== sequence.current) return;
      const next = verifiedRefundSupportDraft(orderId, order);
      if (!next) throw new Error("Context unavailable");
      setDraft(next);
      setPhase("ready");
      if (openDraft) onDraftReady(next, current, opener);
    } catch {
      if (current() && request === sequence.current) setPhase("unavailable");
    }
  }, [current, orderId, onDraftReady]);
  useEffect(() => {
    mounted.current = true;
    void verify(false);
    return () => { mounted.current = false; sequence.current += 1; };
  }, [verify]);
  return (
    <section aria-label="Order support request" className="min-w-0 space-y-3 border-l-2 border-zinc-300 pl-4">
      <p role="status" className="break-words text-sm text-zinc-700">
        {phase === "checking" ? "Checking the order for your support request..." : phase === "ready" && draft
          ? draft.subject : "We could not confirm this order. Check it again or use Contact Support to start a normal request."}
      </p>
      <Button variant="outline" disabled={phase === "checking" || !orderId || (phase === "ready" && draftBlocked)} onClick={(event) => void verify(phase === "ready", event.currentTarget)}>
        {phase === "ready" ? "Start order support request" : "Check order again"}
      </Button>
    </section>
  );
}
