import type { PosApi } from "./api";
import type { Product } from "./types";
import raw from "@/data/catalogue.json";

export interface CatalogueItem {
  name: string;
  /** Model code (the SKU on the website). Stored as the product's `variant`. */
  code: string;
  category: string;
  unit: string;
  /** Pesewas. null = the website price was a placeholder, so the owner has to set one. */
  price: number | null;
  /** Stock shown on the website on CATALOGUE_DATE. */
  count: number;
  low: number;
  photo: string;
  favourite: boolean;
}

/** Copied from ashantiskitchenware.com on this date. */
export const CATALOGUE_DATE = "24 Dec 2026";
export const CATALOGUE = raw as CatalogueItem[];

export function missingFrom(products: Pick<Product, "variant">[]): CatalogueItem[] {
  const have = new Set(products.map((p) => p.variant));
  return CATALOGUE.filter((c) => !have.has(c.code));
}

/**
 * Adds the website's products to a shop. Safe to run again after a dropped connection: products already
 * there are skipped, and each opening stock uses the product id as its operation id, so it lands once.
 */
export async function loadCatalogue(api: PosApi, withStock: boolean, onProgress?: (done: number, total: number) => void) {
  const existing = new Map((await api.getCatalogue()).products.map((p) => [p.variant, p.id]));
  let done = 0;
  for (const c of CATALOGUE) {
    if (!existing.has(c.code)) {
      const { product_id } = await api.saveProduct({
        name: c.name, variant: c.code, category: c.category, base_unit: c.unit, low_stock_threshold: c.low,
        favourite: c.favourite, image_url: c.photo,
        units: [{ name: c.unit, base_qty: 1, is_base: true, active: true, prices: { retail: c.price, wholesale: null } }],
      });
      existing.set(c.code, product_id);
    }
    onProgress?.(++done, CATALOGUE.length);
  }
  if (!withStock) return;
  const products = new Map((await api.getCatalogue()).products.map((p) => [p.variant, p]));
  done = 0;
  for (const c of CATALOGUE) {
    const p = products.get(c.code);
    const base = p?.units.find((u) => u.is_base);
    if (p && base && c.count > 0) {
      await api.receiveStock(p.id, p.id, base.id, c.count, "opening", `Website stock figure, ${CATALOGUE_DATE}`);
    }
    onProgress?.(++done, CATALOGUE.length);
  }
}
