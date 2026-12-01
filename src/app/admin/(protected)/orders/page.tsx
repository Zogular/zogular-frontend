"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ClipboardList, Clock3, PackageCheck, ShieldAlert, Truck } from "lucide-react";
import { toast } from "sonner";
import {
  AdminDetailSheet,
  AdminEmptyState,
  AdminMetricCard,
  AdminPageHeader,
  AdminSearchField,
  AdminStatusBadge,
  AdminToolbar,
  type AdminTone,
} from "@/components/admin/AdminPrimitives";
import { Button } from "@/components/ui/button";
import { formatAdminCurrency, formatAdminDateTime, toTitleCase } from "@/lib/admin-format";
import { adminIdentityHasPermission } from "@/services/admin/session";
import { ApiError } from "@/services/api";
import { useAdminIdentity } from "@/components/admin/AdminShell";
import {
  adminOrdersApi,
  type AdminOrderRecord,
  type AdminOrderStatus,
} from "@/services/admin/orders";

const statusTone: Record<AdminOrderStatus, AdminTone> = {
  PENDING: "amber",
  CONFIRMED: "indigo",
  PROCESSING: "sky",
  SHIPPED: "indigo",
  DELIVERED: "emerald",
  CANCELLED: "rose",
  REFUNDED: "zinc",
};

const PAGE_SIZE = 12;

const NEXT_STATUSES: Partial<Record<AdminOrderStatus, AdminOrderStatus[]>> = {
  PENDING: ["CONFIRMED", "CANCELLED"],
  CONFIRMED: ["PROCESSING", "CANCELLED"],
  PROCESSING: ["SHIPPED", "CANCELLED"],
  SHIPPED: ["DELIVERED"],
};

function getStatusLabel(status: AdminOrderStatus) {
  return toTitleCase(status.toLowerCase());
}

type LockedFulfillment = {
  nextStatus: AdminOrderStatus;
  trackingNumber: string;
  operationsNotes: string;
  message: string;
  refreshFailed?: boolean;
};

function getFulfillmentFailure(error: unknown) {
  const status = error instanceof ApiError ? error.status : undefined;
  switch (status) {
    case 400:
    case 422:
      return { message: "Check the status, courier reference and notes, then try again.", requiresRefresh: false };
    case 401:
      return { message: "Your session expired. Sign in again before updating the order.", requiresRefresh: false };
    case 403:
      return { message: "You don't have permission to update this order.", requiresRefresh: false };
    case 409:
      return { message: "The order may have changed. Reload the order and check its status before trying again.", requiresRefresh: true };
    default:
      return { message: "We couldn't confirm the update. Reload the order and check its status before trying again.", requiresRefresh: true };
  }
}

// Use the response shape, not the admin role, to distinguish omission from a missing value.
function orderFieldLabel(value: string | null | undefined, emptyLabel = "Not recorded") {
  return value === undefined ? "Restricted" : value || emptyLabel;
}

function deliveryAreaLabel(address: AdminOrderRecord["delivery"]["shippingAddress"]) {
  return orderFieldLabel(address && [address.district, address.city].filter(Boolean).join(", "));
}

// Order number is the only search match we can verify without reimplementing server search.
function matchesKnownQueue(order: AdminOrderRecord, status: AdminOrderStatus | "all", search: string) {
  return (status === "all" || order.status === status)
    && order.orderNumber.toLowerCase().includes(search.trim().toLowerCase());
}

export default function AdminOrdersPage() {
  const identity = useAdminIdentity();
  if (!identity || !adminIdentityHasPermission(identity, "view_all_orders")) {
    return <AdminEmptyState title="Access denied" description="You don't have permission to view the order queue." />;
  }

  // A change of principal, session or authority must discard private order state during render.
  const identityKey = JSON.stringify([
    identity.id, identity.claims.role, identity.claims.issuedAt, [...identity.claims.permissions].sort(),
  ]);
  return <AdminOrdersQueue key={identityKey} canManageFulfillment={adminIdentityHasPermission(identity, "manage_order_fulfillment")} />;
}

function AdminOrdersQueue({ canManageFulfillment }: { canManageFulfillment: boolean }) {
  const [orders, setOrders] = useState<AdminOrderRecord[]>([]);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<AdminOrderStatus | "all">("all");
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState({ page: 1, limit: PAGE_SIZE, total: 0, pages: 1 });
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [nextStatus, setNextStatus] = useState<AdminOrderStatus | "">("");
  const [reviewedOrder, setReviewedOrder] = useState<Pick<AdminOrderRecord, "id" | "updatedAt"> | null>(null);
  const [trackingNumber, setTrackingNumber] = useState("");
  const [operationsNotes, setOperationsNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [lockedOrders, setLockedOrders] = useState<ReadonlyMap<string, LockedFulfillment>>(() => new Map());
  const [refreshingOrder, setRefreshingOrder] = useState(false);
  const [refreshedDetail, setRefreshedDetail] = useState<AdminOrderRecord | null>(null);
  const queryKey = JSON.stringify([page, search, statusFilter]);
  const active = useRef(false);
  const currentQuery = useRef(queryKey);
  const queueRequest = useRef(0);
  const confirmedOrders = useRef(new Map<string, AdminOrderRecord>());
  const orderOpener = useRef<HTMLButtonElement | null>(null);
  const statusFilterControl = useRef<HTMLSelectElement | null>(null);

  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      queueRequest.current += 1;
    };
  }, []);

  function openOrder(id: string, opener: HTMLButtonElement) {
    orderOpener.current = opener;
    setSelectedOrderId(id);
  }

  function restoreOrderFocus(event: Event) {
    if (!active.current) return;
    // Queue refresh or a layout change can remove or hide the opening button.
    const opener = orderOpener.current;
    orderOpener.current = null;
    for (const target of [opener, statusFilterControl.current]) {
      if (!target?.isConnected || target.matches(":disabled, [aria-disabled='true']") ||
          !target.getClientRects().length ||
          target.ownerDocument.defaultView?.getComputedStyle(target).visibility !== "visible") continue;
      target.focus({ preventScroll: true });
      if (target.ownerDocument.activeElement === target) {
        event.preventDefault();
        return;
      }
    }
  }

  const loadOrders = useCallback(async () => {
    if (!active.current || currentQuery.current !== queryKey) return;
    const request = ++queueRequest.current;
    const isCurrent = () => active.current && request === queueRequest.current;
    try {
      setLoading(true);
      setRequestError(null);
      const response = await adminOrdersApi.fetchOrders({
        page,
        limit: PAGE_SIZE,
        status: statusFilter === "all" ? undefined : statusFilter,
        search: search.trim() || undefined,
        sortBy: "updatedAt",
        sortOrder: "desc",
      });

      if (!isCurrent()) return;
      // Do not display a row older than a fulfillment read or write already accepted here.
      const currentOrders = response.orders.flatMap((order) => {
        const confirmed = confirmedOrders.current.get(order.id);
        if (!confirmed) return [order];
        const version = Date.parse(order.updatedAt);
        const confirmedVersion = Date.parse(confirmed.updatedAt);
        if (version > confirmedVersion || (version === confirmedVersion && order.status === confirmed.status
          && order.trackingNumber === confirmed.trackingNumber && order.notes === confirmed.notes)) {
          confirmedOrders.current.set(order.id, order);
          return [order];
        }
        return matchesKnownQueue(confirmed, statusFilter, search) ? [confirmed] : [];
      });
      setOrders(currentOrders);
      setPagination(response.pagination);
    } catch {
      if (!isCurrent()) return;
      setOrders([]);
      setSelectedOrderId(null);
      setRequestError("We couldn't load the order queue. Try again in a moment.");
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [page, queryKey, search, statusFilter]);

  useLayoutEffect(() => {
    currentQuery.current = queryKey;
    void loadOrders();
  }, [loadOrders, queryKey]);

  const selectedOrder = useMemo(
    () => orders.find((order) => order.id === selectedOrderId)
      ?? (refreshedDetail?.id === selectedOrderId ? refreshedDetail : null),
    [orders, selectedOrderId, refreshedDetail],
  );
  const selectedAddress = selectedOrder?.delivery.shippingAddress;
  const lockedDraft = selectedOrder ? lockedOrders.get(selectedOrder.id) : undefined;
  const allowedStatuses = selectedOrder ? NEXT_STATUSES[selectedOrder.status] ?? [] : [];
  const fulfillmentDisabled = Boolean(lockedDraft) || submitting || refreshingOrder || loading;
  const isReviewedVersion = Boolean(reviewedOrder && selectedOrder
    && reviewedOrder.id === selectedOrder.id && reviewedOrder.updatedAt === selectedOrder.updatedAt);

  useEffect(() => {
    setNextStatus("");
    setReviewedOrder(null);
    setTrackingNumber(selectedOrder?.trackingNumber ?? "");
    setOperationsNotes(selectedOrder?.notes ?? "");
    setMutationError(null);
  }, [selectedOrder]);

  const handleOrderMutation = async () => {
    if (!selectedOrder || !nextStatus || !canManageFulfillment || fulfillmentDisabled
      || !reviewedOrder || !isReviewedVersion || !allowedStatuses.includes(nextStatus)) return;

    try {
      setSubmitting(true);
      setMutationError(null);
      const updated = await adminOrdersApi.updateOrder(selectedOrder.id, {
        status: nextStatus,
        expectedUpdatedAt: reviewedOrder.updatedAt,
        ...(trackingNumber.trim() ? { trackingNumber: trackingNumber.trim() } : {}),
        ...(operationsNotes.trim() ? { notes: operationsNotes.trim() } : {}),
      });
      if (!active.current) return;
      confirmedOrders.current.set(updated.id, updated);
      if (currentQuery.current === queryKey) {
        setRefreshedDetail(updated);
        setOrders((current) => current.map((order) => order.id === updated.id ? updated : order));
      }
      toast.success(`Order moved to ${getStatusLabel(updated.status)}.`);
      await loadOrders();
    } catch (error) {
      if (!active.current) return;
      const { message, requiresRefresh } = getFulfillmentFailure(error);
      if (currentQuery.current === queryKey) setMutationError(message);
      if (requiresRefresh) {
        setLockedOrders((current) => new Map(current).set(selectedOrder.id, {
          nextStatus, trackingNumber, operationsNotes, message,
        }));
      }
    } finally {
      if (active.current) setSubmitting(false);
    }
  };

  const reloadFulfillmentOrder = async () => {
    if (!selectedOrder || !lockedDraft || refreshingOrder || loading || !canManageFulfillment) return;
    const { id, orderNumber } = selectedOrder;
    if (!confirmedOrders.current.has(id)) confirmedOrders.current.set(id, selectedOrder);
    const keepDraftLocked = () => setLockedOrders((current) =>
      new Map(current).set(id, { ...lockedDraft, refreshFailed: true }));
    setRefreshingOrder(true);
    try {
      // Match the exact order even when it has moved out of the current status filter.
      const { orders: refreshedOrders } = await adminOrdersApi.fetchOrders({ search: orderNumber });
      if (!active.current || currentQuery.current !== queryKey) return;
      const freshOrder = refreshedOrders.find((order) => order.id === id);
      const version = freshOrder ? Date.parse(freshOrder.updatedAt) : NaN;
      const latest = confirmedOrders.current.get(id) ?? selectedOrder;
      if (!freshOrder || !(version >= Date.parse(latest.updatedAt))) {
        keepDraftLocked();
        return;
      }

      // Invalidate any pending queue snapshot before releasing this order's lock.
      queueRequest.current += 1;
      setLoading(false);
      confirmedOrders.current.set(id, freshOrder);
      setRefreshedDetail(freshOrder);
      const staysInQueue = matchesKnownQueue(freshOrder, statusFilter, search);
      setOrders((current) => current.flatMap((order) =>
        order.id !== id ? [order] : staysInQueue ? [freshOrder] : []));
      if (statusFilter !== "all" && freshOrder.status !== statusFilter && orders.some((order) => order.id === id)) {
        setPagination((current) => {
          const total = Math.max(0, current.total - 1);
          return { ...current, total, pages: Math.max(1, Math.ceil(total / current.limit)) };
        });
      }
      setNextStatus("");
      setTrackingNumber(freshOrder.trackingNumber ?? "");
      setOperationsNotes(freshOrder.notes ?? "");
      setMutationError(null);
      setLockedOrders((current) => {
        const next = new Map(current);
        next.delete(id);
        return next;
      });
    } catch {
      if (active.current && currentQuery.current === queryKey) keepDraftLocked();
    } finally {
      if (active.current) setRefreshingOrder(false);
    }
  };

  const summary = useMemo(() => {
    return {
      total: pagination.total,
      pending: orders.filter((order) => order.status === "PENDING" || order.status === "CONFIRMED").length,
      inFlight: orders.filter((order) => order.status === "PROCESSING" || order.status === "SHIPPED").length,
      delivered: orders.filter((order) => order.status === "DELIVERED").length,
    };
  }, [orders, pagination.total]);

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="Order Queue"
        description="Review orders, payment amounts and delivery details to coordinate dispatch."
      />

      <div className="rounded-3xl border border-amber-200/80 bg-amber-50/80 px-4 py-3 text-sm font-medium text-amber-900 shadow-sm shadow-amber-900/5">
        Dispatch and delivery updates are recorded manually. Live courier tracking is not available.
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <AdminMetricCard title="Orders in View" value={summary.total} note="Current filtered queue size" icon={<ClipboardList className="h-5 w-5" />} tone="zinc" />
        <AdminMetricCard title="Needs Action" value={summary.pending} note="Pending or confirmed orders" icon={<ShieldAlert className="h-5 w-5" />} tone="amber" />
        <AdminMetricCard title="In Motion" value={summary.inFlight} note="Processing or shipped manually" icon={<Truck className="h-5 w-5" />} tone="sky" />
        <AdminMetricCard title="Delivered" value={summary.delivered} note="Orders marked delivered" icon={<PackageCheck className="h-5 w-5" />} tone="emerald" />
      </div>

      <AdminToolbar>
        <AdminSearchField
          value={search}
          onChange={(value) => {
            setSearch(value);
            setPage(1);
          }}
          placeholder="Search orders"
          className="flex-1"
        />
        <select
          ref={statusFilterControl}
          aria-label="Filter by order status"
          value={statusFilter}
          onChange={(event) => {
            setStatusFilter(event.target.value as AdminOrderStatus | "all");
            setPage(1);
          }}
          className="h-11 rounded-xl border border-zinc-200 bg-white px-3 text-sm font-bold text-zinc-700 shadow-sm"
        >
          <option value="all">All statuses</option>
          <option value="PENDING">Pending</option>
          <option value="CONFIRMED">Confirmed</option>
          <option value="PROCESSING">Processing</option>
          <option value="SHIPPED">Shipped</option>
          <option value="DELIVERED">Delivered</option>
          <option value="CANCELLED">Cancelled</option>
          <option value="REFUNDED">Refunded</option>
        </select>
      </AdminToolbar>

      <div className="grid gap-3 lg:hidden">
        {loading ? (
          <div className="space-y-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="h-32 animate-pulse rounded-3xl bg-white/60 shadow-sm" />
            ))}
          </div>
        ) : requestError ? (
          <div className="rounded-3xl border border-white/70 bg-white/80 p-5 shadow-xl shadow-zinc-900/5 backdrop-blur-xl">
            <div className="flex flex-col items-center gap-4 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-rose-200 bg-rose-50 text-rose-700">
                <ShieldAlert className="h-5 w-5" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-black text-zinc-700">Order queue unavailable</p>
                <p className="text-xs font-medium text-zinc-500">
                  {requestError}
                </p>
              </div>
              <Button
                variant="outline"
                onClick={() => void loadOrders()}
                className="rounded-xl font-black"
              >
                Retry queue load
              </Button>
            </div>
          </div>
        ) : orders.length === 0 ? (
          <AdminEmptyState
            title="No orders match this control-room view"
            description="Try widening the status filter or search query."
          />
        ) : (
          orders.map((order) => (
            <div key={order.id} className="rounded-3xl border border-white/70 bg-white/80 p-4 shadow-xl shadow-zinc-900/5 backdrop-blur-xl transition-colors hover:bg-sky-50/60">
              <div className="flex items-start justify-between">
                <div>
                  <p className="font-black text-zinc-950">{order.orderNumber}</p>
                  <p className="mt-1 text-sm font-bold text-zinc-800">{orderFieldLabel(order.customer.name)}</p>
                </div>
                <AdminStatusBadge tone={statusTone[order.status]}>
                  {getStatusLabel(order.status)}
                </AdminStatusBadge>
              </div>
              <div className="mt-4 grid gap-2 text-xs font-medium text-zinc-600">
                <p><strong>Total:</strong> {formatAdminCurrency(order.totals.grandTotalAmount)}</p>
                <p><strong>Delivery:</strong> {toTitleCase(order.delivery.method)}</p>
                <p><strong>Updated:</strong> {formatAdminDateTime(order.updatedAt)}</p>
              </div>
              <Button
                variant="outline"
                onClick={(event) => openOrder(order.id, event.currentTarget)}
                className="mt-4 w-full rounded-xl font-black"
              >
                Open order
              </Button>
            </div>
          ))
        )}
        {pagination.pages > 1 && (
          <div className="flex items-center justify-between rounded-3xl border border-white/70 bg-white/80 px-4 py-3 shadow-xl shadow-zinc-900/5 backdrop-blur-xl">
            <span className="text-xs font-bold text-zinc-500">
              Page {pagination.page} / {pagination.pages}
            </span>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                className="h-8 rounded-lg text-xs font-bold"
                disabled={pagination.page <= 1 || loading}
                onClick={() => setPage((current) => Math.max(1, current - 1))}
              >
                Prev
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-8 rounded-lg text-xs font-bold"
                disabled={pagination.page >= pagination.pages || loading}
                onClick={() => setPage((current) => Math.min(pagination.pages, current + 1))}
              >
                Next
              </Button>
            </div>
          </div>
        )}
      </div>

      <section className="hidden lg:block overflow-hidden rounded-3xl border border-white/70 bg-white/80 shadow-xl shadow-zinc-900/5 backdrop-blur-xl">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1120px] text-left text-sm">
            <thead className="bg-zinc-950 text-[11px] uppercase tracking-wider text-zinc-300">
              <tr>
                <th className="rounded-tl-3xl px-5 py-4 font-black">Order</th>
                <th className="px-5 py-4 font-black">Buyer</th>
                <th className="px-5 py-4 font-black">Payment Snapshot</th>
                <th className="px-5 py-4 font-black">Delivery Snapshot</th>
                <th className="px-5 py-4 font-black">Updated</th>
                <th className="rounded-tr-3xl px-5 py-4 text-right font-black">Action</th>
              </tr>
            </thead>
              <tbody className="divide-y divide-zinc-100">
                {loading ? (
                  Array.from({ length: 5 }).map((_, i) => (
                    <tr key={`loading-${i}`}>
                      <td colSpan={6} className="px-5 py-4">
                        <div className="h-12 w-full animate-pulse rounded-xl bg-zinc-200/50" />
                      </td>
                    </tr>
                  ))
                ) : requestError ? (
                <tr>
                  <td colSpan={6} className="px-5 py-12">
                    <div className="flex flex-col items-center gap-4 text-center">
                      <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-rose-200 bg-rose-50 text-rose-700">
                        <ShieldAlert className="h-5 w-5" />
                      </div>
                      <div className="space-y-1">
                        <p className="text-sm font-black text-zinc-700">Order queue unavailable</p>
                        <p className="text-xs font-medium text-zinc-500">
                          {requestError}
                        </p>
                      </div>
                      <Button
                        variant="outline"
                        onClick={() => void loadOrders()}
                        className="rounded-xl font-black"
                      >
                        Retry queue load
                      </Button>
                    </div>
                  </td>
                </tr>
              ) : orders.length === 0 ? (
                <tr>
                  <td colSpan={6}>
                    <AdminEmptyState
                      title="No orders match this control-room view"
                      description="Try widening the status filter or search query."
                    />
                  </td>
                </tr>
              ) : (
                orders.map((order) => (
                  <tr key={order.id} className="bg-white/55 transition-colors hover:bg-sky-50/60">
                    <td className="px-5 py-4 align-top">
                      <p className="font-black text-zinc-950">{order.orderNumber}</p>
                      <div className="mt-2">
                        <AdminStatusBadge tone={statusTone[order.status]}>
                          {getStatusLabel(order.status)}
                        </AdminStatusBadge>
                      </div>
                      <p className="mt-2 text-xs font-medium text-zinc-500">
                        {order.items.length} item{order.items.length === 1 ? "" : "s"} across {order.sellerSummaries.length} seller{order.sellerSummaries.length === 1 ? "" : "s"}
                      </p>
                    </td>
                    <td className="px-5 py-4 align-top">
                      <p className="font-bold text-zinc-800">{orderFieldLabel(order.customer.name)}</p>
                      <p className="text-xs font-medium text-zinc-500">{orderFieldLabel(order.customer.email)}</p>
                      <p className="text-xs font-medium text-zinc-400">{orderFieldLabel(order.customer.phone, "Phone not recorded")}</p>
                    </td>
                    <td className="px-5 py-4 align-top">
                      <p className="font-bold text-zinc-900">{formatAdminCurrency(order.totals.grandTotalAmount)}</p>
                      <p className="text-xs font-medium text-zinc-500">
                        Delivery fee {formatAdminCurrency(order.totals.deliveryFeeAmount)} · Cash on delivery {formatAdminCurrency(order.totals.cashDueOnDelivery)}
                      </p>
                      <p className="mt-1 text-xs font-bold text-zinc-400">
                        {toTitleCase(order.payment.method.toLowerCase().replace(/_/g, " "))} · Commitment {toTitleCase(order.payment.commitmentFeeStatus.toLowerCase())}
                      </p>
                    </td>
                    <td className="px-5 py-4 align-top">
                      <p className="font-bold text-zinc-800">{toTitleCase(order.delivery.method)}</p>
                      <p className="text-xs font-medium text-zinc-500">
                        {deliveryAreaLabel(order.delivery.shippingAddress)}
                      </p>
                      <p className="mt-1 text-xs font-bold text-amber-700">Manual dispatch only</p>
                    </td>
                    <td className="px-5 py-4 align-top">
                      <p className="font-bold text-zinc-800">{formatAdminDateTime(order.updatedAt)}</p>
                      <p className="mt-1 flex items-center gap-1 text-xs font-medium text-zinc-500">
                        <Clock3 className="h-3.5 w-3.5" />
                        Created {formatAdminDateTime(order.createdAt)}
                      </p>
                    </td>
                    <td className="px-5 py-4 text-right align-top">
                      <Button
                        variant="outline"
                        onClick={(event) => openOrder(order.id, event.currentTarget)}
                        className="rounded-xl font-black"
                      >
                        Open order
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {pagination.pages > 1 ? (
          <div className="flex items-center justify-between border-t border-zinc-100 bg-white/40 px-5 py-3">
            <span className="text-xs font-bold text-zinc-500">
              Page {pagination.page} of {pagination.pages} <span className="text-zinc-400">· {pagination.total} total</span>
            </span>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                className="h-8 rounded-lg font-bold text-xs"
                disabled={pagination.page <= 1 || loading}
                onClick={() => setPage((current) => Math.max(1, current - 1))}
              >
                Previous
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-8 rounded-lg font-bold text-xs"
                disabled={pagination.page >= pagination.pages || loading}
                onClick={() => setPage((current) => Math.min(pagination.pages, current + 1))}
              >
                Next
              </Button>
            </div>
          </div>
        ) : null}
      </section>

      <AdminDetailSheet
        contained
        open={Boolean(selectedOrder)}
        onCloseAutoFocus={restoreOrderFocus}
        onOpenChange={(open) => {
          if (!open && !submitting && !refreshingOrder) {
            setSelectedOrderId(null);
            setRefreshedDetail(null);
          }
        }}
        title={selectedOrder?.orderNumber ?? "Order"}
        description={selectedOrder ? `${orderFieldLabel(selectedOrder.customer.name)} · ${getStatusLabel(selectedOrder.status)}` : "Order detail"}
      >
        {selectedOrder ? (
          <div className="space-y-6">
            {/* The drawer is width-capped even on desktop; size the cards against its content. */}
            <div className="@container">
              <div role="group" aria-label="Order totals" className="grid grid-cols-1 gap-3 wrap-anywhere @min-[29rem]:grid-cols-2 [&_h3]:text-xl">
                <AdminMetricCard title="Grand Total" value={formatAdminCurrency(selectedOrder.totals.grandTotalAmount)} note="Total recorded for this order" icon={<ClipboardList className="h-4 w-4" />} tone="zinc" />
                <AdminMetricCard title="Delivery Fee" value={formatAdminCurrency(selectedOrder.totals.deliveryFeeAmount)} note="Collected before dispatch where required" icon={<Truck className="h-4 w-4" />} tone="amber" />
                <AdminMetricCard title="Cash on Delivery" value={formatAdminCurrency(selectedOrder.totals.cashDueOnDelivery)} note="Collected at handoff" icon={<PackageCheck className="h-4 w-4" />} tone="emerald" />
              </div>
            </div>

            <div className="rounded-3xl border border-zinc-100 bg-white p-4">
              <h3 className="text-sm font-black text-zinc-950">Buyer</h3>
              <div className="mt-3 grid gap-2 text-sm text-zinc-700">
                <p><strong>Name:</strong> {orderFieldLabel(selectedOrder.customer.name)}</p>
                <p><strong>Email:</strong> {orderFieldLabel(selectedOrder.customer.email)}</p>
                <p><strong>Phone:</strong> {orderFieldLabel(selectedOrder.customer.phone)}</p>
              </div>
            </div>

            <div className="rounded-3xl border border-zinc-100 bg-white p-4">
              <h3 className="text-sm font-black text-zinc-950">Delivery Snapshot</h3>
              <div className="mt-3 grid gap-2 text-sm text-zinc-700">
                <p><strong>Method:</strong> {toTitleCase(selectedOrder.delivery.method)}</p>
                <p><strong>Tracking mode:</strong> {toTitleCase(selectedOrder.delivery.trackingMode.replace(/_/g, " "))}</p>
                {selectedAddress ? (
                  <>
                    <p><strong>Recipient:</strong> {orderFieldLabel(selectedAddress.fullName)}</p>
                    <p><strong>Phone:</strong> {orderFieldLabel(selectedAddress.phone)}</p>
                    <p><strong>Address:</strong> {orderFieldLabel(selectedAddress.addressLine)}</p>
                    <p><strong>Area:</strong> {deliveryAreaLabel(selectedAddress)}</p>
                  </>
                ) : (
                  <p><strong>Shipping address:</strong> Restricted</p>
                )}
                <p><strong>Tracking number:</strong> {selectedOrder.trackingNumber ?? "Manual only"}</p>
                <p><strong>Estimated delivery:</strong> {formatAdminDateTime(selectedOrder.estimatedDelivery)}</p>
              </div>
            </div>

            <div className="rounded-3xl border border-zinc-100 bg-zinc-50 p-4">
              <h3 className="text-sm font-black text-zinc-950">Seller Coverage</h3>
              <div className="mt-3 space-y-3">
                {selectedOrder.sellerSummaries.map((seller) => (
                  <div key={seller.userId} className="rounded-2xl border border-zinc-200 bg-white p-3">
                    <p className="text-sm font-black text-zinc-950">{seller.storeName ?? "Seller store pending"}</p>
                    <p className="text-xs font-bold text-zinc-500">
                      {seller.itemCount} item{seller.itemCount === 1 ? "" : "s"} · Seller status {seller.applicationStatus ?? "Unavailable"}
                    </p>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-3xl border border-zinc-100 bg-white p-4">
              <h3 className="text-sm font-black text-zinc-950">Items</h3>
              <div className="mt-3 space-y-3">
                {selectedOrder.items.map((item) => (
                  <div key={item.id} className="rounded-2xl border border-zinc-100 bg-zinc-50 p-3">
                    <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                      <div className="min-w-0 wrap-anywhere">
                        <p className="text-sm font-black text-zinc-950">{item.title}</p>
                        <p className="text-xs font-medium text-zinc-500">
                          {item.seller.storeName ?? orderFieldLabel(item.seller.name)} · Vendor item status {toTitleCase(item.vendorStatus.toLowerCase())}
                        </p>
                      </div>
                      <p className="max-w-full wrap-anywhere text-sm font-black text-zinc-950">{formatAdminCurrency(item.lineTotal)}</p>
                    </div>
                    <p className="mt-2 text-xs font-medium text-zinc-500">
                      Quantity {item.quantity} · Unit price {formatAdminCurrency(item.price)}
                    </p>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-3xl border border-amber-200 bg-amber-50/70 p-4">
              <h3 className="text-sm font-black text-amber-900">Operations Note</h3>
              <p className="mt-2 text-sm text-amber-900">
                Delivery details reflect the last recorded update, not the courier&apos;s current location.
              </p>
              <p className="mt-3 text-sm font-medium text-amber-950">
                <strong>Order note:</strong> {orderFieldLabel(selectedOrder.notes)}
              </p>
            </div>

            {canManageFulfillment ? (
              <div className="rounded-3xl border border-sky-200 bg-sky-50/60 p-4">
                <h3 className="text-sm font-black text-sky-950">Fulfillment Control</h3>
                <p className="mt-1 text-xs font-medium text-sky-800">
                  Record manual operations only. Delivery means physical handoff and does not change payment, remittance, wallet, payout, or refund state.
                </p>
                <div className="mt-4 grid grid-cols-1 gap-3">
                  <label className="grid gap-1 text-xs font-bold text-zinc-700">
                    Next status
                    <select
                      value={lockedDraft?.nextStatus ?? nextStatus}
                      disabled={fulfillmentDisabled}
                      onChange={(event) => {
                        const status = event.target.value as AdminOrderStatus | "";
                        setNextStatus(status);
                        setReviewedOrder(status ? { id: selectedOrder.id, updatedAt: selectedOrder.updatedAt } : null);
                      }}
                      className="h-11 min-w-0 rounded-xl border border-zinc-200 bg-white px-3 text-sm font-bold"
                    >
                      <option value="">Select an allowed transition</option>
                      {lockedDraft && !allowedStatuses.includes(lockedDraft.nextStatus) ? (
                        <option value={lockedDraft.nextStatus}>{getStatusLabel(lockedDraft.nextStatus)}</option>
                      ) : null}
                      {allowedStatuses.map((status) => (
                        <option key={status} value={status}>{getStatusLabel(status)}</option>
                      ))}
                    </select>
                  </label>
                  <label className="grid gap-1 text-xs font-bold text-zinc-700">
                    External courier reference
                    <input
                      value={lockedDraft?.trackingNumber ?? trackingNumber}
                      disabled={fulfillmentDisabled}
                      onChange={(event) => setTrackingNumber(event.target.value)}
                      maxLength={120}
                      placeholder="Manual courier or dispatch reference"
                      className="h-11 min-w-0 rounded-xl border border-zinc-200 bg-white px-3 text-sm font-medium"
                    />
                  </label>
                  <label className="grid gap-1 text-xs font-bold text-zinc-700">
                    Operations notes
                    <textarea
                      value={lockedDraft?.operationsNotes ?? operationsNotes}
                      disabled={fulfillmentDisabled}
                      onChange={(event) => setOperationsNotes(event.target.value)}
                      maxLength={1000}
                      rows={3}
                      placeholder="Concise dispatch or handoff context. Do not enter credentials or financial secrets."
                      className="min-w-0 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-sm font-medium"
                    />
                  </label>
                  <div role="status" className="empty:sr-only text-xs font-bold text-rose-700">
                    {refreshingOrder ? "Reloading order..." : lockedDraft?.refreshFailed
                      ? "We couldn't reload this order. Your draft is still locked. Try reloading again."
                      : lockedDraft?.message ?? mutationError}
                  </div>
                  {lockedDraft ? (
                    <Button variant="outline" disabled={refreshingOrder || loading} onClick={() => void reloadFulfillmentOrder()}>
                      Reload order
                    </Button>
                  ) : null}
                  {lockedDraft || allowedStatuses.length > 0 ? (
                    <Button
                      disabled={!nextStatus || !isReviewedVersion || fulfillmentDisabled}
                      onClick={() => void handleOrderMutation()}
                      className="rounded-xl bg-zinc-950 font-black text-white"
                    >
                      {submitting ? "Saving update..." : "Apply fulfillment update"}
                    </Button>
                  ) : (
                    <p className="text-xs font-bold text-zinc-500">No fulfillment transition is available from this status.</p>
                  )}
                </div>
              </div>
            ) : (
              <div className="rounded-3xl border border-zinc-200 bg-zinc-50 p-4 text-sm font-medium text-zinc-600">
                This account has read-only order access. Fulfillment changes require operations authority.
              </div>
            )}
          </div>
        ) : (
          <AdminEmptyState title="No order selected" description="Open an order from the queue to inspect its launch operations context." />
        )}
      </AdminDetailSheet>
    </div>
  );
}
