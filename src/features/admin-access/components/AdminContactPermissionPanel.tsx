"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { adminAccessApi, contactReason, type ContactPolicy, type ContactRole } from "@/services/admin/access";
import { ApiError } from "@/services/api";

const labels = { INHERIT: "Use role default", ALLOW: "Allow", DENY: "Deny" } as const;
type Effect = keyof typeof labels;
type State =
  | { kind: "loading" }
  | { kind: "unavailable"; message: string }
  | { kind: "ready"; policy: ContactPolicy; saved?: boolean };

/** The parent keys this decision to the authenticated claims and selected active account. */
export function AdminContactPermissionPanel({ actorId, id, role, name, onSessionExpired }: {
  actorId: string; id: string; role: ContactRole; name: string; onSessionExpired: () => void;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [choice, setChoice] = useState<Effect>("INHERIT");
  const [reason, setReason] = useState("");
  const [confirming, confirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const request = useRef<AbortController | null>(null);
  const active = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const review = useRef<HTMLButtonElement>(null);
  const refresh = useRef<HTMLButtonElement>(null);
  const focusNext = useRef<"heading" | "back" | "review" | "refresh" | null>(null);
  useLayoutEffect(() => {
    const key = focusNext.current;
    const element = key && { heading, back, review, refresh }[key].current;
    if (element) { focusNext.current = null; element.focus(); }
  }, [state, confirming]);

  const accept = useCallback((policy: ContactPolicy, saved = false) => {
    setState({ kind: "ready", policy, saved }); setChoice(policy.effect); setReason(""); confirm(false);
  }, []);

  const read = useCallback(async (recovering = false) => {
    if (!active.current || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setState({ kind: "loading" });
    try {
      const policy = await adminAccessApi.readContactPolicy(id, role, controller.signal);
      if (!controller.signal.aborted) {
        if (recovering) focusNext.current = "heading";
        accept(policy);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else {
        if (recovering) focusNext.current = "refresh";
        setState({ kind: "unavailable", message: "Seller contact permission is unavailable." });
      }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [id, role, accept, onSessionExpired]);

  useLayoutEffect(() => {
    active.current = true;
    const invalidate = () => {
      active.current = false;
      request.current?.abort();
      request.current = null;
    };
    // The admin cookie is HttpOnly. A decision left in a background tab must not
    // resume under an account switched elsewhere without a new server identity.
    const expire = () => { invalidate(); onSessionExpired(); };
    const visibility = () => { if (document.hidden) expire(); };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", expire);
    if (document.hidden) expire(); else void read();
    return () => {
      invalidate();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", expire);
    };
  }, [read, onSessionExpired]);

  async function save() {
    const trimmed = contactReason.safeParse(reason);
    if (!active.current || request.current || !confirming || state.kind !== "ready" ||
        !state.policy.canWrite || choice === state.policy.effect || !trimmed.success) return;
    const controller = new AbortController();
    request.current = controller;
    setSaving(true);
    try {
      const result = await adminAccessApi.saveContactPolicy(actorId, state.policy, choice, trimmed.data, controller.signal);
      if (!controller.signal.aborted) { focusNext.current = "heading"; accept(result, true); }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof ApiError && error.status === 401) { onSessionExpired(); return; }
        focusNext.current = "refresh";
        confirm(false); setReason("");
        setState({ kind: "unavailable", message: error instanceof ApiError && error.status === 409
          ? "This permission changed. Refresh it before making another decision."
          : "The change could not be confirmed. Refresh the permission before deciding again." });
      }
    } finally {
      if (request.current === controller) { request.current = null; setSaving(false); }
    }
  }

  return <section aria-label="Seller contact permission" className="space-y-3 rounded-2xl border border-zinc-200 p-4 text-sm">
    <h3 ref={heading} tabIndex={-1} className="font-bold">Seller contact permission</h3>
    {state.kind === "loading" && <p role="status">Loading permission…</p>}
    {state.kind === "unavailable" && <><p role="alert">{state.message}</p>
      <Button ref={refresh} variant="outline" onClick={() => void read(true)}>Refresh permission</Button></>}
    {state.kind === "ready" && <>
      <p>Assigned rule: <strong>{labels[state.policy.effect]}</strong></p>
      <p>Effective access: <strong>{state.policy.allowed ? "Allowed" : "Denied"}</strong></p>
      {state.saved && <p role="status">Permission saved.</p>}
      {!state.policy.canWrite ? <p>This permission is read-only.</p> : confirming ? <>
        <p className="break-words">Set the seller contact rule for <strong>{name}</strong> to <strong>{labels[choice]}</strong>?</p>
        <p className="whitespace-pre-wrap break-words">Reason: {reason.trim()}</p>
        <div className="flex flex-wrap gap-2">
          <Button ref={back} variant="outline" disabled={saving} onClick={() => { focusNext.current = "review"; confirm(false); }}>Back</Button>
          <Button disabled={saving} onClick={() => void save()}>{saving ? "Saving…" : "Confirm change"}</Button>
        </div>
      </> : <>
        <label className="block">Assigned rule
          <select className="mt-1 block w-full rounded-md border p-2" value={choice}
            onChange={event => setChoice(event.target.value as Effect)}>
            {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="block">Reason (5–500 characters)
          <Textarea maxLength={500} value={reason} onChange={event => setReason(event.target.value)} />
        </label>
        <Button ref={review} disabled={choice === state.policy.effect || !contactReason.safeParse(reason).success}
          onClick={() => { focusNext.current = "back"; confirm(true); }}>Review change</Button>
      </>}
    </>}
  </section>;
}
