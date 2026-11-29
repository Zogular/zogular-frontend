"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError } from "@/services/api";
import {
  getBuyerOrderIssueStatus, submitBuyerOrderIssue,
  type BuyerOrderIssue, type BuyerOrderIssueInput, type BuyerOrderIssueScope,
} from "@/services/buyer-order-issues";

type State =
  | { kind: "loading" | "submitting" }
  | { kind: "ready"; issue: BuyerOrderIssue | null }
  | { kind: "unavailable" | "read-failed" | "uncertain" };

function observedStatus(pendingLines: Set<string>, orderItemId: string, issue: BuyerOrderIssue | null): State {
  if (!pendingLines.has(orderItemId)) return { kind: "ready", issue };
  if (!issue || issue.closedAt) return { kind: "uncertain" };
  pendingLines.delete(orderItemId);
  return { kind: "ready", issue };
}

export function useBuyerOrderIssue({ orderId, orderItemId }: BuyerOrderIssueScope, pendingLines: Set<string>) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const active = useRef<AbortController | null>(null);

  function finish(controller: AbortController, result: State) {
    if (controller.signal.aborted || controller !== active.current) return;
    active.current = null;
    setState(result);
  }

  async function check() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState({ kind: "loading" });
    try {
      const issue = await getBuyerOrderIssueStatus({ orderId, orderItemId }, controller.signal);
      if (!controller.signal.aborted) finish(controller, observedStatus(pendingLines, orderItemId, issue));
    } catch (error) {
      const unavailable = error instanceof ApiError && [401, 403, 404].includes(error.status);
      finish(controller, { kind: unavailable ? "unavailable" : pendingLines.has(orderItemId) ? "uncertain" : "read-failed" });
    }
  }

  async function submit(input: BuyerOrderIssueInput) {
    if (active.current || pendingLines.has(orderItemId) || state.kind !== "ready" || (state.issue && !state.issue.closedAt)) return;
    const controller = new AbortController();
    active.current = controller;
    pendingLines.add(orderItemId);
    setState({ kind: "submitting" });
    try {
      const issue = await submitBuyerOrderIssue({ orderId, orderItemId }, input, controller.signal);
      if (!controller.signal.aborted) pendingLines.delete(orderItemId);
      finish(controller, { kind: "ready", issue: { ...issue, closedAt: null } });
    } catch (error) {
      const unavailable = error instanceof ApiError && [401, 403, 404].includes(error.status);
      finish(controller, { kind: unavailable ? "unavailable" : "uncertain" });
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    void getBuyerOrderIssueStatus({ orderId, orderItemId }, controller.signal).then(
      issue => { if (!controller.signal.aborted) finish(controller, observedStatus(pendingLines, orderItemId, issue)); },
      error => finish(controller, { kind: error instanceof ApiError && [401, 403, 404].includes(error.status)
        ? "unavailable" : pendingLines.has(orderItemId) ? "uncertain" : "read-failed" }),
    );
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [orderId, orderItemId, pendingLines]);

  return { state, check, submit };
}
