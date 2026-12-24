"use client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePos } from "./PosProvider";
import { Button, Card, Field, Icon, Notice, ProductPhoto, Segmented, Sheet, inputClass } from "./ui";
import { describeError, toPosError } from "@/lib/api";
import { formatGHS } from "@/lib/money";
import { CATALOGUE, CATALOGUE_DATE, loadCatalogue, missingFrom } from "@/lib/loadCatalogue";
import { countTarget, parseCount, type CountEntry } from "@/lib/stockSheet";
import { activeUnits, plural, productTitle, unitLabel } from "@/lib/units";
import type { Product } from "@/lib/types";

/** Sheets can take an hour to fill in, so what is typed is kept on this device until it is saved. */
function useDraft<T>(key: string, empty: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      const s = localStorage.getItem(key);
      return s ? (JSON.parse(s) as T) : empty;
    } catch {
      return empty;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* ignore */
    }
  }, [key, value]);
  return [value, setValue] as const;
}

function useFiltered(products: Product[]) {
  const live = useMemo(() => products.filter((p) => !p.archived), [products]);
  const categories = useMemo(() => [...new Set(live.map((p) => p.category))].sort(), [live]);
  const [q, setQ] = useState("");
  const [cat, setCat] = useState("");
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = live.filter((p) => (!cat || p.category === cat) && words.every((w) => `${p.name} ${p.variant} ${p.category}`.toLowerCase().includes(w)));
  const filters = (
    <div className="grid gap-2 sm:grid-cols-2">
      <input type="search" aria-label="Find a product" placeholder="Name or model code" className={inputClass} value={q} onChange={(e) => setQ(e.target.value)} />
      <select aria-label="Category" className={inputClass} value={cat} onChange={(e) => setCat(e.target.value)}>
        <option value="">All categories</option>
        {categories.map((c) => (
          <option key={c} value={c}>{c}</option>
        ))}
      </select>
    </div>
  );
  return { live, shown, filters };
}

function RowName({ p, children }: { p: Product; children: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-3">
      <ProductPhoto product={p} className="h-12 w-12" />
      <span className="min-w-0">
        <span className="block font-semibold leading-tight">{p.name}</span>
        <span className="tabular block text-sm text-muted">{p.variant}</span>
        <span className="tabular flex flex-wrap gap-x-2 text-sm text-muted">{children}</span>
      </span>
    </span>
  );
}

const numberInput = "tabular min-h-12 w-20 shrink-0 rounded-lg border-2 border-line-strong bg-paper px-2 text-center text-lg font-bold focus:border-brand focus:outline-none disabled:opacity-60";

/** Walk the shelves with one list. Only products with a number typed in are changed. */
export function CountSheet({ onClose }: { onClose: () => void }) {
  const { products, shop, api, counts, toast, pullCatalogue, online } = usePos();
  const { live, shown, filters } = useFiltered(products);
  const [entries, setEntries] = useDraft<Record<string, CountEntry>>(`akpos.count.${shop?.id}`, {});
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  // A count sent without an answer: its figure must not change before the retry.
  const [unsure, setUnsure] = useDraft<string | null>(`akpos.countUnsure.${shop?.id}`, null);
  const [error, setError] = useState<string | null>(null);
  const filled = live.filter((p) => entries[p.id] && parseCount(entries[p.id].text) !== null);
  const bad = live.some((p) => entries[p.id]?.text.trim() && parseCount(entries[p.id].text) === null);
  const unsynced = counts.pending + counts.conflicts;

  const type = (p: Product, text: string) =>
    setEntries((e) => {
      const next = { ...e };
      if (text.trim() === "") delete next[p.id];
      else next[p.id] = { text, base: p.stock_on_hand, op: crypto.randomUUID() };
      return next;
    });

  async function save() {
    setBusy(true);
    setError(null);
    let changed = 0;
    try {
      const now = new Map((await api.getCatalogue()).products.map((p) => [p.id, p.stock_on_hand]));
      for (const p of filled) {
        const e = entries[p.id];
        const target = countTarget(parseCount(e.text)!, e.base, now.get(p.id) ?? e.base);
        setUnsure(p.id);
        const r = await api.adjustStock(e.op, p.id, "count_correction", target, note.trim().length >= 3 ? note.trim() : "Stock count");
        setUnsure(null);
        if (r.delta !== 0) changed++;
        // Done rows leave the sheet, so a dropped connection only leaves the rest to save.
        setEntries((all) => {
          const next = { ...all };
          delete next[p.id];
          return next;
        });
      }
      await pullCatalogue();
      toast(`${filled.length} counted, ${changed} corrected`);
      onClose();
    } catch (err) {
      const pe = toPosError(err);
      if (!pe.network) setUnsure(null);
      setError(`${describeError(pe)} Products already saved have left the list. Save again to finish the rest.`);
      void pullCatalogue();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet
      title="Count stock"
      onClose={onClose}
      wide
      footer={
        <Button size="lg" className="w-full" onClick={save} disabled={busy || !online || bad || filled.length === 0 || unsynced > 0}>
          {busy ? "Saving…" : filled.length ? `Save count of ${filled.length} ${plural("product", filled.length)}` : "Type a count to save"}
        </Button>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-muted">Type what is on the shelf. Products you leave empty are not changed, and you can close this and come back.</p>
        {unsynced > 0 && <Notice tone="warn">Wait for the {unsynced} unsent sale{unsynced === 1 ? "" : "s"} on this device to upload before saving a count.</Notice>}
        {error && <Notice tone="danger">{error}</Notice>}
        {filters}
        <ul className="divide-y divide-line rounded-lg border border-line bg-card">
          {shown.map((p) => {
            const e = entries[p.id];
            const n = e ? parseCount(e.text) : null;
            const diff = n === null || !e ? null : n - e.base;
            return (
              <li key={p.id} className="flex items-center gap-3 p-3">
                <RowName p={p}>
                  <span>system {p.stock_on_hand}</span>
                  {diff !== null && (
                    <span className={`font-bold ${diff === 0 ? "text-ok" : diff < 0 ? "text-danger" : "text-warn"}`}>
                      {diff === 0 ? "matches" : diff < 0 ? `${-diff} missing` : `${diff} extra`}
                    </span>
                  )}</RowName>
                <input inputMode="numeric" aria-label={`Counted, ${productTitle(p)}`} className={numberInput} value={e?.text ?? ""} disabled={busy || unsure === p.id} onChange={(ev) => type(p, ev.target.value)} />
              </li>
            );
          })}
          {shown.length === 0 && <li className="p-6 text-center text-muted">No products match.</li>}
        </ul>
        <Field label="Note (optional)">{(id) => <input id={id} className={inputClass} value={note} onChange={(ev) => setNote(ev.target.value)} placeholder="December stock count" maxLength={200} />}</Field>
      </div>
    </Sheet>
  );
}

interface DeliveryEntry {
  text: string;
  unitId?: string;
  op: string;
}

/** A whole container or van load on one sheet. */
export function DeliverySheet({ onClose }: { onClose: () => void }) {
  const { products, shop, api, toast, pullCatalogue, online } = usePos();
  const { live, shown, filters } = useFiltered(products);
  const [entries, setEntries] = useDraft<Record<string, DeliveryEntry>>(`akpos.delivery.${shop?.id}`, {});
  const [note, setNote] = useDraft(`akpos.deliveryNote.${shop?.id}`, "");
  const [busy, setBusy] = useState(false);
  // Rows sent to the server without an answer: their figures must not change before the retry.
  const [unsure, setUnsure] = useDraft<string | null>(`akpos.deliveryUnsure.${shop?.id}`, null);
  const [error, setError] = useState<string | null>(null);
  const [onlyEntered, setOnlyEntered] = useState(false);
  const qty = (p: Product) => parseCount(entries[p.id]?.text ?? "") ?? 0;
  const unitOf = (p: Product) => activeUnits(p).find((u) => u.id === entries[p.id]?.unitId) ?? activeUnits(p)[0];
  const filled = live.filter((p) => qty(p) > 0 && unitOf(p));
  const bad = live.some((p) => entries[p.id]?.text.trim() && parseCount(entries[p.id].text) === null);
  const set = (id: string, patch: Partial<DeliveryEntry>) =>
    setEntries((e) => ({ ...e, [id]: { ...(e[id] ?? { text: "", op: crypto.randomUUID() }), ...patch } }));

  async function save() {
    setBusy(true);
    setError(null);
    let added = 0;
    try {
      for (const p of filled) {
        const u = unitOf(p);
        setUnsure(p.id);
        const r = await api.receiveStock(entries[p.id].op, p.id, u.id, qty(p), "delivery", note.trim() || undefined);
        added += r.added;
        setUnsure(null);
        setEntries((all) => {
          const next = { ...all };
          delete next[p.id];
          return next;
        });
      }
      setNote("");
      await pullCatalogue();
      toast(`Delivery saved: ${added} added across ${filled.length} ${plural("product", filled.length)}`);
      onClose();
    } catch (err) {
      const e = toPosError(err);
      if (!e.network) setUnsure(null);
      setError(`${describeError(e)} Products already saved have left the list. Save again to finish the rest; nothing is added twice.`);
      void pullCatalogue();
    } finally {
      setBusy(false);
    }
  }

  const rows = onlyEntered ? filled : shown;
  return (
    <Sheet
      title="Receive delivery"
      onClose={onClose}
      wide
      footer={
        <Button size="lg" className="w-full" onClick={save} disabled={busy || !online || bad || filled.length === 0}>
          {busy ? "Saving…" : filled.length ? `Add ${filled.length} ${plural("product", filled.length)} to stock` : "Type what arrived"}
        </Button>
      }
    >
      <div className="space-y-3">
        {error && <Notice tone="danger">{error}</Notice>}
        <Field label="Supplier or container (optional)">{(id) => <input id={id} className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Container, invoice number" maxLength={200} />}</Field>
        {filters}
        <Segmented label="Rows to show" value={onlyEntered ? "entered" : "all"} onChange={(v) => setOnlyEntered(v === "entered")} options={[{ value: "all", label: "All products" }, { value: "entered", label: `Entered (${filled.length})` }]} />
        <ul className="divide-y divide-line rounded-lg border border-line bg-card">
          {rows.map((p) => {
            const units = activeUnits(p);
            const u = unitOf(p);
            const n = qty(p);
            const locked = busy || unsure === p.id;
            return (
              <li key={p.id} className="flex flex-wrap items-center gap-3 p-3">
                <RowName p={p}>
                  <span>have {p.stock_on_hand}</span>
                  {n > 0 && u && <span className="font-bold text-ok">will be {p.stock_on_hand + n * u.base_qty}</span>}</RowName>
                {units.length > 1 && (
                  <select aria-label={`Unit received, ${productTitle(p)}`} className="min-h-12 rounded-lg border-2 border-line-strong bg-paper px-2 font-semibold" value={u?.id} disabled={locked} onChange={(e) => set(p.id, { unitId: e.target.value })}>
                    {units.map((x) => (
                      <option key={x.id} value={x.id}>{unitLabel(x, p.base_unit)}</option>
                    ))}
                  </select>
                )}
                <input inputMode="numeric" aria-label={`Arrived, ${productTitle(p)}`} className={numberInput} value={entries[p.id]?.text ?? ""} disabled={locked} onChange={(e) => set(p.id, { text: e.target.value })} />
              </li>
            );
          })}
          {rows.length === 0 && <li className="p-6 text-center text-muted">{onlyEntered ? "Nothing entered yet." : "No products match."}</li>}
        </ul>
      </div>
    </Sheet>
  );
}

const LOADING_KEY = "akpos.loadingCatalogue";

/** First run: fill an empty shop from the website's product list. Comes back if the load was cut short. */
export function LoadCatalogueCard() {
  const { products, api, online, pullCatalogue, toast } = usePos();
  const [withStock, setWithStock] = useState(true);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cutShort, setCutShort] = useState(() => {
    try {
      return localStorage.getItem(LOADING_KEY) === "1";
    } catch {
      return false;
    }
  });
  const running = useRef(false);
  if (products.length > 0 && !cutShort && progress === null) return null;
  const left = missingFrom(products).length;
  const total = CATALOGUE.reduce((s, c) => s + c.count, 0);

  const mark = (on: boolean) => {
    setCutShort(on);
    try {
      if (on) localStorage.setItem(LOADING_KEY, "1");
      else localStorage.removeItem(LOADING_KEY);
    } catch {
      /* ignore */
    }
  };

  async function run() {
    if (running.current) return;
    running.current = true;
    setError(null);
    mark(true);
    let step = "Adding products";
    let last = 0;
    setProgress(step);
    try {
      await loadCatalogue(api, withStock, (done, of) => {
        if (done < last) step = "Adding opening stock";
        last = done;
        setProgress(`${step}: ${done} of ${of}`);
      });
      mark(false);
      await pullCatalogue();
      toast(`${CATALOGUE.length} products are ready`);
    } catch (e) {
      setError(`${describeError(toPosError(e))} Press the button again to carry on where it stopped.`);
      await pullCatalogue();
    } finally {
      running.current = false;
      setProgress(null);
    }
  }

  return (
    <Card className="space-y-3">
      <h2 className="font-display text-2xl font-semibold">Start with the website&apos;s products</h2>
      <p>
        {CATALOGUE.length} products from ashantiskitchenware.com, with photos, model codes and prices as they were on {CATALOGUE_DATE}
        {left < CATALOGUE.length && left > 0 ? `. ${left} still to add` : ""}.
      </p>
      <label className="flex min-h-12 items-start gap-3">
        <input type="checkbox" className="mt-0.5 h-6 w-6 shrink-0" checked={withStock} disabled={!!progress} onChange={(e) => setWithStock(e.target.checked)} />
        <span>
          <span className="font-semibold">Use the website&apos;s stock figures as opening stock</span>
          <span className="block text-sm text-muted">
            {total.toLocaleString("en-GB")} items, worth {formatGHS(CATALOGUE.reduce((s, c) => s + c.count * (c.price ?? 0), 0))} at selling price. Count the shelves afterwards to correct them.
          </span>
        </span>
      </label>
      {error && <Notice tone="danger">{error}</Notice>}
      <Button onClick={run} disabled={!online || !!progress}>
        <Icon name="stock" />
        <span aria-live="polite">{progress ?? (cutShort ? "Carry on loading" : `Load ${CATALOGUE.length} products`)}</span>
      </Button>
    </Card>
  );
}
