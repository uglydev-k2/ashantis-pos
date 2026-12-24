"use client";
import { useCallback, useEffect, useState } from "react";
import { usePos } from "./PosProvider";
import { Badge, Button, Field, Notice, Segmented, Sheet, inputClass } from "./ui";
import { ReceiptView, SyncBadge, formatAccra, receiptName } from "./ReceiptView";
import { formatGHS, parseCedis, toCedisInput } from "@/lib/money";
import { describeError, toPosError } from "@/lib/api";
import { listReceipts, putLocalReceipt, getLocalReceipt } from "@/lib/offline/db";
import type { PaymentMethod, Receipt } from "@/lib/types";

interface Row {
  key: string;
  id: string | null;
  client_sale_id: string;
  receipt_no: number | null;
  receipt_code: string;
  sold_at: string;
  payment_method: PaymentMethod;
  total: number;
  status: string;
  cashier_name: string;
  local?: Receipt;
}

export function accraToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Accra" }).format(new Date());
}

export function ReceiptsScreen() {
  const { db, api, online, counts } = usePos();
  const [date, setDate] = useState(accraToday());
  const [method, setMethod] = useState<"all" | PaymentMethod>("all");
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [open, setOpen] = useState<Row | null>(null);

  const load = useCallback(async () => {
    if (!db) return;
    setLoading(true);
    const term = q.trim().replace(/^#/, "");
    const local = (await listReceipts(db)).filter(
      (r) =>
        (term ? String(r.receipt_no ?? "") === term || r.receipt_code.toLowerCase().includes(term.toLowerCase()) : r.business_date === date) &&
        (method === "all" || r.payment_method === method),
    );
    const out = new Map<string, Row>();
    for (const r of local) out.set(r.client_sale_id, { ...r, key: r.client_sale_id, local: r });
    setNote(null);
    if (online) {
      let query = api.sb
        .from("sales")
        .select("id, client_sale_id, receipt_no, receipt_code, sold_at, payment_method, total, status, cashier_name")
        .order("receipt_no", { ascending: false })
        .limit(200);
      if (term) query = /^\d+$/.test(term) ? query.eq("receipt_no", Number(term)) : query.ilike("receipt_code", `${term}%`);
      else query = query.eq("business_date", date);
      if (method !== "all") query = query.eq("payment_method", method);
      const { data, error } = await query;
      if (error) setNote(describeError(toPosError(error)));
      for (const s of (data as Row[]) ?? []) {
        const existing = out.get(s.client_sale_id);
        out.set(s.client_sale_id, { ...s, key: s.client_sale_id, local: existing?.local });
      }
    } else {
      setNote("Offline: showing receipts saved on this phone.");
    }
    setRows([...out.values()].sort((a, b) => b.sold_at.localeCompare(a.sold_at)));
    setLoading(false);
  }, [db, api, online, q, date, method]);

  useEffect(() => {
    const t = setTimeout(() => void load(), 200);
    return () => clearTimeout(t);
  }, [load, counts.pending]);

  const cash = rows.filter((r) => r.status === "completed" && r.payment_method === "cash").reduce((s, r) => s + r.total, 0);
  const momo = rows.filter((r) => r.status === "completed" && r.payment_method === "momo").reduce((s, r) => s + r.total, 0);
  const book = rows.filter((r) => r.status === "completed" && r.payment_method === "credit").reduce((s, r) => s + r.total, 0);

  return (
    <div className="mx-auto max-w-3xl space-y-3 p-3 md:p-4">
      <h1 className="font-display text-3xl font-semibold">Receipts</h1>
      <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
        <input type="search" aria-label="Receipt number or code" placeholder="Receipt # or code" className={inputClass} value={q} onChange={(e) => setQ(e.target.value)} />
        <input type="date" aria-label="Business date" className={inputClass} value={date} onChange={(e) => setDate(e.target.value)} disabled={!!q.trim()} />
      </div>
      <Segmented label="Payment method" value={method} onChange={setMethod} options={[{ value: "all", label: "All" }, { value: "cash", label: "Cash" }, { value: "momo", label: "MoMo" }, { value: "credit", label: "Book" }]} />
      {note && <Notice tone="warn">{note}</Notice>}
      <p className="text-sm text-muted" aria-live="polite">
        {loading ? "Loading…" : `${rows.length} receipt${rows.length === 1 ? "" : "s"} · cash ${formatGHS(cash)} · MoMo ${formatGHS(momo)}${book ? ` · on book ${formatGHS(book)}` : ""} (excluding reversed)`}
      </p>
      <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-card">
        {rows.map((r) => (
          <li key={r.key}>
            <button type="button" onClick={() => setOpen(r)} className="flex min-h-16 w-full items-center justify-between gap-2 px-4 py-3 text-left hover:bg-raised">
              <span>
                <span className="block font-bold">
                  {receiptName(r)} <span className="font-normal text-muted">· {r.receipt_code}</span>
                </span>
                <span className="text-sm text-muted">
                  {formatAccra(r.sold_at, false)} · {r.cashier_name}
                </span>
                <span className="mt-1 flex flex-wrap gap-1">
                  {r.local && <SyncBadge r={r.local} />}
                  {r.status === "reversed" && <Badge tone="danger">Reversed</Badge>}
                </span>
              </span>
              <span className="text-right">
                <span className={`tabular block text-lg font-bold ${r.status === "reversed" ? "line-through opacity-60" : ""}`}>{formatGHS(r.total)}</span>
                <Badge tone={r.payment_method === "momo" ? "momo" : r.payment_method === "credit" ? "warn" : "neutral"}>{r.payment_method === "momo" ? "MoMo" : r.payment_method === "credit" ? "Book" : "Cash"}</Badge>
              </span>
            </button>
          </li>
        ))}
        {!loading && rows.length === 0 && <li className="p-6 text-center text-muted">No receipts for this search.</li>}
      </ul>
      {open && <ReceiptDetail row={open} onClose={() => setOpen(null)} onChanged={load} />}
    </div>
  );
}

function ReceiptDetail({ row, onClose, onChanged }: { row: Row; onClose: () => void; onChanged: () => void }) {
  const { api, online, isOwner, db, pullCatalogue } = usePos();
  const [receipt, setReceipt] = useState<Receipt | null>(row.local ?? null);
  const [error, setError] = useState<string | null>(null);
  const [reversing, setReversing] = useState(false);

  useEffect(() => {
    if (!row.id || !online) return;
    let live = true;
    api
      .getReceipt(row.id)
      .then(async (r) => {
        if (!live) return;
        // Show the server copy, but never overwrite the phone's local sync markers.
        const local = db ? await getLocalReceipt(db, r.client_sale_id) : undefined;
        setReceipt({ ...r, sync: local?.sync ?? "synced" });
      })
      .catch((e) => live && setError(describeError(toPosError(e))));
    return () => {
      live = false;
    };
  }, [api, row.id, online, db]);

  const canReverse = isOwner && online && receipt && receipt.id && receipt.status === "completed";
  return (
    <Sheet
      title={`Receipt ${receiptName(row)}`}
      onClose={onClose}
      footer={
        canReverse ? (
          <Button variant="danger" className="w-full" onClick={() => setReversing(true)}>
            Reverse this sale…
          </Button>
        ) : undefined
      }
    >
      {error && <Notice tone="danger">{error}</Notice>}
      {receipt ? <ReceiptView r={receipt} /> : <p className="text-muted">{online ? "Loading…" : "Connect to view this receipt."}</p>}
      {isOwner && receipt && !receipt.id && <Notice tone="warn" className="mt-3">This sale has not reached the server yet. It can be reversed after it syncs.</Notice>}
      {reversing && receipt && (
        <ReverseForm
          receipt={receipt}
          onClose={() => setReversing(false)}
          onDone={async (r) => {
            setReceipt(r);
            setReversing(false);
            if (db && (await getLocalReceipt(db, r.client_sale_id))) await putLocalReceipt(db, { ...r, sync: "synced" });
            await pullCatalogue();
            onChanged();
          }}
        />
      )}
    </Sheet>
  );
}

function ReverseForm({ receipt, onClose, onDone }: { receipt: Receipt; onClose: () => void; onDone: (r: Receipt) => void }) {
  const { api } = usePos();
  const [kind, setKind] = useState<"duplicate" | "return">("duplicate");
  const [reason, setReason] = useState("");
  const [refund, setRefund] = useState(toCedisInput(receipt.total));
  const [refundMethod, setRefundMethod] = useState<"cash" | "momo" | "none">(receipt.payment_method === "credit" ? "none" : receipt.payment_method);
  const onBook = receipt.payment_method === "credit";
  const [goods, setGoods] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opId] = useState(() => crypto.randomUUID());
  const refundP = refundMethod === "none" ? 0 : parseCedis(refund);

  return (
    <Sheet
      title="Reverse sale"
      onClose={onClose}
      footer={
        <Button
          variant="danger"
          size="lg"
          className="w-full"
          disabled={busy || reason.trim().length < 3 || refundP === null}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              const r = await api.reverseSale({
                clientId: opId, saleId: receipt.id!, kind, reason: reason.trim(),
                refundAmount: kind === "return" ? refundP ?? 0 : 0,
                refundMethod: kind === "return" && refundMethod !== "none" && (refundP ?? 0) > 0 ? refundMethod : null,
                goodsReturned: kind === "duplicate" ? true : goods,
              });
              onDone(r);
            } catch (e) {
              setError(describeError(toPosError(e)));
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Saving…" : "Confirm reversal (cannot be undone)"}
        </Button>
      }
    >
      <div className="space-y-4">
        <p>
          Sale {receiptName(receipt)} · {formatGHS(receipt.total)} · {receipt.payment_method === "momo" ? "MoMo" : onBook ? `on book${receipt.customer ? ` for ${receipt.customer.name}` : ""}` : "cash"}. A sale can be reversed once, in full.
        </p>
        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-semibold">What happened?</legend>
          {(
            [
              ["duplicate", "Duplicate entry", "Recorded by mistake. The sale is removed and its stock deduction undone. No money is paid out."],
              ["return", "Customer return", "The customer brought goods back. Record what money went back and whether the goods return to stock."],
            ] as const
          ).map(([v, title, text]) => (
            <label key={v} className={`flex cursor-pointer gap-3 rounded-lg border-2 p-3 ${kind === v ? "border-danger bg-danger-soft" : "border-line bg-card"}`}>
              <input type="radio" name="rev-kind" className="mt-1 h-5 w-5" checked={kind === v} onChange={() => setKind(v)} />
              <span>
                <span className="block font-bold">{title}</span>
                <span className="text-sm">{text}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {kind === "return" && (
          <div className="space-y-3 rounded-lg border border-line bg-card p-3">
            {onBook ? (
              <Notice>This sale was on book, so no money was taken. Reversing it takes {formatGHS(receipt.total)} off what the customer owes; nothing is paid out.</Notice>
            ) : (
              <Segmented label="Money returned by" value={refundMethod} onChange={setRefundMethod} options={[{ value: "cash", label: "Cash from drawer" }, { value: "momo", label: "MoMo" }, { value: "none", label: "No refund" }]} />
            )}
            {refundMethod !== "none" && !onBook && (
              <Field label="Amount returned (GH₵)" error={refundP === null ? "Enter an amount like 60.00" : null}>
                {(id) => <input id={id} className={inputClass} inputMode="decimal" value={refund} onChange={(e) => setRefund(e.target.value)} />}
              </Field>
            )}
            <label className="flex min-h-12 items-center gap-3 font-semibold">
              <input type="checkbox" className="h-6 w-6" checked={goods} onChange={(e) => setGoods(e.target.checked)} />
              All goods came back and can be sold again
            </label>
            <p className="text-sm text-muted">Stock comes back using the quantities printed on the receipt, even if pack sizes changed since.</p>
          </div>
        )}
        <Field label="Reason (required)">{(id) => <input id={id} className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={kind === "duplicate" ? "Tapped complete twice" : "Wrong size bought"} />}</Field>
        {error && <Notice tone="danger">{error}</Notice>}
      </div>
    </Sheet>
  );
}
