"use client";

import { useEffect, useRef, useState } from "react";
import { Ban, CheckCheck, Ellipsis, MessageSquareWarning, ShieldAlert, ShieldCheck } from "lucide-react";
import { ActionMenu, ActionMenuContent, ActionMenuItem, ActionMenuTrigger } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { toVendorApplicationAdminActions, type VendorApplicationAdminAction } from "../types/admin-seller.types";
import type { SellerReviewCapabilities } from "../types/seller-review.types";

const ACTION_UI: Record<VendorApplicationAdminAction, { label: string; icon: React.ComponentType<{ className?: string }>; className: string }> = {
  "approve-approved": { label: "Approve seller", icon: CheckCheck, className: "bg-[var(--admin-canopy)] text-white hover:bg-[var(--admin-canopy-deep)]" },
  "approve-provisional": { label: "Grant provisional access", icon: ShieldCheck, className: "border-[color:rgba(7,91,54,0.26)] bg-[color:rgba(7,91,54,0.07)] text-[var(--admin-canopy)] hover:bg-[color:rgba(7,91,54,0.12)]" },
  "needs-info": { label: "Request information", icon: MessageSquareWarning, className: "border-[color:rgba(217,106,31,0.3)] bg-[color:rgba(217,106,31,0.08)] text-[var(--admin-ember)] hover:bg-[color:rgba(217,106,31,0.14)]" },
  reject: { label: "Reject application", icon: Ban, className: "border-[color:rgba(184,59,50,0.3)] bg-[color:rgba(184,59,50,0.07)] text-[var(--admin-escalation)] hover:bg-[color:rgba(184,59,50,0.12)]" },
  restrict: { label: "Restrict seller", icon: ShieldAlert, className: "border-[color:rgba(217,106,31,0.3)] bg-[color:rgba(217,106,31,0.08)] text-[var(--admin-ember)] hover:bg-[color:rgba(217,106,31,0.14)]" },
  suspend: { label: "Suspend seller", icon: Ban, className: "border-[color:rgba(184,59,50,0.3)] bg-[color:rgba(184,59,50,0.07)] text-[var(--admin-escalation)] hover:bg-[color:rgba(184,59,50,0.12)]" },
};

type OpenReviewAction = (action: VendorApplicationAdminAction, triggerElement?: HTMLElement) => void;

function MoreReviewActions({ actions, disabled, onAction }: {
  actions: VendorApplicationAdminAction[];
  disabled: boolean;
  onAction: OpenReviewAction;
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreTrigger = useRef<HTMLButtonElement>(null);
  const handingOffToDecision = useRef(false);

  useEffect(() => {
    // The compact trigger is hidden at Tailwind's xl breakpoint, but its portal is not a descendant.
    const desktop = window.matchMedia("(min-width: 80rem)");
    const closeOnDesktop = (event: MediaQueryListEvent) => { if (event.matches) setMoreOpen(false); };
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, []);

  return (
    <ActionMenu open={moreOpen} onOpenChange={setMoreOpen}>
      <ActionMenuTrigger asChild>
        <Button ref={moreTrigger} type="button" variant="outline" disabled={disabled} aria-label="More review actions" className="min-h-11 rounded-xl text-xs">
          <Ellipsis aria-hidden="true" />More
        </Button>
      </ActionMenuTrigger>
      <ActionMenuContent side="top" aria-label="More review actions"
        className="w-56 max-w-[var(--radix-popover-content-available-width)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto xl:hidden"
        onCloseAutoFocus={(event) => {
          // The decision dialog takes focus and returns it to More when dismissed.
          if (handingOffToDecision.current) event.preventDefault();
          handingOffToDecision.current = false;
        }}>
        {actions.map((action) => {
          const { icon: Icon, label } = ACTION_UI[action];
          return (
            <ActionMenuItem key={action} disabled={disabled} className="min-h-11" onClick={() => {
              handingOffToDecision.current = true;
              setMoreOpen(false);
              onAction(action, moreTrigger.current ?? undefined);
            }}>
              <Icon className="size-4 shrink-0" aria-hidden="true" />{label}
            </ActionMenuItem>
          );
        })}
      </ActionMenuContent>
    </ActionMenu>
  );
}

export function SellerActionPanel({ capabilities, disabled, compact = false, onAction }: { capabilities: SellerReviewCapabilities; disabled: boolean; compact?: boolean; onAction: OpenReviewAction }) {
  const actions = toVendorApplicationAdminActions(capabilities.availableActions);
  const [primary, ...secondary] = actions;

  if (compact && !primary) return null;

  function actionButton(action: VendorApplicationAdminAction) {
    const { label, icon: Icon, className } = ACTION_UI[action];
    return (
      <Button key={action} type="button" variant={action === "approve-approved" ? "default" : "outline"} disabled={disabled}
        onClick={(event) => onAction(action, event.currentTarget)} data-action={action}
        className={`min-h-11 justify-start rounded-xl text-xs font-semibold ${compact ? "h-auto min-w-0 whitespace-normal text-left" : ""} ${className}`}>
        <Icon className="size-4" />{label}
      </Button>
    );
  }

  return (
    <section className={`rounded-2xl border border-[color:rgba(184,135,70,0.34)] bg-[var(--admin-surface-cream)] shadow-[0_14px_32px_rgba(6,59,41,0.09)] ${compact ? "p-2" : "p-4"}`} aria-label="Seller review actions">
      <h2 className={compact ? "sr-only" : "text-sm font-semibold text-[var(--admin-ink)]"}>Review actions</h2>
      <p className={compact ? "sr-only" : "mt-1 text-xs leading-5 text-[var(--admin-ink-soft)]"}>
        {capabilities.canManageStatus ? "Choose an action provided for this application." : "Your role does not include seller status changes."}
      </p>
      {compact && primary ? (
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
          {actionButton(primary)}
          {secondary.length ? (
            <MoreReviewActions actions={secondary} disabled={disabled} onAction={onAction} />
          ) : null}
        </div>
      ) : actions.length ? (
        <div className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-1">
          {actions.map(actionButton)}
        </div>
      ) : <p className="mt-3 rounded-xl bg-[var(--admin-surface-mist)] p-3 text-sm text-[var(--admin-ink-soft)]">No actions are available for the current status.</p>}
    </section>
  );
}
