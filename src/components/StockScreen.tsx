"use client";
import { useEffect, useMemo, useState } from "react";
import { usePos } from "./PosProvider";
import { Badge, Button, Card, Field, Notice, ProductPhoto, Segmented, Sheet, Stepper, inputClass } from "./ui";
import { UnitChip } from "./SellScreen";
import { CountSheet, DeliverySheet, LoadCatalogueCard } from "./StockSheets";
import { basePrice, hasPrice, stockSummary } from "@/lib/stockSheet";
import { formatGHS, parseCedis, toCedisInput } from "@/lib/money";
import { activeUnits, plural, productTitle, receivePreview, stockBreakdown, unitLabel } from "@/lib/units";
import { describeError, toPosError } from "@/lib/api";
import { formatAccra } from "./ReceiptView";
import type { Product } from "@/lib/types";

type Mode = { kind: "detail" | "receive" | "adjust" | "edit" | "count" | "delivery"; product: Product | null } | null;

export function StockScreen() {
  const { products, isOwner, online } = usePos();
  const [q, setQ] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [lowOnly, setLowOnly] = useState(false);
  const [mode, setMode] = useState<Mode>(null);
  const list = products
    .filter((p) => (showArchived ? p.archived : !p.archived))
    .filter((p) => !lowOnly || p.stock_on_hand <= p.low_stock_threshold)
    .filter((p) => q.toLowerCase().split(/\s+/).every((w) => `${p.name} ${p.variant} ${p.category}`.toLowerCase().includes(w)));
  const totals = stockSummary(products);
  const lowCount = products.filter((p) => !p.archived && p.stock_on_hand <= p.low_stock_threshold).length;

  return (
    <div className="mx-auto max-w-4xl space-y-3 p-3 md:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-display text-3xl font-semibold">Stock</h1>
        {isOwner && (
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setMode({ kind: "delivery", product: null })} disabled={!online}>
              Receive delivery
            </Button>
            <Button variant="secondary" onClick={() => setMode({ kind: "count", product: null })} disabled={!online}>
              Count stock
            </Button>
            <Button variant="secondary" onClick={() => setMode({ kind: "edit", product: null })} disabled={!online}>
              New product
            </Button>
          </div>
        )}
      </div>
      {isOwner && !online && <Notice tone="warn">Receiving, adjustments and product changes need a connection. Selling still works offline.</Notice>}
      {isOwner && <LoadCatalogueCard />}
      {products.length > 0 && (
        <dl className={`grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-line bg-line ${isOwner ? "sm:grid-cols-4" : "sm:grid-cols-3"}`}>
          {isOwner && <Figure label="Stock at selling price" value={formatGHS(totals.value)} note={totals.unpriced ? `${totals.unpriced} without a price not included` : undefined} />}
          <Figure label="Items on hand" value={totals.items.toLocaleString("en-GB")} />
          <Figure label="Running low" value={String(totals.low)} tone={totals.low ? "text-warn" : ""} />
          <Figure label="Out of stock" value={String(totals.out)} tone={totals.out ? "text-danger" : ""} />
        </dl>
      )}
      <input type="search" aria-label="Search stock" placeholder="Name or model code" className={inputClass} value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant={lowOnly ? "primary" : "secondary"} onClick={() => setLowOnly(!lowOnly)} aria-pressed={lowOnly}>
          Low or out ({lowCount})
        </Button>
        {isOwner && (
          <Button size="sm" variant={showArchived ? "primary" : "secondary"} onClick={() => setShowArchived(!showArchived)} aria-pressed={showArchived}>
            Archived
          </Button>
        )}
      </div>
      <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-card">
        {list.map((p) => {
          const low = p.stock_on_hand <= p.low_stock_threshold;
          return (
            <li key={p.id}>
              <button type="button" onClick={() => setMode({ kind: "detail", product: p })} className="flex min-h-16 w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-raised">
                <span className="flex min-w-0 items-center gap-3">
                  <ProductPhoto product={p} className="h-14 w-14" />
                  <span className="min-w-0">
                    <span className="block font-bold leading-tight">{p.name}</span>
                    <span className="tabular block text-sm text-muted">{p.variant}</span>
                    <span className="block text-sm text-muted">
                      {p.category} · {hasPrice(p) ? formatGHS(basePrice(p)) : <strong className="text-danger">No price yet</strong>}
                    </span>
                  </span>
                </span>
                <span className="shrink-0 text-right">
                  <span className={`tabular block text-lg font-bold ${p.stock_on_hand <= 0 ? "text-danger" : low ? "text-warn" : ""}`}>
                    {p.stock_on_hand} <span className="text-sm font-semibold">{plural(p.base_unit, p.stock_on_hand)}</span>
                  </span>
                  {activeUnits(p).length > 1 && <span className="text-xs text-muted">{stockBreakdown(p, p.stock_on_hand)}</span>}
                  {low && !p.archived && (
                    <span className="block">
                      <Badge tone={p.stock_on_hand > 0 ? "warn" : "danger"}>{p.stock_on_hand > 0 ? "Low" : "Out"}</Badge>
                    </span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
        {list.length === 0 && <li className="p-6 text-center text-muted">Nothing here.</li>}
      </ul>

      {mode?.kind === "detail" && mode.product && <ProductDetail product={mode.product} onClose={() => setMode(null)} onAction={(k) => setMode({ kind: k, product: mode.product })} />}
      {mode?.kind === "count" && <CountSheet onClose={() => setMode(null)} />}
      {mode?.kind === "delivery" && <DeliverySheet onClose={() => setMode(null)} />}
      {mode?.kind === "receive" && <ReceiveForm initial={mode.product} onClose={() => setMode(null)} />}
      {mode?.kind === "adjust" && mode.product && <AdjustForm product={mode.product} onClose={() => setMode(null)} />}
      {mode?.kind === "edit" && <ProductEditor product={mode.product} onClose={() => setMode(null)} />}
    </div>
  );
}

function Figure({ label, value, note, tone = "" }: { label: string; value: string; note?: string; tone?: string }) {
  return (
    <div className="bg-card p-3">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className={`tabular text-xl font-bold ${tone}`}>{value}</dd>
      {note && <dd className="text-xs text-muted">{note}</dd>}
    </div>
  );
}

interface Movement {
  id: number;
  kind: string;
  qty_delta: number;
  balance_after: number;
  unit_name: string | null;
  unit_base_qty: number | null;
  unit_qty: number | null;
  reason: string | null;
  actor_name: string;
  created_at: string;
}

const KIND_LABEL: Record<string, string> = {
  opening: "Opening stock", delivery: "Delivery", sale: "Sale", reversal: "Reversal", damage: "Damage",
  count_correction: "Count correction", adjustment: "Adjustment", web_order: "Website order", web_cancel: "Website order cancelled", web_sync: "Website",
};

function ProductDetail({ product, onClose, onAction }: { product: Product; onClose: () => void; onAction: (k: "receive" | "adjust" | "edit") => void }) {
  const { isOwner, online, api, toast, pullCatalogue } = usePos();
  const [moves, setMoves] = useState<Movement[] | null>(null);
  useEffect(() => {
    if (!isOwner || !online) return;
    let live = true;
    api.sb
      .from("stock_movements")
      .select("id, kind, qty_delta, balance_after, unit_name, unit_base_qty, unit_qty, reason, actor_name, created_at")
      .eq("product_id", product.id)
      .order("id", { ascending: false })
      .limit(50)
      .then(({ data }) => live && setMoves((data as Movement[]) ?? []));
    return () => {
      live = false;
    };
  }, [api, product.id, isOwner, online]);

  return (
    <Sheet title={productTitle(product)} onClose={onClose} wide>
      <div className="space-y-4">
        {product.image_url && <ProductPhoto product={product} width={640} className="h-56 w-full border border-line" />}
        <Card>
          <p className="text-sm text-muted">On hand (this device&apos;s view)</p>
          <p className="tabular text-3xl font-bold">
            {product.stock_on_hand} {plural(product.base_unit, product.stock_on_hand)}
          </p>
          <p className="text-muted">{stockBreakdown(product, product.stock_on_hand)} · low-stock alert at {product.low_stock_threshold}</p>
          {product.archived && <Badge tone="warn">Archived</Badge>}
        </Card>
        <div>
          <h3 className="mb-2 font-bold">Selling units and prices</h3>
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-line">
                <th className="py-2">Unit</th>
                <th className="py-2 text-right">Retail</th>
                <th className="py-2 text-right">Wholesale</th>
              </tr>
            </thead>
            <tbody>
              {product.units.filter((u) => u.active).map((u) => (
                <tr key={u.id} className="border-b border-line/60">
                  <td className="py-2"><UnitChip baseQty={u.base_qty} label={unitLabel(u, product.base_unit)} /></td>
                  <td className="tabular py-2 text-right">{u.prices.retail ? formatGHS(u.prices.retail) : "—"}</td>
                  <td className="tabular py-2 text-right">{u.prices.wholesale ? formatGHS(u.prices.wholesale) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {isOwner && (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Button onClick={() => onAction("receive")} disabled={!online}>Receive</Button>
            <Button variant="secondary" onClick={() => onAction("adjust")} disabled={!online}>Damage / count</Button>
            <Button variant="secondary" onClick={() => onAction("edit")} disabled={!online}>Edit &amp; prices</Button>
            <Button
              variant={product.archived ? "secondary" : "danger"}
              disabled={!online}
              onClick={async () => {
                try {
                  await api.setArchived(product.id, !product.archived);
                  await pullCatalogue();
                  toast(product.archived ? "Product restored" : "Product archived; its history is kept");
                  onClose();
                } catch (e) {
                  toast(describeError(toPosError(e)), { tone: "danger" });
                }
              }}
            >
              {product.archived ? "Restore" : "Archive"}
            </Button>
          </div>
        )}
        {isOwner && (
          <div>
            <h3 className="mb-2 font-bold">Stock history</h3>
            {!online && <p className="text-sm text-muted">Connect to see the stock ledger.</p>}
            {moves && moves.length === 0 && <p className="text-sm text-muted">No movements yet.</p>}
            <ul className="divide-y divide-line text-sm">
              {moves?.map((m) => (
                <li key={m.id} className="flex justify-between gap-2 py-2">
                  <span>
                    <strong>{KIND_LABEL[m.kind] ?? m.kind}</strong>
                    {m.unit_qty && m.unit_base_qty && m.unit_base_qty > 1 ? ` · ${m.unit_qty} ${plural(m.unit_name ?? "", m.unit_qty)} × ${m.unit_base_qty}` : ""}
                    {m.reason ? ` · ${m.reason}` : ""}
                    <span className="block text-xs text-muted">{formatAccra(m.created_at)} · {m.actor_name}</span>
                  </span>
                  <span className="tabular shrink-0 text-right">
                    <span className={m.qty_delta < 0 ? "font-bold text-danger" : "font-bold text-ok"}>{m.qty_delta > 0 ? "+" : ""}{m.qty_delta}</span>
                    <span className="block text-xs text-muted">bal {m.balance_after}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Sheet>
  );
}

function ReceiveForm({ initial, onClose }: { initial: Product | null; onClose: () => void }) {
  const { products, api, toast, pullCatalogue } = usePos();
  const live = products.filter((p) => !p.archived);
  const [productId, setProductId] = useState(initial?.id ?? live[0]?.id ?? "");
  const product = products.find((p) => p.id === productId);
  const units = product ? activeUnits(product) : [];
  const [unitId, setUnitId] = useState(() => (initial ? [...activeUnits(initial)].sort((a, b) => b.base_qty - a.base_qty)[0]?.id : "") ?? "");
  const unit = units.find((u) => u.id === unitId) ?? [...units].sort((a, b) => b.base_qty - a.base_qty)[0];
  const [qty, setQty] = useState(1);
  const [kind, setKind] = useState<"delivery" | "opening">("delivery");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opId] = useState(() => crypto.randomUUID());

  return (
    <Sheet
      title="Receive stock"
      onClose={onClose}
      footer={
        <Button
          size="lg"
          className="w-full"
          disabled={!product || !unit || qty <= 0 || busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              const r = await api.receiveStock(opId, product!.id, unit!.id, qty, kind, note);
              await pullCatalogue();
              toast(`${productTitle(product!)}: +${r.added} ${plural(product!.base_unit, r.added)}, now ${r.balance}`);
              onClose();
            } catch (e) {
              setError(describeError(toPosError(e)));
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Saving…" : "Add to stock"}
        </Button>
      }
    >
      <div className="space-y-4">
        <Field label="Product">
          {(id) => (
            <select id={id} className={inputClass} value={productId} onChange={(e) => { setProductId(e.target.value); setUnitId(""); }}>
              {live.map((p) => (
                <option key={p.id} value={p.id}>{productTitle(p)}</option>
              ))}
            </select>
          )}
        </Field>
        {product && (
          <fieldset>
            <legend className="mb-1 text-sm font-semibold">Received as</legend>
            <div className="flex flex-wrap gap-2">
              {units.map((u) => (
                <button key={u.id} type="button" aria-pressed={unit?.id === u.id} onClick={() => setUnitId(u.id)} className={`min-h-12 rounded-lg border-2 px-4 font-bold ${unit?.id === u.id ? "border-ink bg-ink text-paper" : "border-line-strong bg-card"}`}>
                  {unitLabel(u, product.base_unit)}
                </button>
              ))}
            </div>
          </fieldset>
        )}
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-semibold">How many {unit ? plural(unit.name, 2) : ""}?</span>
          <Stepper label="Quantity received" value={qty} min={1} onChange={setQty} />
        </div>
        {product && unit && (
          <p className="rounded-lg bg-ok-soft p-3 text-center text-xl font-bold text-ok" aria-live="polite">
            {receivePreview(qty, unit, product.base_unit)}
          </p>
        )}
        <Segmented label="Type" value={kind} onChange={setKind} options={[{ value: "delivery", label: "Delivery" }, { value: "opening", label: "Opening stock" }]} />
        <Field label="Note (optional)">{(id) => <input id={id} className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Supplier, invoice no." />}</Field>
        {error && <Notice tone="danger">{error}</Notice>}
      </div>
    </Sheet>
  );
}

function AdjustForm({ product, onClose }: { product: Product; onClose: () => void }) {
  const { api, toast, pullCatalogue } = usePos();
  const [kind, setKind] = useState<"damage" | "count_correction">("damage");
  const [qty, setQty] = useState(kind === "damage" ? 1 : product.stock_on_hand);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opId] = useState(() => crypto.randomUUID());
  const delta = kind === "damage" ? -qty : qty - product.stock_on_hand;
  return (
    <Sheet
      title={`Adjust · ${productTitle(product)}`}
      onClose={onClose}
      footer={
        <Button
          size="lg"
          className="w-full"
          disabled={busy || reason.trim().length < 3 || (kind === "damage" && qty <= 0)}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              const r = await api.adjustStock(opId, product.id, kind, qty, reason.trim());
              await pullCatalogue();
              toast(`Recorded. ${productTitle(product)} now ${r.balance} ${plural(product.base_unit, r.balance)}.`);
              onClose();
            } catch (e) {
              setError(describeError(toPosError(e)));
            } finally {
              setBusy(false);
            }
          }}
        >
          Record adjustment
        </Button>
      }
    >
      <div className="space-y-4">
        <Segmented label="Adjustment type" value={kind} onChange={(k) => { setKind(k); setQty(k === "damage" ? 1 : product.stock_on_hand); }} options={[{ value: "damage", label: "Damaged / lost" }, { value: "count_correction", label: "Physical count" }]} />
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-semibold">{kind === "damage" ? `${plural(product.base_unit, 2)} removed` : `${plural(product.base_unit, 2)} counted on shelf`}</span>
          <Stepper label={kind === "damage" ? "Quantity removed" : "Quantity counted"} value={qty} min={0} onChange={setQty} />
        </div>
        <p className="rounded-lg bg-paper p-3 text-center text-lg font-bold" aria-live="polite">
          {product.stock_on_hand} → {product.stock_on_hand + delta} {plural(product.base_unit, product.stock_on_hand + delta)} ({delta >= 0 ? "+" : ""}{delta})
        </p>
        <Field label="Reason (required)" hint="E.g. “Lid broken in transit”, “Shop display”.">
          {(id) => <input id={id} className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} />}
        </Field>
        {error && <Notice tone="danger">{error}</Notice>}
      </div>
    </Sheet>
  );
}

interface EditUnit {
  id?: string;
  name: string;
  base_qty: number;
  is_base: boolean;
  active: boolean;
  retail: string;
  wholesale: string;
  originalBaseQty?: number;
}

function ProductEditor({ product, onClose }: { product: Product | null; onClose: () => void }) {
  const { api, toast, pullCatalogue, products } = usePos();
  const [name, setName] = useState(product?.name ?? "");
  const [variant, setVariant] = useState(product?.variant ?? "");
  const [category, setCategory] = useState(product?.category ?? "General");
  const [baseUnit, setBaseUnit] = useState(product?.base_unit ?? "piece");
  const [low, setLow] = useState(product?.low_stock_threshold ?? 3);
  const [photo, setPhoto] = useState(product?.image_url ?? "");
  const [fav, setFav] = useState(product?.favourite ?? false);
  const [units, setUnits] = useState<EditUnit[]>(() =>
    product
      ? product.units.filter((u) => u.active).map((u) => ({
          id: u.id, name: u.name, base_qty: u.base_qty, is_base: u.is_base, active: true, originalBaseQty: u.base_qty,
          retail: u.prices.retail ? toCedisInput(u.prices.retail) : "", wholesale: u.prices.wholesale ? toCedisInput(u.prices.wholesale) : "",
        }))
      : [{ name: "piece", base_qty: 1, is_base: true, active: true, retail: "", wholesale: "" }],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const categories = useMemo(() => [...new Set(products.map((p) => p.category))], [products]);
  const conversionChanged = units.some((u) => u.originalBaseQty && u.originalBaseQty !== u.base_qty);

  const set = (i: number, patch: Partial<EditUnit>) => setUnits((us) => us.map((u, j) => (j === i ? { ...u, ...patch } : u)));

  async function save() {
    setError(null);
    const bad = units.find((u) => (u.retail && parseCedis(u.retail) === null) || (u.wholesale && parseCedis(u.wholesale) === null));
    if (bad) return setError(`Check the prices for "${bad.name}" (e.g. 3.50).`);
    if (units.some((u) => !u.retail && !u.wholesale)) return setError("Every selling unit needs at least one price.");
    if (photo.trim() && !/^https:\/\/\S+$/.test(photo.trim())) return setError("The photo link must start with https://");
    setBusy(true);
    try {
      await api.saveProduct({
        id: product?.id, name, variant, category, base_unit: baseUnit, low_stock_threshold: low, favourite: fav, image_url: photo.trim() || null,
        units: units.map((u) => ({
          id: u.id, name: u.is_base ? baseUnit : u.name, base_qty: u.is_base ? 1 : u.base_qty, is_base: u.is_base, active: true,
          prices: { retail: u.retail ? parseCedis(u.retail) : null, wholesale: u.wholesale ? parseCedis(u.wholesale) : null },
        })),
      });
      await pullCatalogue();
      toast(product ? "Product saved" : "Product added. Use Receive to add opening stock.");
      onClose();
    } catch (e) {
      const err = toPosError(e);
      setError(
        err.code === "DUPLICATE_UNIT_NAME" ? "Two selling units have the same name." : err.code === "EXACTLY_ONE_BASE_UNIT" ? "Keep exactly one base unit." : describeError(err),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet
      title={product ? `Edit ${productTitle(product)}` : "New product"}
      onClose={onClose}
      wide
      footer={
        <Button size="lg" className="w-full" onClick={save} disabled={busy || !name.trim() || !baseUnit.trim()}>
          {busy ? "Saving…" : "Save product"}
        </Button>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name">{(id) => <input id={id} className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="Rice cooker, mixed colour" />}</Field>
          <Field label="Model code">{(id) => <input id={id} className={inputClass} value={variant} onChange={(e) => setVariant(e.target.value)} placeholder="MMR-500" />}</Field>
          <Field label="Category">
            {(id) => (
              <>
                <input id={id} className={inputClass} list="cat-list" value={category} onChange={(e) => setCategory(e.target.value)} />
                <datalist id="cat-list">{categories.map((c) => <option key={c} value={c} />)}</datalist>
              </>
            )}
          </Field>
          <Field label="Base stock unit" hint="What you count one of: piece, or set for boxed sets.">
            {(id) => <input id={id} className={inputClass} value={baseUnit} onChange={(e) => setBaseUnit(e.target.value)} />}
          </Field>
          <Field label={`Low-stock alert (in ${plural(baseUnit || "unit", 2)})`}>
            {(id) => <input id={id} className={inputClass} inputMode="numeric" value={low} onChange={(e) => setLow(parseInt(e.target.value.replace(/\D/g, "") || "0", 10))} />}
          </Field>
          <label className="flex min-h-12 items-center gap-3 self-end font-semibold">
            <input type="checkbox" className="h-6 w-6" checked={fav} onChange={(e) => setFav(e.target.checked)} /> Show in Favourites
          </label>
          <div className="sm:col-span-2">
            <Field label="Photo link (optional)" hint="Copy the picture's address from the product page on the website.">
              {(id) => <input id={id} className={inputClass} type="url" value={photo} onChange={(e) => setPhoto(e.target.value)} placeholder="https://ashantiskitchenware.com/stock/MMR-500/01.jpg" maxLength={500} />}
            </Field>
          </div>
        </div>

        <div>
          <h3 className="mb-2 font-bold">Selling units, conversions and approved prices (GH₵)</h3>
          <ul className="space-y-2">
            {units.map((u, i) => (
              <li key={u.id ?? i} className="rounded-lg border-2 border-line bg-card p-3">
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                  <Field label="Unit name">{(id) => <input id={id} className={inputClass} value={u.is_base ? baseUnit : u.name} disabled={u.is_base} onChange={(e) => set(i, { name: e.target.value })} placeholder="carton" />}</Field>
                  <Field label={`${plural(baseUnit || "unit", 2)} in it`}>
                    {(id) => <input id={id} className={inputClass} inputMode="numeric" value={u.is_base ? 1 : u.base_qty} disabled={u.is_base} onChange={(e) => set(i, { base_qty: parseInt(e.target.value.replace(/\D/g, "") || "0", 10) })} />}
                  </Field>
                  <Field label="Retail">{(id) => <input id={id} className={inputClass} inputMode="decimal" value={u.retail} onChange={(e) => set(i, { retail: e.target.value })} placeholder="—" />}</Field>
                  <Field label="Wholesale">{(id) => <input id={id} className={inputClass} inputMode="decimal" value={u.wholesale} onChange={(e) => set(i, { wholesale: e.target.value })} placeholder="—" />}</Field>
                  <div className="col-span-2 flex items-end sm:col-span-1">
                    {u.is_base ? (
                      <Badge tone="brand">Base unit</Badge>
                    ) : (
                      <Button variant="ghost" className="w-full text-danger" onClick={() => setUnits((us) => us.filter((_, j) => j !== i))}>
                        Remove unit
                      </Button>
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
          <Button variant="secondary" className="mt-2" onClick={() => setUnits((us) => [...us, { name: "", base_qty: 6, is_base: false, active: true, retail: "", wholesale: "" }])}>
            + Add selling unit (pack, carton…)
          </Button>
        </div>
        {conversionChanged && (
          <Notice tone="warn">Changing a conversion affects future sales and receiving only. Past sales and their reversals keep the count they were sold with.</Notice>
        )}
        {error && <Notice tone="danger">{error}</Notice>}
      </div>
    </Sheet>
  );
}
