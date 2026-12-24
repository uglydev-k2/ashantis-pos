"use client";
import { useMemo, useRef, useState } from "react";
import { usePos } from "./PosProvider";
import { useBasket } from "./BasketProvider";
import { Badge, Button, Field, Icon, LedgerRow, Notice, ProductPhoto, Segmented, Sheet, Stepper, inputClass } from "./ui";
import { receiptName } from "./ReceiptView";
import { formatGHS, parseCedis, quickTenders, toCedisInput } from "@/lib/money";
import { activeUnits, itemLabel, plural, productTitle, stockBreakdown, unitLabel } from "@/lib/units";
import { changeDue, findShortages } from "@/lib/basket";
import { checkout } from "@/lib/checkout";
import { describeError, toPosError, PosError } from "@/lib/api";
import { basePrice, hasPrice } from "@/lib/stockSheet";
import type { PriceTier, Product, Receipt } from "@/lib/types";
import { CustomerForm, formatPhone, owesText, shortName } from "./CustomersScreen";
import type { Tab } from "./PosApp";

export function SellScreen({ goTo }: { goTo: (t: Tab) => void }) {
  const { shift, deviceId, isOwner, api, toast, refreshLocal } = usePos();
  const basket = useBasket();
  const [basketOpen, setBasketOpen] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);

  if (!shift) {
    return (
      <div className="mx-auto max-w-lg p-4">
        <Notice tone="warn" className="text-base">
          No shift is open. Open a shift with the cash float before selling.
        </Notice>
        <Button className="mt-4 w-full" size="lg" onClick={() => goTo("shift")}>
          Go to Shift
        </Button>
      </div>
    );
  }
  if (shift.device_id !== deviceId) {
    return (
      <div className="mx-auto max-w-lg space-y-4 p-4">
        <Notice tone="warn" className="text-base">
          The open shift is held by another phone. The pilot allows one checkout phone per shop.
        </Notice>
        {isOwner && (
          <Button
            className="w-full"
            onClick={async () => {
              try {
                await api.moveShiftToDevice(shift.id, deviceId);
                await refreshLocal();
                toast("This phone now holds the shift.");
              } catch (e) {
                toast(describeError(toPosError(e)), { tone: "danger" });
              }
            }}
          >
            Move the shift to this phone
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="md:grid md:grid-cols-[1fr_minmax(340px,400px)] md:items-start">
      <Catalogue />
      {/* Wide screens: basket always visible beside the catalogue */}
      <aside className="sticky top-10 hidden max-h-[calc(100dvh-3rem)] overflow-y-auto border-l border-line bg-card md:block" aria-label="Basket">
        <BasketPanel onDone={setReceipt} />
      </aside>

      {/* Phones: persistent basket button */}
      {basket.itemCount > 0 && (
        <div className="fixed inset-x-0 bottom-[4.25rem] z-30 px-3 pb-2 md:hidden">
          <button
            type="button"
            onClick={() => setBasketOpen(true)}
            className="flex min-h-16 w-full items-center justify-between rounded-lg bg-ink px-4 text-paper shadow-[0_-6px_20px_rgba(26,26,26,0.2)]"
            aria-label={`Open basket: ${basket.itemCount} items, total ${formatGHS(basket.total)}`}
          >
            <span className="flex items-center gap-2 text-base font-bold">
              <span className="tabular rounded bg-paper px-2 py-0.5 text-sm text-ink">{basket.itemCount}</span>
              Basket
              {basket.state.payment.momoWaitingSince && <Badge tone="momo">MoMo pending</Badge>}
            </span>
            <span className="flex items-center gap-1">
              <span className="tabular text-xl font-bold">{formatGHS(basket.total)}</span>
              <Icon name="chevron" size={20} />
            </span>
          </button>
        </div>
      )}
      {basketOpen && (
        <Sheet title="Basket" onClose={() => setBasketOpen(false)}>
          <BasketPanel
            onDone={(r) => {
              setBasketOpen(false);
              setReceipt(r);
            }}
          />
        </Sheet>
      )}
      {receipt && (
        <Sheet
          title={receipt.sync === "pending" ? "Sale saved on this phone" : "Sale complete"}
          onClose={() => setReceipt(null)}
          footer={
            <Button size="lg" className="w-full" onClick={() => setReceipt(null)} data-autofocus>
              Next customer
            </Button>
          }
        >
          {receipt.sync === "pending" && (
            <Notice tone="warn" className="mb-3">
              Saved on this phone. It will upload automatically when the connection returns.
            </Notice>
          )}
          {receipt.payment.method === "cash" && (
            <div className="mb-4 rounded-lg border-2 border-ok bg-ok-soft px-4 py-3 text-center">
              <p className="ledger-label !text-ok">Give change</p>
              <p className="tabular text-3xl font-bold text-ok">{formatGHS(receipt.payment.change_given)}</p>
            </div>
          )}
          <p className="tabular text-center text-lg">
            {receipt.lines.reduce((n, l) => n + l.quantity, 0)} item{receipt.lines.reduce((n, l) => n + l.quantity, 0) === 1 ? "" : "s"} · <strong>{formatGHS(receipt.total)}</strong> ·{" "}
            {receipt.payment.method === "cash" ? "Cash" : receipt.payment.method === "momo" ? "MoMo" : `On book${receipt.customer ? ` for ${receipt.customer.name}` : ""}`}
          </p>
          <p className="tabular mt-1 text-center text-sm text-muted">Sale {receiptName(receipt)}</p>
        </Sheet>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Catalogue
// ---------------------------------------------------------------------------
function Catalogue() {
  const { products } = usePos();
  const basket = useBasket();
  const { toast } = usePos();
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<string>("fav");
  const [picking, setPicking] = useState<Product | null>(null);
  const live = useMemo(() => products.filter((p) => !p.archived && activeUnits(p).length > 0), [products]);
  const categories = useMemo(() => [...new Set(live.map((p) => p.category))].sort(), [live]);
  const hasFav = live.some((p) => p.favourite);
  const effectiveCat = cat === "fav" && !hasFav ? "all" : cat;
  const shown = live.filter((p) => {
    const text = `${p.name} ${p.variant} ${p.category}`.toLowerCase();
    if (q.trim()) return q.toLowerCase().split(/\s+/).every((w) => text.includes(w));
    if (effectiveCat === "fav") return p.favourite;
    if (effectiveCat === "all") return true;
    return p.category === effectiveCat;
  });

  const add = (p: Product, unitId: string, tier: PriceTier) => {
    basket.add(p.id, unitId, tier);
    const u = p.units.find((x) => x.id === unitId)!;
    toast(`Added ${itemLabel(p, u)}${tier === "wholesale" ? " (wholesale)" : ""}`, { undo: () => basket.undoAdd(p.id, unitId, tier) });
  };

  /** One way to sell it: add straight away. Otherwise ask which unit and price. */
  const choose = (p: Product) => {
    const units = activeUnits(p);
    const tiers = Object.keys(units[0].prices);
    if (units.length === 1 && tiers.length === 1) add(p, units[0].id, tiers[0] as PriceTier);
    else setPicking(p);
  };

  return (
    <section className="p-3 md:p-4" aria-label="Products">
      <div className="sticky top-[2.1rem] z-20 -mx-3 bg-paper px-3 pb-2 pt-1 md:top-8">
        <label htmlFor="product-search" className="sr-only">
          Search products
        </label>
        <div className="relative">
        <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
        <input
          id="product-search"
          type="search"
          placeholder="Name or model code"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            const code = q.trim().toLowerCase();
            const hit = code ? (live.find((p) => p.variant.toLowerCase() === code) ?? (shown.length === 1 ? shown[0] : null)) : null;
            if (!hit || hit.stock_on_hand <= 0 || !hasPrice(hit)) return;
            choose(hit);
            setQ("");
          }}
          className={`${inputClass} pl-11 text-lg`}
          autoComplete="off"
        />
        </div>
        {!q && (
          <div className="mt-2 flex gap-2 overflow-x-auto pb-1" role="tablist" aria-label="Product groups">
            {[...(hasFav ? [{ id: "fav", label: "Favourites" }] : []), { id: "all", label: "All" }, ...categories.map((c) => ({ id: c, label: c }))].map((c) => (
              <button
                key={c.id}
                type="button"
                role="tab"
                aria-selected={effectiveCat === c.id}
                onClick={() => setCat(c.id)}
                className={`flex min-h-10 shrink-0 items-center gap-1.5 rounded-md border px-3.5 text-sm font-semibold ${effectiveCat === c.id ? "border-ink bg-ink text-paper" : "border-line bg-card text-muted hover:text-ink"}`}
              >
                {c.id === "fav" && <Icon name="star" size={16} />}
                {c.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {shown.length === 0 && <p className="p-6 text-center text-muted">{live.length ? "No products match." : "No products yet. The owner can add them under Stock."}</p>}
      <ul className="grid grid-cols-2 gap-2 lg:grid-cols-3 xl:grid-cols-4">
        {shown.map((p) => {
          const price = basePrice(p);
          const priced = hasPrice(p);
          const out = p.stock_on_hand <= 0;
          const low = !out && p.stock_on_hand <= p.low_stock_threshold;
          return (
            <li key={p.id}>
              <button
                type="button"
                onClick={() => choose(p)}
                disabled={out || !priced}
                className="flex h-full w-full flex-col overflow-hidden rounded-lg border border-line bg-card text-left transition-colors hover:border-ink active:bg-raised disabled:cursor-not-allowed disabled:hover:border-line"
              >
                <ProductPhoto product={p} width={384} className={`aspect-[4/3] w-full !rounded-none ${out || !priced ? "opacity-45" : ""}`} />
                <span className="flex w-full flex-1 flex-col gap-0.5 border-t border-line p-3">
                  <span className="font-semibold leading-snug">{p.name}</span>
                  {p.variant && <span className="tabular text-sm text-muted">{p.variant}</span>}
                  <span className="mt-auto flex w-full flex-wrap items-baseline justify-between gap-x-2 pt-1.5">
                    <span className="tabular text-lg font-bold">{price !== null ? formatGHS(price) : priced ? "Choose unit" : <span className="text-sm text-danger">No price yet</span>}</span>
                    <span className={`tabular text-sm ${out ? "font-bold text-danger" : low ? "font-bold text-warn" : "text-muted"}`}>
                      {out ? "Out of stock" : low ? `Only ${p.stock_on_hand} left` : `${p.stock_on_hand} left`}
                    </span>
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {picking && (
        <UnitPicker
          product={picking}
          onClose={() => setPicking(null)}
          onPick={(unitId, tier) => {
            add(picking, unitId, tier);
            setPicking(null);
          }}
        />
      )}
    </section>
  );
}

function UnitPicker({ product, onClose, onPick }: { product: Product; onClose: () => void; onPick: (unitId: string, tier: PriceTier) => void }) {
  return (
    <Sheet title={productTitle(product)} onClose={onClose}>
      <p className="mb-3 text-sm text-muted">
        In stock: <strong className="tabular text-ink">{product.stock_on_hand} {plural(product.base_unit, product.stock_on_hand)}</strong> ({stockBreakdown(product, product.stock_on_hand)})
      </p>
      <ul className="flex flex-col gap-3">
        {activeUnits(product).map((u) => {
          const enough = product.stock_on_hand >= u.base_qty;
          return (
            <li key={u.id} className="rounded-lg border border-line bg-card p-3">
              <p className="mb-2 flex items-center gap-2 text-lg font-bold">
                <UnitChip baseQty={u.base_qty} label={unitLabel(u, product.base_unit)} />
                {!enough && <Badge tone="danger">not enough stock</Badge>}
              </p>
              <div className="grid grid-cols-2 gap-2">
                {(["retail", "wholesale"] as const).map((tier) =>
                  u.prices[tier] ? (
                    <Button key={tier} variant={tier === "retail" ? "primary" : "secondary"} size="lg" disabled={!enough} onClick={() => onPick(u.id, tier)} className="flex-col !gap-0">
                      <span className="text-xs font-semibold capitalize opacity-80">{tier}</span>
                      <span className="tabular text-xl font-bold">{formatGHS(u.prices[tier])}</span>
                    </Button>
                  ) : null,
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </Sheet>
  );
}

/** Visually distinct chip: multi-unit packs are dark, single pieces are light. */
export function UnitChip({ baseQty, label }: { baseQty: number; label: string }) {
  return (
    <span className={`inline-flex items-center rounded px-2 py-0.5 text-[13px] font-semibold ${baseQty > 1 ? "bg-ink text-paper" : "border border-line-strong text-ink"}`}>
      {label}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Basket + payment
// ---------------------------------------------------------------------------
function BasketPanel({ onDone }: { onDone: (r: Receipt) => void }) {
  const pos = usePos();
  const basket = useBasket();
  const { resolved, total, state } = basket;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const shortages = findShortages(resolved);
  const method = state.payment.method;
  const tendered = parseCedis(state.payment.tenderedText);
  const change = changeDue(total, tendered);

  async function complete() {
    if (busyRef.current) return; // double tap guard (the checkout id is the server-side guard)
    busyRef.current = true;
    setBusy(true);
    setError(null);
    basket.markAttempted();
    try {
      const connected = pos.online && pos.serverReachable;
      const res = await checkout(pos.db!, connected ? pos.api : null, {
        clientSaleId: state.clientSaleId,
        resolved,
        payment:
          method === "cash"
            ? { method: "cash", tendered: tendered ?? undefined }
            : method === "credit"
              ? {
                  method: "credit",
                  customer: pos.customers.find((c) => c.id === state.payment.customerId) ?? null,
                  overLimitOk: !!state.payment.overLimitOk,
                }
              : { method: "momo", momoConfirmed: true, momoReference: state.payment.momoReference.trim() },
        shift: pos.shift,
        deviceId: pos.deviceId,
        me: pos.me!,
        shop: pos.shop!,
        online: connected,
      });
      basket.finish();
      await pos.refreshLocal();
      onDone(res.receipt);
      if (!res.savedOffline) {
        pos.noteReachable(true);
        void pos.pullCatalogue();
      } else if (pos.online) pos.noteReachable(false);
    } catch (e) {
      const err = toPosError(e);
      setError(describeError(err));
      if (err instanceof PosError && err.code === "INSUFFICIENT_STOCK") void pos.pullCatalogue();
      // The server knows a newer balance than this phone: refresh so the limit warning shows it.
      if (err instanceof PosError && (err.code === "OVER_CREDIT_LIMIT" || err.code === "CUSTOMER_INACTIVE")) void pos.pullCatalogue();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  if (resolved.length === 0) {
    return (
      <div className="p-4">
        <h2 className="ledger-label">Basket</h2>
        <p className="mt-3 border-y border-line py-6 text-center text-muted">Empty. Tap a product to add it.</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 p-1 md:p-4">
      <div className="flex items-center justify-between">
        <h2 className="ledger-label hidden md:block">Basket</h2>
        {confirmClear ? (
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold">Clear all items?</span>
            <Button size="sm" variant="danger" onClick={() => { basket.clear(); setConfirmClear(false); }}>Yes, clear</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmClear(false)}>Keep</Button>
          </div>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => setConfirmClear(true)} disabled={!!state.payment.momoWaitingSince}>
            Clear basket
          </Button>
        )}
      </div>

      <ul className="flex flex-col divide-y divide-line border-y border-line" aria-label="Basket lines">
        {resolved.map((r) => {
          const short = shortages.find((s) => s.product_id === r.product.id);
          return (
            <li key={r.line.key} className={`py-3 ${short ? "-mx-2 rounded-md bg-danger-soft px-2" : ""}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-semibold leading-tight">{r.product.name}</p>
                  <p className="tabular text-sm text-muted">{r.product.variant}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    <UnitChip baseQty={r.unit.base_qty} label={unitLabel(r.unit, r.product.base_unit)} />
                    {r.line.tier !== "retail" && <Badge tone={r.line.tier === "custom" ? "warn" : "brand"}>{r.line.tier}</Badge>}
                  </div>
                  <p className="tabular mt-1 text-sm text-muted">
                    {r.unitPrice === null ? <span className="font-bold text-danger">No {r.line.tier} price — change tier</span> : `${formatGHS(r.unitPrice)} each`}
                  </p>
                </div>
                <button type="button" onClick={() => basket.remove(r.line.key)} className="min-h-11 rounded-lg px-3 text-sm font-bold text-danger underline" aria-label={`Remove ${itemLabel(r.product, r.unit)}`} disabled={!!state.payment.momoWaitingSince}>
                  Remove
                </button>
              </div>
              <div className="mt-2 flex items-center justify-between gap-2">
                <Stepper label={`Quantity of ${itemLabel(r.product, r.unit)}`} value={r.line.quantity} min={1} onChange={(n) => basket.setQty(r.line.key, n)} />
                <span className="tabular text-lg font-bold">{formatGHS(r.lineTotal)}</span>
              </div>
              <TierControl line={r} disabled={!!state.payment.momoWaitingSince} />
              {short && (
                <p className="mt-1 text-sm font-semibold text-danger" role="alert">
                  Only {short.available} {plural(short.base_unit, short.available)} in stock; basket needs {short.requested}.
                </p>
              )}
            </li>
          );
        })}
      </ul>

      <div className="flex items-baseline justify-between border-b-2 border-ink pb-2">
        <span className="text-sm font-semibold text-muted">Total · {basket.itemCount} item{basket.itemCount === 1 ? "" : "s"}</span>
        <span className="tabular text-3xl font-bold">{formatGHS(total)}</span>
      </div>

      {!method && (
        <div className={`grid gap-2 ${pos.isOwner ? "grid-cols-3" : "grid-cols-2"}`}>
          <Button size="lg" onClick={() => basket.setPayment({ method: "cash" })} disabled={shortages.length > 0}>
            Cash
          </Button>
          <Button size="lg" variant="momo" onClick={() => basket.setPayment({ method: "momo" })} disabled={shortages.length > 0}>
            MoMo
          </Button>
          {pos.isOwner && (
            <Button size="lg" variant="accent" onClick={() => basket.setPayment({ method: "credit", overLimitOk: false })} disabled={shortages.length > 0}>
              Book
            </Button>
          )}
        </div>
      )}

      {method === "cash" && (
        <div className="flex flex-col gap-3 rounded-lg border border-brand/60 bg-card p-3">
          <div className="flex items-center justify-between">
            <h3 className="ledger-label !text-brand">Cash payment</h3>
            <Button size="sm" variant="ghost" onClick={() => basket.setPayment({ method: null, tenderedText: "" })}>
              Change method
            </Button>
          </div>
          <Field label="Amount received (GH₵)" error={state.payment.tenderedText && tendered === null ? "Enter an amount like 20 or 20.50" : null}>
            {(id) => (
              <input id={id} inputMode="decimal" className={`${inputClass} tabular text-2xl font-bold`} value={state.payment.tenderedText} onChange={(e) => basket.setPayment({ tenderedText: e.target.value })} placeholder="0.00" />
            )}
          </Field>
          <div className="flex flex-wrap gap-2">
            {quickTenders(total).map((v) => (
              <Button key={v} size="sm" variant="secondary" onClick={() => basket.setPayment({ tenderedText: toCedisInput(v) })}>
                {v === total ? "Exact" : formatGHS(v)}
              </Button>
            ))}
          </div>
          {tendered !== null && tendered < total && (
            <p className="font-bold text-danger" role="alert">
              Not enough: {formatGHS(total - tendered)} short.
            </p>
          )}
          {change !== null && (
            <p className="tabular text-2xl font-bold text-ok" aria-live="polite">
              Change: {formatGHS(change)}
            </p>
          )}
          <Button size="lg" onClick={complete} disabled={busy || change === null || shortages.length > 0}>
            {busy ? "Saving…" : `Complete cash sale · ${formatGHS(total)}`}
          </Button>
        </div>
      )}

      {method === "momo" && <MomoPanel total={total} busy={busy} onComplete={complete} blocked={shortages.length > 0} />}
      {method === "credit" && <BookPanel total={total} busy={busy} onComplete={complete} blocked={shortages.length > 0} />}

      {error && <Notice tone="danger">{error}</Notice>}
    </div>
  );
}

function TierControl({ line, disabled }: { line: ReturnType<typeof useBasket>["resolved"][number]; disabled: boolean }) {
  const { isOwner } = usePos();
  const basket = useBasket();
  const [custom, setCustom] = useState("");
  const tiers: { value: PriceTier; label: string }[] = [];
  if (line.unit.prices.retail) tiers.push({ value: "retail", label: `Retail ${formatGHS(line.unit.prices.retail)}` });
  if (line.unit.prices.wholesale) tiers.push({ value: "wholesale", label: `Wholesale ${formatGHS(line.unit.prices.wholesale)}` });
  if (isOwner) tiers.push({ value: "custom", label: "Custom" });
  if (tiers.length < 2 || disabled) return null;
  return (
    <div className="mt-2 space-y-2">
      <Segmented label="Price" value={line.line.tier} options={tiers} onChange={(t) => basket.setTier(line.line.key, t, line.line.customPrice)} />
      {line.line.tier === "custom" && (
        <div className="flex gap-2">
          <input aria-label="Custom unit price in cedis (owner only)" inputMode="decimal" className={inputClass} placeholder="Agreed price, e.g. 1150" value={custom} onChange={(e) => setCustom(e.target.value)} />
          <Button variant="secondary" onClick={() => basket.setTier(line.line.key, "custom", parseCedis(custom) ?? undefined)}>
            Set
          </Button>
        </div>
      )}
    </div>
  );
}

function MomoPanel({ total, busy, onComplete, blocked }: { total: number; busy: boolean; onComplete: () => void; blocked: boolean }) {
  const { shop } = usePos();
  const basket = useBasket();
  const p = basket.state.payment;
  const waiting = !!p.momoWaitingSince;
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-momo/60 bg-momo-soft p-3">
      <div className="flex items-center justify-between">
        <h3 className="ledger-label !text-momo">Mobile Money</h3>
        {!waiting && (
          <Button size="sm" variant="ghost" onClick={() => basket.setPayment({ method: null })}>
            Change method
          </Button>
        )}
      </div>
      <p className="text-base">
        Customer sends <strong className="tabular text-lg">{formatGHS(total)}</strong> to the shop wallet
        {shop?.momo_wallet ? (
          <>
            : <strong>{shop.momo_wallet}</strong>
          </>
        ) : (
          "."
        )}
      </p>
      {!waiting ? (
        <Button size="lg" variant="momo" onClick={() => basket.setPayment({ momoWaitingSince: new Date().toISOString() })} disabled={blocked}>
          Customer is sending — wait for it
        </Button>
      ) : (
        <>
          <Notice tone="warn">
            Waiting since {new Date(p.momoWaitingSince!).toLocaleTimeString("en-GB", { timeZone: "Africa/Accra", hour: "2-digit", minute: "2-digit" })}. Not a sale yet: nothing is recorded until you
            confirm. You can leave the app to check the wallet; this basket stays here.
          </Notice>
          <Field label="MoMo reference (optional)">
            {(id) => <input id={id} className={inputClass} value={p.momoReference} onChange={(e) => basket.setPayment({ momoReference: e.target.value.slice(0, 60) })} placeholder="Transaction ID from the SMS" />}
          </Field>
          <Button size="lg" variant="momo" onClick={onComplete} disabled={busy || blocked}>
            {busy ? "Saving…" : (
              <>
                <Icon name="check" />
                {`Money received in shop wallet · ${formatGHS(total)}`}
              </>
            )}
          </Button>
          <Button variant="ghost" onClick={() => basket.setPayment({ momoWaitingSince: null, momoReference: "", method: null })}>
            Cancel MoMo (money did not arrive)
          </Button>
        </>
      )}
    </div>
  );
}

/** Owner only: the customer takes the goods now and pays later. Works offline for customers already on this phone. */
function BookPanel({ total, busy, onComplete, blocked }: { total: number; busy: boolean; onComplete: () => void; blocked: boolean }) {
  const { customers, isOwner, online } = usePos();
  const basket = useBasket();
  const p = basket.state.payment;
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState(false);
  const chosen = customers.find((c) => c.id === p.customerId) ?? null;

  if (!isOwner) {
    return <Notice tone="warn">Only the owner can sell on book.</Notice>;
  }

  const header = (
    <div className="flex items-center justify-between">
      <h3 className="ledger-label !text-accent">Book: pay later</h3>
      <Button size="sm" variant="ghost" onClick={() => basket.setPayment({ method: null, customerId: null, overLimitOk: false })}>
        Change method
      </Button>
    </div>
  );

  if (adding) {
    return (
      <div className="flex flex-col gap-3 rounded-lg border border-accent/60 bg-accent-soft p-3">
        {header}
        <CustomerForm
          onCancel={() => setAdding(false)}
          onSaved={(c) => {
            setAdding(false);
            basket.setPayment({ customerId: c.id, overLimitOk: false });
          }}
        />
      </div>
    );
  }

  if (!chosen) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = customers
      .filter((c) => words.every((w) => `${c.name} ${c.phone ?? ""}`.toLowerCase().includes(w)))
      .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name))
      .slice(0, 8);
    return (
      <div className="flex flex-col gap-3 rounded-lg border border-accent/60 bg-accent-soft p-3">
        {header}
        <p>Who is taking these goods on book?</p>
        {customers.length > 0 && (
          <input type="search" aria-label="Find customer" placeholder="Name or phone" className={inputClass} value={q} onChange={(e) => setQ(e.target.value)} />
        )}
        <ul className="flex flex-col gap-2" aria-label="Customers">
          {matches.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                onClick={() => basket.setPayment({ customerId: c.id, overLimitOk: false })}
                className="flex min-h-14 w-full items-center justify-between gap-2 rounded-lg border border-line bg-card px-3 text-left hover:border-accent"
              >
                <span className="min-w-0">
                  <span className="block truncate font-bold">{c.name}</span>
                  <span className="block text-sm text-muted">{formatPhone(c.phone) || "No phone"}</span>
                </span>
                <span className="tabular shrink-0 text-right text-sm font-semibold">
                  {c.active ? owesText(c.balance) : <Badge tone="danger">Book stopped</Badge>}
                </span>
              </button>
            </li>
          ))}
          {customers.length > 0 && matches.length === 0 && <li className="text-sm text-muted">No customer matches.</li>}
        </ul>
        <Button variant="secondary" onClick={() => setAdding(true)} disabled={!online}>
          + New customer{online ? "" : " (needs internet)"}
        </Button>
      </div>
    );
  }

  const after = chosen.balance + total;
  const over = after > chosen.credit_limit;
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-accent/60 bg-accent-soft p-3">
      {header}
      <div className="rounded-lg bg-card p-3">
        <div className="flex items-start justify-between gap-2">
          <span>
            <span className="block text-lg font-bold">{chosen.name}</span>
            <span className="text-sm text-muted">{formatPhone(chosen.phone) || "No phone"}</span>
          </span>
          <Button size="sm" variant="ghost" onClick={() => basket.setPayment({ customerId: null, overLimitOk: false })}>
            Change
          </Button>
        </div>
        <div className="mt-2 space-y-1 text-base">
          <LedgerRow label="Owes now" value={formatGHS(chosen.balance)} />
          <LedgerRow label="This sale" value={`+ ${formatGHS(total)}`} />
          <LedgerRow className="border-t border-line pt-1 text-lg font-bold" label="Will owe" value={formatGHS(after)} />
          <LedgerRow className="text-sm text-muted" label="Credit limit" value={formatGHS(chosen.credit_limit)} />
        </div>
      </div>
      {!chosen.active ? (
        <Notice tone="danger">Selling on book to {chosen.name} is stopped. Allow it again from More → Customer book.</Notice>
      ) : (
        over && (
          <>
            <Notice tone="warn">
              This takes {chosen.name} {formatGHS(after - chosen.credit_limit)} over their {formatGHS(chosen.credit_limit)} limit.
            </Notice>
            <label className="flex min-h-12 items-center gap-3 font-semibold">
              <input type="checkbox" className="h-6 w-6" checked={!!p.overLimitOk} onChange={(e) => basket.setPayment({ overLimitOk: e.target.checked })} />
              Sell anyway
            </label>
          </>
        )
      )}
      <Button size="lg" variant="accent" onClick={onComplete} disabled={busy || blocked || !chosen.active || (over && !p.overLimitOk)}>
        {busy ? "Saving…" : `Put ${formatGHS(total)} on ${shortName(chosen.name)}'s book`}
      </Button>
    </div>
  );
}
