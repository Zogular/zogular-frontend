"use client";

import * as React from "react";
import { use } from "react";
import Link from "next/link";
import { ArrowLeft, MapPin, Printer, CheckCircle2, Clock, Truck, MessageCircle, Phone, LifeBuoy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { AccountLoadErrorState } from "@/components/account/AccountLoadErrorState";
import { BuyerOrderStatusBadge } from "@/components/account/BuyerOrderStatusBadge";
import { BRAND } from "@/config/brand";
import { getInvoiceById } from "@/services/orders";
import { getAuthSessionSnapshot } from "@/services/auth-session";
import type { AuthUser } from "@/types/auth";
import type { FulfillmentOrderStatus, Invoice } from "@/types/order";
import { SUPPORT_WHATSAPP_NUMBER, SUPPORT_CALL_NUMBER } from "@/config/support";
import { useAuthSession } from "@/hooks/use-auth-session";
import { BuyerOrderIssueDialog } from "@/features/buyer-orders/components/BuyerOrderIssueDialog";
import { isClosedOrderStatus, orderHistoryHref, parseOrderFilter } from "@/features/buyer-orders/lib/order-return-state";

const FULFILLMENT_STEPS = {
  processing: {
    label: "Processing",
    icon: Clock,
    className: "bg-amber-100 text-amber-700",
  },
  shipped: {
    label: "In Transit",
    icon: Truck,
    className: "bg-blue-100 text-blue-700",
  },
  delivered: {
    label: "Delivered",
    icon: CheckCircle2,
    className: "bg-[#009E49]/10 text-[#009E49]",
  },
} satisfies Record<FulfillmentOrderStatus, { label: string; icon: typeof Clock; className: string }>;

const FULFILLMENT_SEQUENCE: readonly FulfillmentOrderStatus[] = ["processing", "shipped", "delivered"];

type ReceiptRead = { buyer: AuthUser; orderId: string; attempt: number } &
  ({ invoice: Invoice; error?: never } | { invoice?: never; error: unknown });

function formatCurrency(value: number) {
  return `K${value.toLocaleString()}`;
}

export default function InvoicePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ status?: string | string[] }>;
}) {
  const { id } = use(params);
  const backToOrders = orderHistoryHref(parseOrderFilter(use(searchParams).status));
  const auth = useAuthSession();

  const buyer = auth.status === "authenticated" ? auth.user : null;
  const [attempt, setAttempt] = React.useState(0);
  const [read, setRead] = React.useState<ReceiptRead | null>(null);
  const currentRead = read?.buyer === buyer && read?.orderId === id && read.attempt === attempt ? read : null;
  const invoice = currentRead?.invoice;

  React.useEffect(() => {
    if (!buyer) return;
    const controller = new AbortController();
    const snapshot = getAuthSessionSnapshot();
    const isCurrent = () => !controller.signal.aborted && snapshot === getAuthSessionSnapshot();
    const scope = { buyer, orderId: id, attempt };
    void getInvoiceById(id, buyer, controller.signal).then(
      invoice => { if (isCurrent()) setRead({ ...scope, invoice }); },
      error => { if (isCurrent()) setRead({ ...scope, error }); },
    );
    return () => controller.abort();
  }, [buyer, id, attempt]);

  if (!currentRead) {
    return <div className="py-16 text-center text-sm font-medium text-zinc-500">Loading invoice details...</div>;
  }

  if (!invoice) {
    return (
      <AccountLoadErrorState
        error={currentRead.error}
        resource="order"
        onRetry={() => setAttempt(value => value + 1)}
        secondaryAction={{ href: backToOrders, label: "Back to Orders" }}
      />
    );
  }

  const isClosed = isClosedOrderStatus(invoice.status);
  const whatsappLink = SUPPORT_WHATSAPP_NUMBER
    ? `https://wa.me/${SUPPORT_WHATSAPP_NUMBER.replace(/\D/g, "")}?text=${encodeURIComponent(`Hi Zogular, I need help with Order #${invoice.orderNumber || invoice.id}`)}`
    : null;

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
        <Button asChild variant="ghost" className="h-11 text-zinc-600 hover:text-zinc-900">
          <Link href={backToOrders}>
            <ArrowLeft className="mr-2 h-4 w-4" /> Back to Orders
          </Link>
        </Button>

        <Button onClick={() => window.print()} className="h-11 bg-zinc-900 text-white hover:bg-zinc-800">
          <Printer className="mr-2 h-4 w-4" /> View / Print Receipt
        </Button>
      </div>

      <div className="@container/receipt rounded-3xl border border-zinc-200/60 bg-white p-6 shadow-sm sm:p-10 print:border-none print:shadow-none print:p-0">
        <div className="mb-8 flex flex-col justify-between gap-6 sm:flex-row">
          <div>
            <h2 className="text-2xl font-black text-[#009E49]">{BRAND.name}</h2>
          </div>

          <div className="sm:text-right">
            <h1 className="text-2xl font-black text-zinc-900">RECEIPT</h1>
            <p className="mt-1 text-sm font-bold text-zinc-700">#{invoice.orderNumber || invoice.id}</p>
            <p className="text-sm text-zinc-500">Issued: {invoice.date}</p>

            <div className="mt-3 sm:flex sm:justify-end">
              <BuyerOrderStatusBadge status={invoice.status} />
            </div>
          </div>
        </div>

        {!isClosed ? (
          <div className="mb-8 rounded-2xl bg-zinc-50 p-4 sm:p-6 print:hidden">
            <h3 className="mb-4 text-xs font-bold uppercase tracking-wider text-zinc-400">Order Tracker</h3>
            <div className="flex items-center justify-between">
              {FULFILLMENT_SEQUENCE.map((step, index, arr) => {
                const isActive = invoice.status === step || (invoice.status === "delivered" && index < 2) || (invoice.status === "shipped" && step === "processing");
                const config = FULFILLMENT_STEPS[step];
                const StepIcon = config.icon;
                
                return (
                  <div key={step} className="flex flex-1 flex-col items-center gap-2 relative">
                    <div className={`z-10 flex h-10 w-10 items-center justify-center rounded-full border-4 border-zinc-50 transition-colors ${isActive ? config.className : "bg-zinc-200 text-zinc-400"}`}>
                      <StepIcon className="h-4 w-4" />
                    </div>
                    <p className={`text-xs font-bold ${isActive ? "text-zinc-900" : "text-zinc-400"}`}>
                      {config.label}
                    </p>
                    {index < arr.length - 1 && (
                      <div className={`absolute left-[50%] top-5 -z-0 h-1 w-full -translate-y-1/2 transition-colors ${
                        (invoice.status === "delivered") || (invoice.status === "shipped" && step === "processing") ? "bg-[#009E49]" : "bg-zinc-200"
                      }`} />
                    )}
                  </div>
                );
              })}
            </div>
            {invoice.status === "shipped" && (
              <p className="mt-4 text-center text-sm font-medium text-blue-700">
                Delivery updates are coordinated by Zogular support from the latest order status. Contact support if the address, timing, or handoff details need attention.
              </p>
            )}
          </div>
        ) : (
          <div className="mb-8 rounded-2xl bg-zinc-50 p-4 sm:p-6">
            <h3 className="text-sm font-bold text-zinc-900">
              {invoice.status === "refunded" ? "Order marked refunded" : "Order cancelled"}
            </h3>
            <p className="mt-1 text-sm text-zinc-700">
              {invoice.status === "refunded"
                ? "This status does not confirm that funds have reached you."
                : "This status does not confirm whether a refund was issued."}
            </p>
          </div>
        )}

        <Separator className="bg-zinc-100" />

        <div className="mt-8 grid gap-8 sm:grid-cols-2">
          <div>
            <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-zinc-400">Billed To</h3>
            <p className="font-bold text-zinc-900">{invoice.customer.name}</p>
            <p className="text-sm text-zinc-600">{invoice.customer.email}</p>
            <p className="text-sm text-zinc-600">{invoice.customer.phone}</p>
          </div>

          <div>
            <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-zinc-400">Shipping Details</h3>
            <div className="flex items-start gap-2 text-sm text-zinc-600">
              <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-zinc-400" />
              <span>
                {invoice.shipping.address}
                <br />
                {invoice.shipping.area}, {invoice.shipping.city}
              </span>
            </div>
            {invoice.isLegacyIncomplete ? (
              <div className="mt-3 rounded-lg border border-orange-200 bg-orange-50 p-2.5">
                <p className="text-xs font-bold text-orange-900 leading-tight">Legacy payment breakdown unavailable.</p>
              </div>
            ) : (
              <div className="mt-3 rounded-lg border border-zinc-200 p-3 bg-zinc-50">
                <p className="text-sm text-zinc-600">
                  <span className="font-bold text-zinc-700">{isClosed ? "Original payment method:" : "Payment:"}</span> {invoice.paymentMethod}
                </p>
                {!isClosed && (
                  <p className="mt-1 text-xs text-zinc-500">
                    Payment confirmation is handled during order processing.
                  </p>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="mt-10">
          <div className="hidden grid-cols-[1fr_80px_100px] border-b border-zinc-200 pb-3 sm:grid">
            <span className="text-xs font-bold uppercase tracking-wider text-zinc-400">Item</span>
            <span className="text-right text-xs font-bold uppercase tracking-wider text-zinc-400">Qty</span>
            <span className="text-right text-xs font-bold uppercase tracking-wider text-zinc-400">Price</span>
          </div>

          <div className="divide-y divide-zinc-100">
            {invoice.items.map((item, index) => (
              <div key={`${item.name}-${index}`} className="flex flex-col py-4 sm:grid sm:grid-cols-[1fr_80px_100px] sm:items-center">
                <span className="font-bold text-zinc-900">{item.name}</span>
                <span className="mt-1 text-sm text-zinc-500 sm:mt-0 sm:text-right">{item.qty}</span>
                <span className="mt-1 font-medium text-zinc-900 sm:mt-0 sm:text-right">
                  {formatCurrency(item.price)}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-8 grid grid-cols-1 gap-6 border-t border-zinc-200 pt-6 @2xl/receipt:grid-cols-[minmax(0,1fr)_18rem] print:block">
          <div className="min-w-0 space-y-4 print:hidden">
            <div className="flex flex-col gap-3 @sm/receipt:flex-row @sm/receipt:flex-wrap">
              {whatsappLink && (
                <Button asChild variant="outline" className="h-11 w-full rounded-xl border-[#25D366]/20 bg-[#25D366]/5 text-[#128C7E] hover:bg-[#25D366]/10 sm:w-auto">
                  <a href={whatsappLink} target="_blank" rel="noopener noreferrer">
                    <MessageCircle className="mr-2 h-4 w-4" />
                    WhatsApp Support
                  </a>
                </Button>
              )}
              {SUPPORT_CALL_NUMBER && (
                <Button asChild variant="outline" className="h-11 w-full rounded-xl border-zinc-200 text-zinc-700 hover:bg-zinc-50 sm:w-auto">
                  <a href={`tel:${SUPPORT_CALL_NUMBER}`}>
                    <Phone className="mr-2 h-4 w-4" />
                    Call Support
                  </a>
                </Button>
              )}
            </div>
            <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-3">
              <div className="flex gap-2">
                <LifeBuoy className="mt-0.5 h-4 w-4 shrink-0 text-[#009E49]" />
                <div>
                  <p className="text-sm font-bold text-zinc-900">Need order help?</p>
                  <p className="mt-1 text-xs font-medium leading-relaxed text-zinc-600">
                    {isClosed
                      ? "Share your order number with Zogular support if you have questions about this order."
                      : "Share your order number with Zogular support for help with delivery, address changes, or payment questions."}
                  </p>
                  <Link href="/help" className="mt-1 inline-flex min-h-11 items-center text-sm font-semibold text-zinc-900 underline underline-offset-4">
                    Help &amp; Support
                  </Link>
                  {process.env.NEXT_PUBLIC_ENABLE_BUYER_ORDER_ISSUE_INTAKE === "true" &&
                    buyer?.role === "buyer" && (
                      <div className="mt-2">
                        <BuyerOrderIssueDialog key={`${buyer.id}:${id}`} orderId={id} items={invoice.items} />
                      </div>
                  )}
                </div>
              </div>
            </div>
            <div className="space-y-2">
              <Button asChild className="h-11 w-full rounded-xl bg-zinc-900 font-bold text-white hover:bg-zinc-800 sm:w-auto">
                <Link href="/categories">Browse Products</Link>
              </Button>
            </div>
          </div>

          <section aria-label="Order totals" className="min-w-0 space-y-3 print:w-72 print:max-w-full">
            <div className="flex justify-between gap-3 text-sm">
              <span className="text-zinc-500">Subtotal</span>
              <span className="min-w-0 wrap-anywhere text-right font-medium text-zinc-900">{formatCurrency(invoice.subtotal)}</span>
            </div>

            {invoice.isLegacyIncomplete ? (
              <div className="mt-4 rounded-xl border border-orange-200 bg-orange-50 p-3">
                <p className="text-xs font-bold text-orange-900">Payment breakdown unavailable for this legacy order.</p>
              </div>
            ) : (
              <>
                <div className="flex justify-between gap-3 text-sm">
                  <span className="text-zinc-500">Shipping Fee</span>
                  <span className="min-w-0 wrap-anywhere text-right font-medium text-zinc-900">{formatCurrency(invoice.shippingFee!)}</span>
                </div>

                {invoice.discount > 0 ? (
                  <div className="flex justify-between gap-3 text-sm text-[#009E49]">
                    <span>Discount</span>
                    <span className="min-w-0 wrap-anywhere text-right font-medium">-{formatCurrency(invoice.discount)}</span>
                  </div>
                ) : null}

                <Separator className="bg-zinc-100" />

                <div className="flex items-center justify-between gap-3 pt-1">
                  <span className="font-bold text-zinc-900">{isClosed ? "Order total" : "Total"}</span>
                  <span className="min-w-0 wrap-anywhere text-right text-2xl font-black text-[#009E49]">
                    {formatCurrency(invoice.total!)}
                  </span>
                </div>

                {!isClosed && typeof invoice.commitmentFeeAmount === "number" && typeof invoice.cashDueOnDelivery === "number" && (
                  <div className="mt-3 space-y-2 rounded-xl bg-orange-50 p-3 text-sm print:bg-transparent print:p-0 print:border print:border-zinc-200">
                    <div className="flex justify-between gap-3 font-bold text-orange-900 print:text-zinc-900">
                      <span>Delivery Fee (Due Now)</span>
                      <span className="min-w-0 wrap-anywhere text-right">{formatCurrency(invoice.commitmentFeeAmount)}</span>
                    </div>
                    <div className="flex justify-between gap-3 font-bold text-zinc-900">
                      <span>Cash Due on Delivery</span>
                      <span className="min-w-0 wrap-anywhere text-right">{formatCurrency(invoice.cashDueOnDelivery)}</span>
                    </div>
                    <p className="text-[10px] font-medium leading-tight text-orange-700 print:hidden">
                      * Official payment status is pending.
                    </p>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
