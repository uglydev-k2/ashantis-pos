import type { BasketLine, PriceTier, Product, SaleLinePayload, Unit } from "./types";
import { productTitle } from "./units";

export interface ResolvedLine {
  line: BasketLine;
  product: Product;
  unit: Unit;
  unitPrice: number | null; // null = no approved price for this tier
  lineTotal: number;
  baseQty: number;
}

export function priceFor(unit: Unit, tier: PriceTier, customPrice?: number): number | null {
  if (tier === "custom") return customPrice && customPrice > 0 ? customPrice : null;
  return unit.prices[tier] ?? null;
}

export function resolveLines(lines: BasketLine[], products: Product[]): ResolvedLine[] {
  const byId = new Map(products.map((p) => [p.id, p]));
  const out: ResolvedLine[] = [];
  for (const line of lines) {
    const product = byId.get(line.productId);
    const unit = product?.units.find((u) => u.id === line.unitId);
    if (!product || !unit) continue;
    const unitPrice = priceFor(unit, line.tier, line.customPrice);
    out.push({
      line,
      product,
      unit,
      unitPrice,
      lineTotal: (unitPrice ?? 0) * line.quantity,
      baseQty: unit.base_qty * line.quantity,
    });
  }
  return out;
}

export function basketTotal(resolved: ResolvedLine[]): number {
  return resolved.reduce((s, r) => s + r.lineTotal, 0);
}

export function basketItemCount(lines: BasketLine[]): number {
  return lines.reduce((s, l) => s + l.quantity, 0);
}

/** Total base-unit demand per product across all lines (cartons + singles of the same item). */
export function demandByProduct(lines: { productId: string; baseQty: number }[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const l of lines) m.set(l.productId, (m.get(l.productId) ?? 0) + l.baseQty);
  return m;
}

export interface Shortage {
  product_id: string;
  name: string;
  base_unit: string;
  available: number;
  requested: number;
}

export function findShortages(resolved: ResolvedLine[]): Shortage[] {
  const demand = demandByProduct(resolved.map((r) => ({ productId: r.product.id, baseQty: r.baseQty })));
  const out: Shortage[] = [];
  for (const [pid, requested] of demand) {
    const p = resolved.find((r) => r.product.id === pid)!.product;
    if (requested > p.stock_on_hand) {
      out.push({ product_id: pid, name: productTitle(p), base_unit: p.base_unit, available: p.stock_on_hand, requested });
    }
  }
  return out;
}

/** Add one of a unit/tier to the basket, merging with an identical line. */
export function addToBasket(lines: BasketLine[], productId: string, unitId: string, tier: PriceTier, newKey: string): BasketLine[] {
  const i = lines.findIndex((l) => l.productId === productId && l.unitId === unitId && l.tier === tier && l.tier !== "custom");
  if (i >= 0) return lines.map((l, j) => (j === i ? { ...l, quantity: l.quantity + 1 } : l));
  return [...lines, { key: newKey, productId, unitId, quantity: 1, tier }];
}

export function toPayloadLines(resolved: ResolvedLine[]): SaleLinePayload[] {
  return resolved.map((r) => ({
    product_id: r.product.id,
    unit_id: r.unit.id,
    quantity: r.line.quantity,
    price_tier: r.line.tier,
    unit_price: r.unitPrice!,
    unit_base_qty: r.unit.base_qty,
  }));
}

export function changeDue(total: number, tendered: number | null): number | null {
  if (tendered === null || tendered < total) return null;
  return tendered - total;
}

/** Short receipt code derived from the checkout id: known on the phone before the server answers. */
export function receiptCodeFor(clientSaleId: string): string {
  return clientSaleId.replace(/-/g, "").slice(0, 8).toUpperCase();
}
