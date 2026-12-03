"use client";

import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/services/api";
import { readContactReviewRequest } from "@/services/admin/seller-contact-review-actions";
import { ContactReviewDetail } from "./ContactReviewDetail";
import { useContactReviewDecision } from "./useContactReviewDecision";

type State =
  | { kind: "loading" }
  | { kind: "ready"; request: Awaited<ReturnType<typeof readContactReviewRequest>> }
  | { kind: "denied" | "signedOut" | "unavailable" };

export function ContactReviewRecord({ id, back }: { id: string; back: string }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const { outcome, saving, submit } = useContactReviewDecision();

  useEffect(() => {
    let pending: AbortController | undefined;

    function load() {
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      void readContactReviewRequest(id, controller.signal).then(
        (request) => { if (!controller.signal.aborted) setState({ kind: "ready", request }); },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          const status = error instanceof ApiError ? error.status : null;
          setState({ kind: status === 401 ? "signedOut" : status === 403 || status === 404 ? "denied" : "unavailable" });
        },
      );
    }

    function hide() {
      pending?.abort();
      // Drop the protected fields before the browser can retain the document in history.
      flushSync(() => setState({ kind: "loading" }));
    }

    function visibilityChanged() {
      if (document.visibilityState === "hidden") hide();
      else load();
    }

    function restore(event: PageTransitionEvent) {
      if (event.persisted && document.visibilityState === "visible") load();
    }

    document.addEventListener("visibilitychange", visibilityChanged);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", restore);
    if (document.visibilityState === "visible") load();
    return () => {
      pending?.abort();
      document.removeEventListener("visibilitychange", visibilityChanged);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", restore);
    };
  }, [id, attempt]);

  if (state.kind === "ready") return (
    <ContactReviewDetail request={state.request} back={back} outcome={outcome} saving={saving}
      onDecision={(decision) => submit(state.request, decision)} />
  );
  return (
    <section className="space-y-3">
      <h1 className="text-2xl font-bold">Business Contact Request</h1>
      {state.kind === "loading" ? <p role="status">Loading request...</p> : (
        <p role="alert">{state.kind === "unavailable"
          ? "The request could not be loaded."
          : "Your access to this request could not be verified."}</p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Link href={state.kind === "signedOut" ? "/admin/login" : back} prefetch={false} className="underline">
          {state.kind === "signedOut" ? "Sign in" : "Back to requests"}
        </Link>
        {state.kind === "unavailable" && (
          <Button type="button" variant="outline" onClick={() => {
            setState({ kind: "loading" });
            setAttempt((value) => value + 1);
          }}>Try again</Button>
        )}
      </div>
    </section>
  );
}
