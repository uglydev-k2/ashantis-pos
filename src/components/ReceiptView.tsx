"use client";
import { formatGHS } from "@/lib/money";
import type { Receipt } from "@/lib/types";
import { plural } from "@/lib/units";
import { Badge } from "./ui";

export function formatAccra(ts: string | null | undefined, withDate = true) {
  if (!ts) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Accra",
    ...(withDate ? { day: "2-digit", month: "short", year: "numeric" } : {}),
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ts));
}

export function receiptName(r: Pick<Receipt, "receipt_no" | "receipt_code">) {
  return r.receipt_no ? `#${r.receipt_no}` : `Code ${r.receipt_code}`;
}

export function SyncBadge({ r }: { r: Receipt }) {
  if (r.sync === "pending") return <Badge tone="warn">Waiting to sync</Badge>;
  if (r.sync === "conflict") return <Badge tone="danger">Needs attention</Badge>;
  return null;
}

/** Record of one sale, for returns and look-ups. It comes from the saved snapshot, never the live catalogue. */
export function ReceiptView({ r }: { r: Receipt }) {
  return (
    <article className="w-full rounded-lg border border-line bg-card p-4 text-[15px] leading-snug" aria-label={`Sale ${receiptName(r)}`}>
      <header className="border-b border-line-strong pb-3">
        <p className="font-semibold">{formatAccra(r.sold_at)}</p>
        <p>Cashier: {r.cashier_name}</p>
        <div className="mt-1 flex flex-wrap gap-1 font-sans">
          <SyncBadge r={r} />
          {r.status === "reversed" && <Badge tone="danger">Reversed</Badge>}
        </div>
      </header>
      <ul className="divide-y divide-line py-1">
        {r.lines.map((l) => (
          <li key={l.line_no} className="py-1.5">
            <p className="font-sans font-semibold">
              {l.product_name}
              {l.variant && <span className="tabular block text-sm font-normal text-muted">Model {l.variant}</span>}
            </p>
            <div className="flex justify-between gap-2">
              <span className="min-w-0">
                {l.quantity} × {l.unit_base_qty === 1 ? `1 ${l.base_unit}` : `${l.unit_name} of ${l.unit_base_qty}`} @ {formatGHS(l.unit_price)}
                {l.price_tier !== "retail" && <span className="font-sans text-xs font-bold"> ({l.price_tier === "custom" ? "agreed price" : l.price_tier})</span>}
              </span>
              <span className="tabular shrink-0">{formatGHS(l.line_total)}</span>
            </div>
            {l.unit_base_qty > 1 && (
              <p className="text-xs text-muted">
                = {l.base_qty_total} {plural(l.base_unit, l.base_qty_total)}
              </p>
            )}
          </li>
        ))}
      </ul>
      <footer className="border-t border-line-strong pt-2">
        <div className="flex justify-between mb-1 border-b border-line pb-1 text-xl font-bold">
          <span>Total</span>
          <span className="tabular">{formatGHS(r.total)}</span>
        </div>
        {r.payment.method === "cash" ? (
          <>
            <div className="flex justify-between">
              <span>Cash</span>
              <span className="tabular">{formatGHS(r.payment.tendered)}</span>
            </div>
            <div className="flex justify-between font-bold">
              <span>Change</span>
              <span className="tabular">{formatGHS(r.payment.change_given)}</span>
            </div>
          </>
        ) : r.payment.method === "credit" ? (
          <div className="mt-1 rounded-lg bg-warn-soft p-2 font-sans text-sm">
            <p className="font-bold">On book{r.customer ? ` · ${r.customer.name}` : ""}: to be paid later</p>
            {r.customer && r.status === "completed" && (
              <p>
                {r.customer.name} owes <strong className="tabular">{formatGHS(r.customer.balance)}</strong> in total
              </p>
            )}
          </div>
        ) : (
          <div className="flex justify-between">
            <span>MoMo (confirmed)</span>
            <span>{r.payment.momo_reference ? `Ref ${r.payment.momo_reference}` : "no ref"}</span>
          </div>
        )}
        {r.reversal && (
          <div className="mt-2 rounded-lg bg-danger-soft p-2 font-sans text-sm text-danger">
            <p className="font-bold">{r.reversal.kind === "duplicate" ? "Removed: duplicate entry" : "Customer return"}</p>
            <p>Reason: {r.reversal.reason}</p>
            {r.reversal.kind === "return" && (
              <p>
                Refunded {formatGHS(r.reversal.refund_amount)}
                {r.reversal.refund_method ? ` by ${r.reversal.refund_method === "cash" ? "cash" : "MoMo"}` : ""} · goods{" "}
                {r.reversal.goods_returned ? "back in stock" : "not restocked"}
              </p>
            )}
            <p>
              By {r.reversal.actor_name}, {formatAccra(r.reversal.created_at)}
            </p>
          </div>
        )}
      </footer>
    </article>
  );
}
