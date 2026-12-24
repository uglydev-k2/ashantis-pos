"use client";
import { useCallback, useEffect, useState } from "react";
import { usePos } from "./PosProvider";
import { Badge, Button, Card, Field, Notice, Segmented, Sheet, inputClass } from "./ui";
import { ReceiptView, formatAccra } from "./ReceiptView";
import { formatGHS, parseCedis } from "@/lib/money";
import { describeError, toPosError } from "@/lib/api";
import { listOutbox, getLocalReceipt, type OutboxItem } from "@/lib/offline/db";
import { acceptAsRecorded } from "@/lib/offline/sync";
import type { Receipt, ShiftTotals } from "@/lib/types";

interface CashMove {
  id: string;
  kind: "in" | "out";
  amount: number;
  reason: string;
  actor_name: string;
  created_at: string;
}

export function ShiftScreen() {
  const { shift, online } = usePos();
  return (
    <div className="mx-auto max-w-3xl space-y-4 p-3 md:p-4">
      <h1 className="font-display text-3xl font-semibold">Shift</h1>
      <SyncPanel />
      {shift ? <OpenShift /> : online ? <OpenShiftForm /> : <Notice tone="warn">Opening a shift needs a connection.</Notice>}
      <RecentShifts />
    </div>
  );
}

function OpenShiftForm() {
  const { api, deviceId, pullCatalogue, toast } = usePos();
  const [float, setFloat] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opId] = useState(() => crypto.randomUUID());
  const amount = parseCedis(float);
  return (
    <Card className="space-y-3">
      <h2 className="text-lg font-bold">Open a shift</h2>
      <p className="text-muted">Count the cash in the drawer before the first sale. This phone becomes the shop&apos;s checkout phone for the shift.</p>
      <Field label="Opening float (GH₵)" error={float && amount === null ? "Enter an amount like 100 or 100.00" : error}>
        {(id) => <input id={id} className={`${inputClass} text-2xl font-bold`} inputMode="decimal" value={float} onChange={(e) => setFloat(e.target.value)} placeholder="0.00" />}
      </Field>
      <Button
        size="lg"
        className="w-full"
        disabled={busy || amount === null}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await api.openShift(opId, amount!, deviceId);
            await pullCatalogue();
            toast("Shift open. Ready to sell.");
          } catch (e) {
            setError(describeError(toPosError(e)));
          } finally {
            setBusy(false);
          }
        }}
      >
        Open shift
      </Button>
    </Card>
  );
}

function Row({ label, value, strong, tone }: { label: string; value: string; strong?: boolean; tone?: "danger" | "ok" }) {
  return (
    <div className={`flex items-baseline py-1.5 ${strong ? "text-lg font-bold" : ""}`}>
      <dt className="min-w-0">{label}</dt>
      <span className="min-w-4 flex-1" aria-hidden="true" />
      <dd className={`tabular shrink-0 ${tone === "danger" ? "text-danger" : tone === "ok" ? "text-ok" : ""}`}>{value}</dd>
    </div>
  );
}

export function TotalsList({ t, counted }: { t: ShiftTotals; counted?: number | null }) {
  const variance = counted != null ? counted - t.expected_cash : t.variance;
  return (
    <dl className="divide-y divide-line">
      <Row label="Opening float" value={formatGHS(t.opening_float)} />
      <Row label={`Cash sales${t.duplicates_removed ? ` (${t.duplicates_removed} duplicate removed)` : ""}`} value={`+ ${formatGHS(t.cash_sales)}`} />
      {t.credit_repaid_cash > 0 && <Row label="Book payments in cash" value={`+ ${formatGHS(t.credit_repaid_cash)}`} />}
      <Row label="Cash refunds" value={`− ${formatGHS(t.cash_refunds)}`} />
      <Row label="Cash put in" value={`+ ${formatGHS(t.cash_in)}`} />
      <Row label="Withdrawals" value={`− ${formatGHS(t.cash_out)}`} />
      <Row label="Expected cash in drawer" value={formatGHS(t.expected_cash)} strong />
      {counted != null && <Row label="Counted cash" value={formatGHS(counted)} strong />}
      {variance != null && (
        <Row
          label="Variance"
          value={variance === 0 ? "Balanced" : variance < 0 ? `${formatGHS(-variance)} short` : `${formatGHS(variance)} over`}
          strong
          tone={variance === 0 ? "ok" : "danger"}
        />
      )}
      <Row label="MoMo sales (wallet, not drawer)" value={formatGHS(t.momo_sales)} />
      {t.momo_refunds > 0 && <Row label="MoMo refunds" value={formatGHS(t.momo_refunds)} />}
      {t.credit_repaid_momo > 0 && <Row label="Book payments by MoMo (wallet)" value={formatGHS(t.credit_repaid_momo)} />}
      {t.credit_sales > 0 && <Row label="Sold on book (no money taken)" value={formatGHS(t.credit_sales)} />}
      {t.earlier_shift_corrections > 0 && <Row label="Duplicates removed from earlier shifts (no drawer effect)" value={formatGHS(t.earlier_shift_corrections)} />}
      <Row label="Sales" value={String(t.sale_count)} />
    </dl>
  );
}

function OpenShift() {
  const { shift, api, online, counts, deviceId, toast, pullCatalogue, me } = usePos();
  const [totals, setTotals] = useState<ShiftTotals | null>(null);
  const [moves, setMoves] = useState<CashMove[]>([]);
  const [cashForm, setCashForm] = useState(false);
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!shift || !online) return;
    try {
      setTotals(await api.shiftSummary(shift.id));
      const { data } = await api.sb.from("cash_movements").select("id, kind, amount, reason, actor_name, created_at").eq("shift_id", shift.id).order("created_at", { ascending: false });
      setMoves((data as CashMove[]) ?? []);
      setError(null);
    } catch (e) {
      setError(describeError(toPosError(e)));
    }
  }, [shift, online, api]);
  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [load, counts.pending]);

  if (!shift) return null;
  const pending = counts.pending + counts.conflicts;
  return (
    <>
      <Card className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-bold">Shift open</h2>
          <Badge tone={shift.device_id === deviceId ? "ok" : "warn"}>{shift.device_id === deviceId ? "This phone" : "Another phone"}</Badge>
        </div>
        <p className="text-sm text-muted">
          Opened {formatAccra(shift.opened_at)} · business date {shift.business_date} · signed in as {me?.display_name}
        </p>
        {!online && <Notice tone="warn">Offline: drawer totals refresh when the connection returns. Sales keep saving on this phone.</Notice>}
        {counts.pending > 0 && online && <Notice tone="warn">{counts.pending} sale(s) on this phone are not in these totals yet.</Notice>}
        {error && <Notice tone="danger">{error}</Notice>}
        {totals && <TotalsList t={totals} />}
        <div className="grid grid-cols-2 gap-2 pt-2">
          <Button variant="secondary" onClick={() => setCashForm(true)} disabled={!online}>
            Cash in / out
          </Button>
          <Button onClick={() => setClosing(true)} disabled={!online}>
            Close shift…
          </Button>
        </div>
      </Card>

      {moves.length > 0 && (
        <Card>
          <h3 className="mb-2 font-bold">Drawer log</h3>
          <ul className="divide-y divide-line text-sm">
            {moves.map((m) => (
              <li key={m.id} className="flex justify-between gap-2 py-2">
                <span>
                  <strong>{m.kind === "in" ? "Cash in" : "Withdrawal"}</strong> · {m.reason}
                  <span className="block text-xs text-muted">
                    {formatAccra(m.created_at)} · {m.actor_name}
                  </span>
                </span>
                <span className={`tabular font-bold ${m.kind === "out" ? "text-danger" : "text-ok"}`}>
                  {m.kind === "out" ? "−" : "+"} {formatGHS(m.amount)}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {cashForm && <CashMoveForm shiftId={shift.id} onClose={() => setCashForm(false)} onDone={load} />}
      {closing && totals && (
        <CloseForm
          totals={totals}
          pending={pending}
          onClose={() => setClosing(false)}
          onClosed={async () => {
            setClosing(false);
            await pullCatalogue();
            toast("Shift closed. Totals are saved and locked.");
          }}
        />
      )}
    </>
  );
}

function CashMoveForm({ shiftId, onClose, onDone }: { shiftId: string; onClose: () => void; onDone: () => void }) {
  const { api, toast } = usePos();
  const [kind, setKind] = useState<"in" | "out">("out");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opId] = useState(() => crypto.randomUUID());
  const p = parseCedis(amount);
  return (
    <Sheet
      title="Cash in / out of drawer"
      onClose={onClose}
      footer={
        <Button
          size="lg"
          className="w-full"
          disabled={busy || !p || reason.trim().length < 3}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await api.cashMovement(opId, shiftId, kind, p!, reason.trim());
              toast(`${kind === "in" ? "Cash in" : "Withdrawal"} of ${formatGHS(p!)} recorded`);
              onDone();
              onClose();
            } catch (e) {
              setError(describeError(toPosError(e)));
            } finally {
              setBusy(false);
            }
          }}
        >
          Record {kind === "in" ? "cash in" : "withdrawal"}
        </Button>
      }
    >
      <div className="space-y-4">
        <Segmented label="Direction" value={kind} onChange={setKind} options={[{ value: "out", label: "Take cash out" }, { value: "in", label: "Put cash in" }]} />
        <Field label="Amount (GH₵)">{(id) => <input id={id} className={`${inputClass} text-2xl font-bold`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
        <Field label="Reason (required)" hint="Recorded with your name and the time.">
          {(id) => <input id={id} className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={kind === "out" ? "Paid the delivery driver" : "Extra change from owner"} />}
        </Field>
        {error && <Notice tone="danger">{error}</Notice>}
      </div>
    </Sheet>
  );
}

function CloseForm({ totals, pending, onClose, onClosed }: { totals: ShiftTotals; pending: number; onClose: () => void; onClosed: () => void }) {
  const { api, shift } = usePos();
  const [counted, setCounted] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ShiftTotals | null>(null);
  const c = parseCedis(counted);
  if (result) {
    return (
      <Sheet title="Shift closed" onClose={onClosed} footer={<Button size="lg" className="w-full" onClick={onClosed}>Done</Button>}>
        <TotalsList t={result} counted={result.counted_cash} />
      </Sheet>
    );
  }
  return (
    <Sheet
      title="Close shift"
      onClose={onClose}
      footer={
        <Button
          size="lg"
          className="w-full"
          disabled={busy || c === null || pending > 0}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              setResult(await api.closeShift(shift!.id, c!, pending, note));
            } catch (e) {
              setError(describeError(toPosError(e)));
            } finally {
              setBusy(false);
            }
          }}
        >
          Close shift and lock totals
        </Button>
      }
    >
      <div className="space-y-4">
        {pending > 0 && <Notice tone="danger">{pending} sale(s) on this phone have not synced. Resolve them above before closing.</Notice>}
        <Field label="Cash counted in drawer (GH₵)">
          {(id) => <input id={id} className={`${inputClass} text-2xl font-bold`} inputMode="decimal" value={counted} onChange={(e) => setCounted(e.target.value)} placeholder="0.00" />}
        </Field>
        <TotalsList t={totals} counted={c} />
        <Field label="Note (optional)">{(id) => <input id={id} className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} />}</Field>
        {error && <Notice tone="danger">{error}</Notice>}
      </div>
    </Sheet>
  );
}

function SyncPanel() {
  const { db, counts, online, syncNow, syncing, syncMessage, isOwner, refreshLocal } = usePos();
  const [items, setItems] = useState<OutboxItem[]>([]);
  const [view, setView] = useState<Receipt | null>(null);
  useEffect(() => {
    if (!db) return;
    let live = true;
    listOutbox(db).then((x) => live && setItems(x));
    return () => {
      live = false;
    };
  }, [db, counts.pending, counts.conflicts]);
  if (items.length === 0 && !syncMessage) return null;
  const conflicts = items.filter((i) => i.status === "conflict");
  return (
    <Card className={`space-y-3 ${conflicts.length ? "border-2 border-danger" : ""}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-bold">Sales on this phone</h2>
        <Button onClick={() => void syncNow(true)} disabled={syncing || !online || items.length === 0}>
          {syncing ? "Uploading…" : "Retry upload now"}
        </Button>
      </div>
      <p className="text-sm">
        {items.length === 0 ? "All sales are on the server." : `${counts.pending} waiting to sync${counts.conflicts ? ` · ${counts.conflicts} need attention` : ""}.`}{" "}
        {!online && items.length > 0 && "They upload automatically when the connection returns."}
      </p>
      {syncMessage && <Notice tone="info">{syncMessage}</Notice>}
      {conflicts.map((i) => (
        <div key={i.client_sale_id} className="space-y-2 rounded-lg border border-danger/40 bg-danger-soft p-3">
          <p className="font-bold text-danger">
            Code {i.payload.receipt_code} · {formatAccra(i.payload.sold_at)}
          </p>
          <p className="text-sm">{i.last_error?.message}</p>
          <p className="text-sm text-muted">
            The customer already has this receipt. It stays on the phone until resolved; it will not be deleted.{" "}
            {i.last_error?.code === "INSUFFICIENT_STOCK" && "If the goods really left the shop, record the missing delivery or a count correction under Stock, then retry."}
            {i.last_error?.code === "CATALOGUE_CHANGED" && (isOwner ? "As owner you can accept the price/pack size printed on the receipt." : "Ask the owner to sign in on this phone and accept it.")}
            {i.last_error?.code === "OWNER_ONLY" && "The owner must sign in on this phone to approve it."}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={async () => setView((await getLocalReceipt(db!, i.client_sale_id)) ?? null)}>
              View receipt
            </Button>
            {isOwner && i.last_error?.code === "CATALOGUE_CHANGED" && (
              <Button
                size="sm"
                onClick={async () => {
                  await acceptAsRecorded(db!, i);
                  await refreshLocal();
                  await syncNow(true);
                }}
                disabled={!online}
              >
                Accept as printed &amp; upload
              </Button>
            )}
          </div>
        </div>
      ))}
      {view && (
        <Sheet title="Receipt on this phone" onClose={() => setView(null)}>
          <ReceiptView r={view} />
        </Sheet>
      )}
    </Card>
  );
}

function RecentShifts() {
  const { api, online, isOwner, shift } = usePos();
  const [rows, setRows] = useState<(ShiftTotals & { id: string })[]>([]);
  useEffect(() => {
    if (!online || !isOwner) return;
    let live = true;
    api.sb
      .from("shifts")
      .select("id, status, opening_float, business_date, opened_at, closed_at, counted_cash, expected_cash, variance, cash_sales, momo_sales, credit_sales, cash_refunds, momo_refunds, cash_in, cash_out, sale_count")
      .eq("status", "closed")
      .order("closed_at", { ascending: false })
      .limit(10)
      .then(({ data }) => live && setRows((data as never[]) ?? []));
    return () => {
      live = false;
    };
  }, [api, online, isOwner, shift]);
  if (!isOwner || rows.length === 0) return null;
  return (
    <Card>
      <h2 className="mb-2 text-lg font-bold">Closed shifts</h2>
      <ul className="divide-y divide-line text-sm">
        {rows.map((r) => (
          <li key={r.id} className="flex justify-between gap-2 py-2">
            <span>
              <strong>{r.business_date}</strong> · closed {formatAccra(r.closed_at)}
              <span className="block text-muted">
                Cash {formatGHS(r.cash_sales)} · MoMo {formatGHS(r.momo_sales)}
                {r.credit_sales ? ` · book ${formatGHS(r.credit_sales)}` : ""} · {r.sale_count} sales
              </span>
            </span>
            <span className="text-right">
              <span className="tabular block">expected {formatGHS(r.expected_cash)}</span>
              <span className={`tabular font-bold ${r.variance ? "text-danger" : "text-ok"}`}>
                {r.variance === 0 ? "balanced" : (r.variance ?? 0) < 0 ? `${formatGHS(-(r.variance ?? 0))} short` : `${formatGHS(r.variance)} over`}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
