"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { usePos } from "./PosProvider";
import { Badge, Button, Card, Field, Notice, Segmented, Sheet, inputClass } from "./ui";
import { formatAccra } from "./ReceiptView";
import { describeError, toPosError } from "@/lib/api";
import { formatGHS, parseCedis, toCedisInput } from "@/lib/money";
import { putCustomer } from "@/lib/offline/db";
import type { Customer, CustomerStatement, MoneyMethod } from "@/lib/types";

// ---------------------------------------------------------------------------
// Small helpers shared with the Sell screen
// ---------------------------------------------------------------------------

/** "0244123456" → "024 412 3456" */
export function formatPhone(phone: string | null | undefined) {
  if (!phone) return "";
  return phone.length === 10 ? `${phone.slice(0, 3)} ${phone.slice(3, 6)} ${phone.slice(6)}` : phone;
}

/** Ghana local number → international digits for WhatsApp ("0244123456" → "233244123456"). */
function whatsappNumber(phone: string) {
  if (phone.startsWith("0") && phone.length === 10) return `233${phone.slice(1)}`;
  if (phone.length === 9) return `233${phone}`;
  return phone;
}

/** "Auntie Ama (fish seller)" → "Auntie Ama": the name as you would say it to them. */
export function shortName(name: string) {
  return name.split("(")[0].trim() || name.trim();
}

export function reminderLink(c: Pick<Customer, "name" | "phone" | "balance">, shopName: string) {
  const text =
    `Hello ${shortName(c.name)}, this is ${shopName}. ` +
    `A friendly reminder that your book balance with us is ${formatGHS(c.balance)}. ` +
    `You can pay in the shop or by MoMo. Thank you!`;
  return `https://wa.me/${whatsappNumber(c.phone!)}?text=${encodeURIComponent(text)}`;
}

function sinceText(ts: string | null) {
  if (!ts) return null;
  const days = Math.floor((Date.now() - new Date(ts).getTime()) / 86_400_000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}

export function owesText(balance: number) {
  if (balance > 0) return `Owes ${formatGHS(balance)}`;
  if (balance < 0) return `Shop owes them ${formatGHS(-balance)}`;
  return "Paid up";
}

// ---------------------------------------------------------------------------
// Add / edit a customer (owner only, needs internet)
// ---------------------------------------------------------------------------
export function CustomerForm({ existing, onSaved, onCancel }: { existing?: Customer; onSaved: (c: Customer) => void; onCancel: () => void }) {
  const { api, db, refreshLocal, online } = usePos();
  const [name, setName] = useState(existing?.name ?? "");
  const [phone, setPhone] = useState(formatPhone(existing?.phone));
  const [limit, setLimit] = useState(toCedisInput(existing?.credit_limit ?? 100000));
  const [note, setNote] = useState(existing?.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clientId] = useState(() => crypto.randomUUID());
  const limitP = parseCedis(limit);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const saved = await api.saveCustomer({
        ...(existing ? { id: existing.id, active: existing.active } : { client_id: clientId }),
        name: name.trim(),
        phone: phone.trim() || null,
        credit_limit: limitP ?? 0,
        note: note.trim() || null,
      });
      if (db) await putCustomer(db, saved);
      await refreshLocal();
      onSaved(saved);
    } catch (e) {
      setError(describeError(toPosError(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      {!online && <Notice tone="warn">Adding or changing customers needs internet.</Notice>}
      <Field label="Name">{(id) => <input id={id} className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, or name and business" maxLength={80} autoComplete="off" />}</Field>
      <Field label="Phone (optional)" hint="Needed for WhatsApp reminders.">
        {(id) => <input id={id} className={inputClass} type="tel" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="024 412 3456" autoComplete="off" />}
      </Field>
      <Field label="Credit limit (GH₵)" hint="You are warned before a book sale takes them over this. 0 = cash only." error={limit && limitP === null ? "Enter an amount like 1000" : null}>
        {(id) => <input id={id} className={inputClass} inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} />}
      </Field>
      <Field label="Note (optional)">{(id) => <input id={id} className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Pays on Fridays" maxLength={200} />}</Field>
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="flex gap-2">
        <Button className="flex-1" onClick={save} disabled={busy || !online || !name.trim() || (!!limit && limitP === null)}>
          {busy ? "Saving…" : existing ? "Save changes" : "Add customer"}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The book: everyone, sorted by who owes most
// ---------------------------------------------------------------------------
export function CustomersScreen({ onBack }: { onBack: () => void }) {
  const { customers, isOwner, online, pullCatalogue } = usePos();
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    if (online) void pullCatalogue(); // fresh balances when the screen opens
  }, [online, pullCatalogue]);

  const owing = customers.filter((c) => c.balance > 0);
  const totalOwed = owing.reduce((s, c) => s + c.balance, 0);
  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return customers
      .filter((c) => words.every((w) => `${c.name} ${c.phone ?? ""}`.toLowerCase().includes(w.replace(/\s/g, ""))))
      .sort((a, b) => b.balance - a.balance || a.name.localeCompare(b.name));
  }, [customers, q]);
  const open = customers.find((c) => c.id === openId) ?? null;

  return (
    <div className="mx-auto max-w-3xl space-y-3 p-3 md:p-4">
      <div className="flex items-center gap-2">
        <Button size="sm" variant="ghost" onClick={onBack} aria-label="Back to More">
          ‹ Back
        </Button>
        <h1 className="font-display text-3xl font-semibold">Customer book</h1>
      </div>

      <Card className="flex items-center justify-between gap-3">
        <span>
          <span className="ledger-label block">Customers owe you</span>
          <span className="tabular text-3xl font-bold">{formatGHS(totalOwed)}</span>
        </span>
        <span className="text-right text-sm opacity-80">
          {owing.length} of {customers.length} customer{customers.length === 1 ? "" : "s"}
          <br />
          owing
        </span>
      </Card>

      {isOwner && (
        <Button className="w-full" variant="secondary" onClick={() => setAdding(true)} disabled={!online}>
          + Add customer{online ? "" : " (needs internet)"}
        </Button>
      )}
      {!isOwner && <p className="text-sm text-muted">Only the owner can sell on book. You can take payments customers bring in.</p>}

      {customers.length > 3 && (
        <input type="search" aria-label="Search customers" placeholder="Search name or phone" className={inputClass} value={q} onChange={(e) => setQ(e.target.value)} />
      )}

      <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-card">
        {shown.map((c) => {
          const last = sinceText(c.last_payment_at);
          return (
            <li key={c.id}>
              <button type="button" onClick={() => setOpenId(c.id)} className="flex min-h-16 w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-raised">
                <span className="min-w-0">
                  <span className="block truncate font-bold">{c.name}</span>
                  <span className="block text-sm text-muted">
                    {formatPhone(c.phone) || "No phone"}
                    {c.balance > 0 && ` · last paid ${last ?? "never"}`}
                  </span>
                  <span className="mt-1 flex flex-wrap gap-1">
                    {!c.active && <Badge tone="danger">Book stopped</Badge>}
                    {c.balance > c.credit_limit && <Badge tone="warn">Over limit</Badge>}
                  </span>
                </span>
                <span className={`tabular shrink-0 text-right text-lg font-bold ${c.balance > 0 ? "text-ink" : "text-ok"}`}>{c.balance > 0 ? formatGHS(c.balance) : "Paid up"}</span>
              </button>
            </li>
          );
        })}
        {shown.length === 0 && (
          <li className="p-6 text-center text-muted">
            {customers.length === 0 ? (isOwner ? "No customers yet. Add the people who buy on book." : "No customers yet.") : "No customer matches that search."}
          </li>
        )}
      </ul>

      {adding && (
        <Sheet title="Add customer" onClose={() => setAdding(false)}>
          <CustomerForm onSaved={() => setAdding(false)} onCancel={() => setAdding(false)} />
        </Sheet>
      )}
      {open && <CustomerDetail customer={open} onClose={() => setOpenId(null)} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// One customer: balance, history, payment, reminder, owner settings
// ---------------------------------------------------------------------------
function CustomerDetail({ customer, onClose }: { customer: Customer; onClose: () => void }) {
  const { api, online, isOwner, shop, shift, pullCatalogue, db, refreshLocal, toast } = usePos();
  const [statement, setStatement] = useState<CustomerStatement | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<"view" | "pay" | "edit">("view");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!online) return;
    try {
      setStatement(await api.customerStatement(customer.id));
      setLoadError(null);
    } catch (e) {
      setLoadError(describeError(toPosError(e)));
    }
  }, [api, customer.id, online]);

  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [load]);

  const c = customer;

  async function setActive(active: boolean) {
    setBusy(true);
    try {
      const saved = await api.saveCustomer({ id: c.id, name: c.name, phone: c.phone, credit_limit: c.credit_limit, note: c.note, active });
      if (db) await putCustomer(db, saved);
      await refreshLocal();
      toast(active ? `${c.name} can buy on book again` : `Selling on book to ${c.name} is stopped`);
    } catch (e) {
      toast(describeError(toPosError(e)), { tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title={c.name} onClose={onClose}>
      <div className="space-y-4">
        <div className="rounded-lg border-2 border-line bg-card p-4 text-center">
          <p className="text-sm text-muted">{c.balance > 0 ? "Owes" : c.balance < 0 ? "Shop owes them" : "Balance"}</p>
          <p className={`tabular text-4xl font-bold ${c.balance > 0 ? "" : "text-ok"}`}>{c.balance === 0 ? "Paid up" : formatGHS(Math.abs(c.balance))}</p>
          <p className="mt-1 text-sm text-muted">
            Limit {formatGHS(c.credit_limit)}
            {c.phone && ` · ${formatPhone(c.phone)}`}
          </p>
          {c.note && <p className="mt-1 text-sm">{c.note}</p>}
          <div className="mt-2 flex flex-wrap justify-center gap-1">
            {!c.active && <Badge tone="danger">Book stopped</Badge>}
            {c.balance > c.credit_limit && <Badge tone="warn">Over limit</Badge>}
          </div>
        </div>

        {mode === "view" && (
          <div className="grid gap-2 sm:grid-cols-2">
            <Button size="lg" onClick={() => setMode("pay")} disabled={c.balance <= 0}>
              Record payment
            </Button>
            {c.phone && c.balance > 0 ? (
              <a
                href={reminderLink(c, shop?.name ?? "the shop")}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-14 items-center justify-center rounded-lg border border-line-strong bg-card px-5 text-lg font-semibold hover:bg-raised"
              >
                WhatsApp reminder
              </a>
            ) : (
              <p className="self-center text-center text-sm text-muted">{c.phone ? "Nothing owed: no reminder needed." : "Add a phone number to send WhatsApp reminders."}</p>
            )}
            {isOwner && (
              <>
                <Button variant="secondary" onClick={() => setMode("edit")} disabled={!online}>
                  Edit name, phone or limit
                </Button>
                <Button variant={c.active ? "danger" : "secondary"} onClick={() => setActive(!c.active)} disabled={!online || busy}>
                  {c.active ? "Stop selling on book" : "Allow selling on book again"}
                </Button>
              </>
            )}
          </div>
        )}

        {mode === "pay" && (
          <PaymentForm
            customer={c}
            hasShift={!!shift}
            onCancel={() => setMode("view")}
            onDone={async (balance) => {
              setMode("view");
              toast(balance > 0 ? `Payment saved. ${c.name} now owes ${formatGHS(balance)}` : `Payment saved. ${c.name} is paid up`);
              await pullCatalogue();
              await load();
            }}
          />
        )}

        {mode === "edit" && (
          <CustomerForm
            existing={c}
            onCancel={() => setMode("view")}
            onSaved={() => {
              setMode("view");
              toast("Customer saved");
            }}
          />
        )}

        <section aria-label="History">
          <h3 className="mb-2 font-bold">History</h3>
          {!online && <Notice tone="warn">Connect to the internet to see this customer&apos;s history.</Notice>}
          {loadError && <Notice tone="danger">{loadError}</Notice>}
          {online && !statement && !loadError && <p className="text-muted">Loading…</p>}
          {statement && statement.entries.length === 0 && <p className="text-muted">Nothing on the book yet.</p>}
          {statement && statement.entries.length > 0 && (
            <ul className="divide-y divide-line rounded-lg border border-line bg-card">
              {statement.entries.map((e) => (
                <li key={`${e.type}-${e.id}`} className="flex items-start justify-between gap-3 px-3 py-2">
                  <span className="min-w-0">
                    <span className="block font-semibold">
                      {e.type === "sale" ? `Bought on book${e.receipt_no ? ` · #${e.receipt_no}` : ""}` : `Paid ${e.method === "momo" ? "by MoMo" : "cash"}`}
                      {e.status === "reversed" && (
                        <>
                          {" "}
                          <Badge tone="danger">Reversed</Badge>
                        </>
                      )}
                    </span>
                    {e.items && <span className="block text-sm">{e.items}</span>}
                    <span className="block text-xs text-muted">
                      {formatAccra(e.at)} · {e.by}
                      {e.momo_reference ? ` · ref ${e.momo_reference}` : ""}
                    </span>
                  </span>
                  <span className={`tabular shrink-0 font-bold ${e.type === "payment" ? "text-ok" : ""} ${e.status === "reversed" ? "line-through opacity-60" : ""}`}>
                    {e.type === "payment" ? "−" : "+"}
                    {formatGHS(e.amount)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Sheet>
  );
}

function PaymentForm({ customer, hasShift, onCancel, onDone }: { customer: Customer; hasShift: boolean; onCancel: () => void; onDone: (balance: number) => void }) {
  const { api, online } = usePos();
  const [method, setMethod] = useState<MoneyMethod>("cash");
  const [amount, setAmount] = useState(toCedisInput(customer.balance));
  const [ref, setRef] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opId] = useState(() => crypto.randomUUID()); // same id on retry: a double tap records one payment
  const amountP = parseCedis(amount);
  const tooMuch = amountP !== null && amountP > customer.balance;

  return (
    <div className="space-y-3 rounded-lg border-2 border-brand bg-card p-3">
      <h3 className="font-bold">Payment from {customer.name}</h3>
      {!online && <Notice tone="warn">Recording a payment needs internet.</Notice>}
      {!hasShift && <Notice tone="warn">Open a shift first: payments are counted in the shift, like sales.</Notice>}
      <Segmented label="Paid by" value={method} onChange={setMethod} options={[{ value: "cash", label: "Cash" }, { value: "momo", label: "MoMo" }]} />
      <Field label="Amount (GH₵)" hint={`They owe ${formatGHS(customer.balance)}. Part payments are fine.`} error={amount && amountP === null ? "Enter an amount like 20 or 20.50" : tooMuch ? `That is more than the ${formatGHS(customer.balance)} owed.` : null}>
        {(id) => <input id={id} className={`${inputClass} tabular text-2xl font-bold`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}
      </Field>
      {method === "momo" && (
        <Field label="MoMo reference (optional)">{(id) => <input id={id} className={inputClass} value={ref} onChange={(e) => setRef(e.target.value.slice(0, 60))} placeholder="Transaction ID from the SMS" />}</Field>
      )}
      {method === "momo" && <p className="text-sm text-muted">Only save once the money shows in the shop wallet.</p>}
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="flex gap-2">
        <Button
          size="lg"
          className="flex-1"
          disabled={busy || !online || !hasShift || !amountP || amountP <= 0 || tooMuch}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              const r = await api.recordCustomerPayment(opId, customer.id, method, amountP!, method === "momo" ? ref.trim() || undefined : undefined);
              onDone(r.balance);
            } catch (e) {
              setError(describeError(toPosError(e)));
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Saving…" : `Save payment${amountP ? ` · ${formatGHS(amountP)}` : ""}`}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
