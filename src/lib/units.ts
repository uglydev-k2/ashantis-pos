import type { Product, Unit } from "./types";

export function plural(word: string, n: number): string {
  if (n === 1) return word;
  if (/(s|x|ch|sh)$/i.test(word)) return word + "es";
  if (/[^aeiou]y$/i.test(word)) return word.slice(0, -1) + "ies";
  return word + "s";
}

/** "Water 500 ml" */
export function productTitle(p: { name: string; variant: string }): string {
  return p.variant ? `${p.name} ${p.variant}` : p.name;
}

/**
 * Human label for a selling unit, always showing how many base units it holds:
 *   base unit      -> "1 bottle"
 *   other units    -> "carton of 24"
 */
export function unitLabel(unit: { name: string; base_qty: number; is_base?: boolean }, baseUnit: string): string {
  if (unit.is_base || (unit.base_qty === 1 && unit.name.toLowerCase() === baseUnit.toLowerCase())) {
    return `1 ${baseUnit}`;
  }
  return `${unit.name} of ${unit.base_qty}`;
}

/** "Water 500 ml · carton of 24" */
export function itemLabel(p: { name: string; variant: string; base_unit: string }, unit: { name: string; base_qty: number; is_base?: boolean }) {
  return `${productTitle(p)} · ${unitLabel(unit, p.base_unit)}`;
}

/** "3 cartons × 24 = 72 bottles" style preview text. */
export function receivePreview(unitQty: number, unit: { name: string; base_qty: number; is_base?: boolean }, baseUnit: string): string {
  const total = unitQty * unit.base_qty;
  if (unit.is_base || unit.base_qty === 1) return `${total} ${plural(baseUnit, total)} added`;
  return `${unitQty} ${plural(unit.name, unitQty)} × ${unit.base_qty} = ${total} ${plural(baseUnit, total)} added`;
}

/** Break a base-unit stock figure into the largest selling units: "1 carton + 21 bottles". */
export function stockBreakdown(product: Pick<Product, "base_unit" | "units">, qty: number): string {
  const units = product.units.filter((u) => u.active && u.base_qty > 1).sort((a, b) => b.base_qty - a.base_qty);
  if (qty <= 0) return `0 ${plural(product.base_unit, 0)}`;
  const big = units[0];
  if (!big || qty < big.base_qty) return `${qty} ${plural(product.base_unit, qty)}`;
  const n = Math.floor(qty / big.base_qty);
  const rest = qty % big.base_qty;
  return `${n} ${plural(big.name, n)}` + (rest ? ` + ${rest} ${plural(product.base_unit, rest)}` : "");
}

export function activeUnits(p: Product): Unit[] {
  return p.units.filter((u) => u.active).sort((a, b) => a.base_qty - b.base_qty || a.sort_order - b.sort_order);
}
