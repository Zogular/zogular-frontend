"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, isCsrfError } from "@/services/api";
import { getAuthSessionSnapshot } from "@/services/auth-session";
import {
  sellerContactRequestsApi,
  type SellerContactRequest,
  type SellerContactRequestInput,
  type SellerContactRequestPage,
} from "@/services/seller-contact-requests";

type State =
  | { kind: "loading" }
  | { kind: "ready"; page: SellerContactRequestPage }
  | { kind: "unavailable" | "denied" | "signedOut" | "readError" }
  | { kind: "checkOutcome"; message: string };

type UnconfirmedRequest = {
  input: SellerContactRequestInput;
  approvedContacts: SellerContactRequestPage["approvedContacts"];
  previousIds: Set<string>;
};

function matchesUnconfirmed(row: SellerContactRequest, pending: UnconfirmedRequest) {
  return !pending.previousIds.has(row.id) &&
    row.baseContacts.businessEmail === pending.approvedContacts.businessEmail &&
    row.baseContacts.businessPhone === pending.approvedContacts.businessPhone &&
    row.proposedContacts.businessEmail === (pending.input.businessEmail ?? null) &&
    row.proposedContacts.businessPhone === (pending.input.businessPhone ?? null);
}

export function useSellerContactRequests(session: string) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [submitting, setSubmitting] = useState(false);
  const reading = useRef<AbortController | null>(null);
  const write = useRef<object | null>(null);
  const unconfirmed = useRef<UnconfirmedRequest | null>(null);

  const load = useCallback(async () => {
    if (!session || getAuthSessionSnapshot() !== session || write.current) return;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    setState({ kind: "loading" });
    try {
      const page = await sellerContactRequestsApi.list(1, controller.signal);
      if (controller.signal.aborted || getAuthSessionSnapshot() !== session) return;
      const pending = unconfirmed.current;
      if (pending && !page.requests.some((row) => matchesUnconfirmed(row, pending))) {
        setState({
          kind: "checkOutcome",
          message: "Your request has not appeared yet. Check again before sending anything. If it still does not appear, contact support.",
        });
        return;
      }
      unconfirmed.current = null;
      setState({ kind: "ready", page });
    } catch (error) {
      if (controller.signal.aborted || getAuthSessionSnapshot() !== session) return;
      const status = error instanceof ApiError ? error.status : null;
      setState({ kind: status === 404 ? "unavailable" : status === 401 ? "signedOut" : status === 403 ? "denied" : "readError" });
    } finally {
      if (reading.current === controller) reading.current = null;
    }
  }, [session]);

  useEffect(() => {
    // Defer the first load so Strict Mode cleanup can invalidate its owned request.
    let active = true;
    void Promise.resolve().then(() => { if (active) void load(); });
    return () => {
      active = false;
      reading.current?.abort();
      write.current = null;
    };
  }, [load]);

  async function submit(input: SellerContactRequestInput) {
    if (!session || getAuthSessionSnapshot() !== session || write.current || unconfirmed.current || state.kind !== "ready" ||
        state.page.applicationVersion !== input.expectedApplicationVersion ||
        state.page.requests.some(({ status }) => status === "PENDING")) return false;

    const token = {};
    write.current = token;
    const isCurrent = () => write.current === token && getAuthSessionSnapshot() === session;
    setSubmitting(true);
    try {
      const result = await sellerContactRequestsApi.submit(input);
      if (!isCurrent()) return false;
      setState({ kind: "ready", page: {
        ...state.page,
        approvedContacts: result.approvedContacts,
        requests: [result.request, ...state.page.requests].slice(0, state.page.pagination.limit),
      } });
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      const status = error instanceof ApiError ? error.status : null;
      if (status === 401) setState({ kind: "signedOut" });
      else if (isCsrfError(error)) setState({
        kind: "checkOutcome",
        message: "We could not verify that request. Check your requests before submitting again.",
      });
      else if (status === 403) setState({ kind: "denied" });
      else if (status === 404) setState({ kind: "unavailable" });
      else {
        const knownRejection = status === 409 || status === 400 || status === 422;
        if (!knownRejection) unconfirmed.current = {
          input,
          approvedContacts: state.page.approvedContacts,
          previousIds: new Set(state.page.requests.map(({ id }) => id)),
        };
        setState({
          kind: "checkOutcome",
          message: status === 409
            ? "Your contact information or requests changed. Check the latest details before trying again."
            : knownRejection
              ? "Your request was not accepted. Check the latest details before trying again."
              : "We could not confirm whether your request was submitted. Check your requests before trying again.",
        });
      }
      return false;
    } finally {
      if (write.current === token) {
        write.current = null;
        if (getAuthSessionSnapshot() === session) setSubmitting(false);
      }
    }
  }

  return { state, load, submit, submitting };
}
