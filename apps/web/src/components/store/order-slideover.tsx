"use client";

// Store order slideover (wave 7): buyer, billing, lines and what is still
// to hand over, without losing the orders list's filters or scroll place.
// One record is lazy-loaded on open from GET /store/orders/:id — the same
// server-gated read the full order page uses, so nothing here widens
// access. Handing over and cancelling stay on the full page, linked from
// the footer; this panel only reads.

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import {
  STORE_COUNTER_METHOD_LABELS,
  STORE_ORDER_BILLING_LABELS,
  type StoreOrderDto,
} from "@school-kit/types";

import { DetailSlideover } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { formatKobo } from "@/lib/finance/format";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";
import { invoiceLabel } from "@/lib/store/order-labels";
import { getStoreOrder } from "@/lib/store/store-api";

function formatWhen(value: string | Date) {
  return new Date(value).toLocaleString("en-NG", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function StoreOrderSlideover({
  orderId,
  ids,
  onClose,
  onStep,
}: {
  orderId: string;
  /** Ids in the current filtered orders list, for Prev/Next and position. */
  ids: readonly string[];
  onClose: () => void;
  onStep: (id: string) => void;
}) {
  const [order, setOrder] = useState<StoreOrderDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Stale-response guard: Prev/Next can change the record while a fetch is
  // in flight; only the latest request may paint.
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError(null);
    try {
      const detail = await getStoreOrder(orderId);
      if (loadSeq.current !== seq) return;
      setOrder(detail);
    } catch (e) {
      if (loadSeq.current !== seq) return;
      setOrder(null);
      setError(
        e instanceof ApiError
          ? e.status === 404
            ? "This order could not be found. It may have been removed."
            : e.message
          : "Could not load this order. Try again.",
      );
    }
  }, [orderId]);

  useEffect(() => {
    setOrder(null);
    void load();
  }, [load]);

  const current = order && order.id === orderId ? order : null;
  const prev = adjacentId(ids, orderId, -1);
  const next = adjacentId(ids, orderId, 1);
  const inv = current ? invoiceLabel(current) : null;
  const active = current?.status === "ACTIVE";

  return (
    <DetailSlideover
      label="Store order detail"
      eyebrow="Store order"
      title={current ? current.number : "Order"}
      subtitle={
        current
          ? `${current.buyerName}${current.buyerDetail ? ` · ${current.buyerDetail}` : ""}`
          : "Loading…"
      }
      status={
        current ? (
          <span className="flex flex-wrap gap-1.5">
            <Badge variant="outline">
              {STORE_ORDER_BILLING_LABELS[current.billing]}
            </Badge>
            {inv && active ? <Badge variant={inv.tone}>{inv.text}</Badge> : null}
            {!active ? <Badge variant="muted">Cancelled</Badge> : null}
            {current.packName ? (
              <Badge variant="muted">{current.packName}</Badge>
            ) : null}
            {active && current.toCollect > 0 ? (
              <Badge variant="warning">
                {current.toCollect} to collect
              </Badge>
            ) : null}
          </span>
        ) : null
      }
      position={positionLabel(ids, orderId)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous order"
      nextLabel="Next order"
      onClose={onClose}
      footer={
        <Button asChild className="w-full">
          <Link href={`/store/orders/${orderId}`}>Open full order</Link>
        </Button>
      }
    >
      {error ? (
        <div className="space-y-3">
          <InlineAlert tone="destructive">{error}</InlineAlert>
          <Button type="button" variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : !current ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading order…
        </p>
      ) : (
        <div className="space-y-6 text-sm">
          <section aria-label="Order facts">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Fact label="Total" value={formatKobo(current.total)} />
              <Fact
                label="Items"
                value={`${current.itemCount} ${current.itemCount === 1 ? "item" : "items"}`}
              />
              <Fact label="Sold" value={formatWhen(current.createdAt)} />
              <Fact label="Sold by" value={current.createdByName} />
              {current.counterMethod ? (
                <Fact
                  label="Paid at the counter"
                  value={`${STORE_COUNTER_METHOD_LABELS[current.counterMethod]}${current.counterReference ? ` · ${current.counterReference}` : ""}`}
                />
              ) : null}
              {current.invoice ? (
                <Fact
                  label="Invoice"
                  value={`${formatKobo(current.invoice.totalPaid)} paid of ${formatKobo(current.invoice.totalDue)}`}
                />
              ) : null}
            </dl>
            {current.note ? (
              <p className="mt-3 whitespace-pre-line break-words text-muted-foreground">
                {current.note}
              </p>
            ) : null}
            {!active ? (
              <p className="mt-3 break-words text-muted-foreground">
                Cancelled
                {current.cancelledByName
                  ? ` by ${current.cancelledByName}`
                  : ""}
                {current.cancelledAt
                  ? ` on ${formatWhen(current.cancelledAt)}`
                  : ""}
                {current.cancelReason ? `: ${current.cancelReason}` : "."}
              </p>
            ) : null}
          </section>

          <section aria-label="Items in this order" className="space-y-2">
            <h3 className="font-semibold">Items</h3>
            {current.lines.length === 0 ? (
              <p className="text-muted-foreground">No items on this order.</p>
            ) : (
              <ul className="divide-y rounded-md border">
                {current.lines.map((line) => (
                  <li key={line.id} className="space-y-1 p-3">
                    <div className="flex items-start justify-between gap-3">
                      <p className="min-w-0 break-words font-medium">
                        {line.itemName}
                        {line.variantLabel ? (
                          <span className="font-normal text-muted-foreground">
                            {" "}
                            · {line.variantLabel}
                          </span>
                        ) : null}
                      </p>
                      <p className="shrink-0 tabular-nums">
                        {formatKobo(line.amount)}
                      </p>
                    </div>
                    <p className="text-muted-foreground">
                      {line.quantity} × {formatKobo(line.unitPrice)}
                      {line.unit ? ` per ${line.unit}` : ""} ·{" "}
                      {line.collected} handed over
                      {line.toCollect > 0
                        ? ` · ${line.toCollect} still to collect (${line.onHand} on hand)`
                        : ""}
                    </p>
                  </li>
                ))}
              </ul>
            )}
            <p className="flex items-center justify-between border-t pt-2 font-medium">
              <span>Total</span>
              <span className="tabular-nums">{formatKobo(current.total)}</span>
            </p>
          </section>
        </div>
      )}
    </DetailSlideover>
  );
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="break-words">{value}</dd>
    </div>
  );
}
