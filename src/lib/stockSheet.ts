import type { Product } from "./types";

/** What was typed for one product on a count sheet, and the system figure at that moment. */
export interface CountEntry {
  text: string;
  base: number;
  /** Fixed when typed, so sending the same count twice corrects the stock once. */
  op: string;
}

/**
 * The figure to record for a physical count. A count takes a while and selling carries on, so whatever the
 * system stock moved since the shelf was counted (sales, deliveries) is applied to the counted number.
 */
export function countTarget(counted: number, base: number, current: number): number {
  return Math.max(0, counted + (current - base));
}

export function parseCount(text: string): number | null {
  const t = text.trim();
  return /^\d{1,5}$/.test(t) ? parseInt(t, 10) : null;
}

/** Selling price of one base unit, or null when no price is set. */
export function basePrice(p: Pick<Product, "units">): number | null {
  const u = p.units.find((x) => x.is_base && x.active);
  return u?.prices.retail ?? u?.prices.wholesale ?? null;
}

export function hasPrice(p: Pick<Product, "units">): boolean {
  return p.units.some((u) => u.active && Object.keys(u.prices).length > 0);
}

export interface StockSummary {
  items: number;
  value: number;
  low: number;
  out: number;
  unpriced: number;
}

/** Totals over live products. `value` is at selling price; products with no price are left out of it. */
export function stockSummary(products: Product[]): StockSummary {
  const s: StockSummary = { items: 0, value: 0, low: 0, out: 0, unpriced: 0 };
  for (const p of products) {
    if (p.archived) continue;
    s.items += p.stock_on_hand;
    if (p.stock_on_hand <= 0) s.out++;
    else if (p.stock_on_hand <= p.low_stock_threshold) s.low++;
    const price = basePrice(p);
    if (price === null) s.unpriced++;
    else s.value += price * p.stock_on_hand;
  }
  return s;
}
