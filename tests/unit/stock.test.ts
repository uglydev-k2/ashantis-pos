import { describe, expect, it } from "vitest";
import { CATALOGUE, missingFrom } from "@/lib/loadCatalogue";
import { countTarget, parseCount, stockSummary } from "@/lib/stockSheet";
import { photoThumb } from "@/lib/photos";
import type { Product } from "@/lib/types";

const product = (o: { stock: number; price?: number; low?: number; archived?: boolean }): Product => ({
  id: crypto.randomUUID(), name: "Pot", variant: "X", category: "Pots", base_unit: "piece", low_stock_threshold: o.low ?? 3,
  stock_on_hand: o.stock, favourite: false, archived: !!o.archived,
  units: [{ id: "u", name: "piece", base_qty: 1, is_base: true, sort_order: 1, active: true, prices: o.price ? { retail: o.price } : {} }],
});

describe("website catalogue", () => {
  it("fits the database limits and has one row per model code", () => {
    expect(new Set(CATALOGUE.map((c) => c.code)).size).toBe(CATALOGUE.length);
    for (const c of CATALOGUE) {
      expect(c.name.length, c.code).toBeLessThanOrEqual(80);
      expect(c.code.length).toBeGreaterThan(0);
      expect(c.price === null || (Number.isInteger(c.price) && c.price > 100), c.code).toBe(true);
      expect(Number.isInteger(c.count) && c.count >= 0).toBe(true);
      expect(c.photo).toMatch(/^https:\/\//);
    }
  });
  it("leaves the GH₵1.00 placeholder without a price", () => {
    expect(CATALOGUE.filter((c) => c.price === null).map((c) => c.code)).toEqual(["UC-TS0810"]);
  });
  it("only offers what the shop does not have yet", () => {
    expect(missingFrom([{ variant: "MMR-500" }])).toHaveLength(CATALOGUE.length - 1);
  });
});

describe("counting shelves while selling", () => {
  it("records the count as typed when nothing moved", () => expect(countTarget(18, 20, 20)).toBe(18));
  it("keeps sales made after the shelf was counted", () => expect(countTarget(18, 20, 17)).toBe(15));
  it("keeps a delivery received after the shelf was counted", () => expect(countTarget(18, 20, 30)).toBe(28));
  it("never goes below zero", () => expect(countTarget(1, 20, 10)).toBe(0));
  it("accepts whole numbers only", () => {
    expect([parseCount("0"), parseCount(" 12 "), parseCount(""), parseCount("1.5"), parseCount("-2")]).toEqual([0, 12, null, null, null]);
  });
});

it("adds up stock, leaving archived and unpriced products out of the value", () => {
  const s = stockSummary([product({ stock: 10, price: 5000 }), product({ stock: 2, price: 100 }), product({ stock: 0, price: 100 }), product({ stock: 4 }), product({ stock: 9, price: 900, archived: true })]);
  expect(s).toEqual({ items: 16, value: 50200, low: 1, out: 1, unpriced: 1 });
});

it("asks the website for small photos and leaves other links alone", () => {
  expect(photoThumb("https://ashantiskitchenware.com/stock/FB50/01.jpg", 256)).toBe("https://ashantiskitchenware.com/_next/image?url=%2Fstock%2FFB50%2F01.jpg&w=256&q=75");
  expect(photoThumb("https://example.com/a.jpg")).toBe("https://example.com/a.jpg");
});
