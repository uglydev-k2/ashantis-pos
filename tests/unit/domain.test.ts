import { describe, expect, it } from "vitest";
import { formatGHS, parseCedis, quickTenders } from "@/lib/money";
import { itemLabel, receivePreview, stockBreakdown, unitLabel } from "@/lib/units";
import { addToBasket, basketTotal, changeDue, findShortages, resolveLines } from "@/lib/basket";
import type { Product } from "@/lib/types";

const water: Product = {
  id: "w", name: "Water", variant: "500 ml", category: "Drinks", base_unit: "bottle", low_stock_threshold: 0,
  stock_on_hand: 25, favourite: true, archived: false,
  units: [
    { id: "b", name: "bottle", base_qty: 1, is_base: true, sort_order: 1, active: true, prices: { retail: 300, wholesale: 270 } },
    { id: "p", name: "pack", base_qty: 6, is_base: false, sort_order: 2, active: true, prices: { retail: 1700 } },
    { id: "c", name: "carton", base_qty: 24, is_base: false, sort_order: 3, active: true, prices: { retail: 6000 } },
  ],
};

describe("money", () => {
  it("formats pesewas as GH₵ with two decimals", () => {
    expect(formatGHS(6900)).toBe("GH₵69.00");
    expect(formatGHS(5)).toBe("GH₵0.05");
    expect(formatGHS(-500)).toBe("−GH₵5.00");
    expect(formatGHS(123456)).toBe("GH₵1,234.56");
  });
  it("parses typed cedi amounts into integer pesewas", () => {
    expect(parseCedis("20")).toBe(2000);
    expect(parseCedis("3.5")).toBe(350);
    expect(parseCedis("0.10")).toBe(10);
    expect(parseCedis("1,200.00")).toBe(120000);
    expect(parseCedis("1.234")).toBeNull();
    expect(parseCedis("-1")).toBeNull();
    expect(parseCedis("abc")).toBeNull();
  });
  it("suggests quick tenders at or above the total", () => {
    expect(quickTenders(1200)).toEqual([1200, 1500, 2000, 5000, 10000]);
    expect(changeDue(1200, 2000)).toBe(800);
    expect(changeDue(1200, 1000)).toBeNull();
  });
});

describe("units", () => {
  it("makes carton and single readable at a glance", () => {
    expect(itemLabel(water, water.units[2])).toBe("Water 500 ml · carton of 24");
    expect(itemLabel(water, water.units[0])).toBe("Water 500 ml · 1 bottle");
    expect(unitLabel(water.units[1], "bottle")).toBe("pack of 6");
  });
  it("previews receiving in base units", () => {
    expect(receivePreview(3, water.units[2], "bottle")).toBe("3 cartons × 24 = 72 bottles added");
    expect(receivePreview(5, water.units[0], "bottle")).toBe("5 bottles added");
  });
  it("breaks stock into the largest unit", () => {
    expect(stockBreakdown(water, 45)).toBe("1 carton + 21 bottles");
    expect(stockBreakdown(water, 48)).toBe("2 cartons");
    expect(stockBreakdown(water, 5)).toBe("5 bottles");
  });
});

describe("basket", () => {
  it("adds demand across units of the same product", () => {
    let lines = addToBasket([], "w", "c", "retail", "k1");
    lines = addToBasket(lines, "w", "b", "retail", "k2");
    lines = addToBasket(lines, "w", "b", "retail", "k3"); // merges
    expect(lines).toHaveLength(2);
    const resolved = resolveLines(lines, [water]);
    expect(basketTotal(resolved)).toBe(6000 + 600);
    expect(findShortages(resolved)).toEqual([
      { product_id: "w", name: "Water 500 ml", base_unit: "bottle", available: 25, requested: 26 },
    ]);
  });
  it("keeps retail and wholesale as separate lines for the same unit", () => {
    let lines = addToBasket([], "w", "b", "retail", "k1");
    lines = addToBasket(lines, "w", "b", "wholesale", "k2");
    const r = resolveLines(lines, [water]);
    expect(r.map((x) => x.unitPrice)).toEqual([300, 270]);
  });
});

describe("credit book on the phone", async () => {
  const { buildPayload, localReceipt, validateCheckout } = await import("@/lib/checkout");
  const { PosError } = await import("@/lib/api");
  const { reminderLink } = await import("@/components/CustomersScreen");
  type Input = Parameters<typeof validateCheckout>[0];
  const ama = {
    id: "ama", name: "Auntie Ama", phone: "0244123456", credit_limit: 10000, note: null, active: true,
    created_at: "2026-12-01T00:00:00Z", balance: 8000, last_payment_at: null, last_credit_at: null,
  };
  const base = (over: Partial<Input["payment"]> = {}, role: "owner" | "cashier" = "owner"): Input => ({
    clientSaleId: "11111111-2222-3333-4444-555555555555",
    resolved: resolveLines([{ key: "k", productId: "w", unitId: "p", quantity: 1, tier: "retail" }], [water]), // GH₵17.00
    payment: { method: "credit", customer: ama, ...over },
    shift: { id: "s", shop_id: "shop", device_id: "dev", status: "open", opened_by: "u", opened_at: "", business_date: "", opening_float: 0 },
    deviceId: "dev",
    me: { user_id: "u", role, display_name: "Esi" },
    shop: { id: "shop", name: "Esi's Shop", location: null, phone: null, momo_wallet: null, timezone: "Africa/Accra", is_demo: false },
    online: true,
  });
  const code = (fn: () => void) => {
    try {
      fn();
    } catch (e) {
      return e instanceof PosError ? e.code : "other";
    }
    return "ok";
  };

  it("only the owner can sell on book, and only to a chosen, active customer", () => {
    expect(code(() => validateCheckout(base({}, "cashier")))).toBe("OWNER_ONLY");
    expect(code(() => validateCheckout(base({ customer: null })))).toBe("CUSTOMER_REQUIRED");
    expect(code(() => validateCheckout(base({ customer: { ...ama, active: false } })))).toBe("CUSTOMER_INACTIVE");
  });

  it("warns at the limit, and goes ahead once the owner says sell anyway", () => {
    expect(code(() => validateCheckout(base()))).toBe("ok"); // owes 80 + 17 = 97, within the 100 limit
    const nearLimit = { ...ama, balance: 9000 }; // 90 + 17 = 107 > 100
    expect(code(() => validateCheckout(base({ customer: nearLimit })))).toBe("OVER_CREDIT_LIMIT");
    expect(code(() => validateCheckout(base({ customer: nearLimit, overLimitOk: true })))).toBe("ok");
  });

  it("a sale saved on the phone never bounces on the limit later", () => {
    const input = base({ overLimitOk: false });
    expect(buildPayload(input, "online").payment).toEqual({ method: "credit", customer_id: "ama", over_limit_ok: false });
    expect(buildPayload(input, "offline").payment).toEqual({ method: "credit", customer_id: "ama", over_limit_ok: true });
    const r = localReceipt(input, buildPayload(input, "offline"));
    expect(r.customer).toMatchObject({ name: "Auntie Ama", balance: 9700 });
    expect(r.payment).toMatchObject({ method: "credit", tendered: null, change_given: null, momo_reference: null });
  });

  it("builds a WhatsApp reminder to the Ghana number with the balance", () => {
    const link = reminderLink(ama, "Esi's Shop");
    expect(link.startsWith("https://wa.me/233244123456?text=")).toBe(true);
    expect(decodeURIComponent(link.split("text=")[1])).toContain("Hello Auntie Ama, this is Esi's Shop");
    expect(decodeURIComponent(link.split("text=")[1])).toContain("GH₵80.00");
  });
});
