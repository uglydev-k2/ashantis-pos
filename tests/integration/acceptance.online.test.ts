/**
 * Acceptance scenarios 1–5, 7, 8 against the real local Postgres (Supabase), through the same
 * RPC calls the app makes, signed in as real owner / cashier users. Each scenario gets a fresh shop.
 */
import { afterAll, describe, expect, it } from "vitest";
import { PosError } from "@/lib/api";
import { emptyBasket, loadBasket, saveBasket, type KeyValueStorage } from "@/lib/basketStore";
import { addSimple, addWater, admin, cleanup, countRows, freshShop, salePayload, stockOf, unit, getProduct } from "./fixtures";

afterAll(cleanup);

async function expectCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof PosError && e.code === code);
}

describe("1. Retail and wholesale from one balance", () => {
  it("receives 3 cartons, sells a carton by MoMo and 3 loose bottles for cash", async () => {
    const f = await freshShop();
    const water = await addWater(f.owner.api);
    const rec = await f.owner.api.receiveStock(crypto.randomUUID(), water.id, unit(water, "carton").id, 3);
    expect(rec).toMatchObject({ added: 72, balance: 72 });

    const shift = await f.cashier.api.openShift(crypto.randomUUID(), 0, f.deviceId);
    const momo = await f.cashier.api.completeSale(
      salePayload(shift, f.deviceId, f.cashier.userId, [{ product: water, unit: "carton", quantity: 1 }], {
        method: "momo", momo_confirmed: true, momo_reference: "TXN-DEMO-1",
      }),
    );
    expect(momo.total).toBe(6000);
    expect(momo.payment.momo_reference).toBe("TXN-DEMO-1");

    const cash = await f.cashier.api.completeSale(
      salePayload(shift, f.deviceId, f.cashier.userId, [{ product: water, unit: "bottle", quantity: 3 }], {
        method: "cash", tendered: 900,
      }),
    );
    expect(cash.total).toBe(900);
    expect(cash.payment.change_given).toBe(0);

    expect(await stockOf(water.id)).toBe(45);
    const t = await f.cashier.api.shiftSummary(shift.id);
    expect(t.cash_sales + t.momo_sales).toBe(6900);
    expect(t.momo_sales).toBe(6000);
    expect(t.cash_sales).toBe(900);
    expect(t.expected_cash - t.opening_float).toBe(900);
  });
});

describe("2. Mixed-unit overselling", () => {
  it("rejects 1 carton + 2 singles when only 25 bottles exist, committing nothing", async () => {
    const f = await freshShop();
    const water = await addWater(f.owner.api);
    await f.owner.api.receiveStock(crypto.randomUUID(), water.id, unit(water, "bottle").id, 25, "opening");
    const shift = await f.cashier.api.openShift(crypto.randomUUID(), 0, f.deviceId);
    const movementsBefore = await countRows("stock_movements", f.shopId);

    await expectCode(
      f.cashier.api.completeSale(
        salePayload(shift, f.deviceId, f.cashier.userId,
          [{ product: water, unit: "carton", quantity: 1 }, { product: water, unit: "bottle", quantity: 2 }],
          { method: "cash", tendered: 10000 }),
      ),
      "INSUFFICIENT_STOCK",
    );
    expect(await countRows("sales", f.shopId)).toBe(0);
    expect(await countRows("payments", f.shopId)).toBe(0);
    expect(await countRows("sale_lines", f.shopId)).toBe(0);
    expect(await countRows("stock_movements", f.shopId)).toBe(movementsBefore);
    expect(await stockOf(water.id)).toBe(25);

    // The receipt counter was not consumed either.
    const { data } = await admin.from("shops").select("receipt_seq").eq("id", f.shopId).single();
    expect(data!.receipt_seq).toBe(0);
  });
});

describe("3. Cash change and double tap", () => {
  it("GH₵12.00 total, GH₵20.00 tendered → GH₵8.00 change; double tap gives one receipt", async () => {
    const f = await freshShop();
    const water = await addWater(f.owner.api);
    // A different fictional price list for this scenario: water bottle at GH₵3.50.
    await f.owner.api.saveProduct({
      id: water.id, name: water.name, variant: water.variant, category: water.category, base_unit: water.base_unit,
      low_stock_threshold: 0,
      units: water.units.map((u) => ({ ...u, prices: u.name === "bottle" ? { retail: 350 } : u.prices })),
    });
    const biscuits = await addSimple(f.owner.api, "Biscuits", 500);
    const w = await getProduct(f.owner.api, water.id);
    await f.owner.api.receiveStock(crypto.randomUUID(), w.id, unit(w, "carton").id, 1);
    await f.owner.api.receiveStock(crypto.randomUUID(), biscuits.id, unit(biscuits, "packet").id, 10);
    const shift = await f.cashier.api.openShift(crypto.randomUUID(), 5000, f.deviceId);

    const payload = salePayload(shift, f.deviceId, f.cashier.userId,
      [{ product: w, unit: "bottle", quantity: 2 }, { product: biscuits, unit: "packet", quantity: 1 }],
      { method: "cash", tendered: 2000 });

    // Double tap: two identical requests in flight at once, then a late retry.
    const [a, b] = await Promise.all([f.cashier.api.completeSale(payload), f.cashier.api.completeSale(payload)]);
    const c = await f.cashier.api.completeSale(payload);
    expect(a.total).toBe(1200);
    expect(a.payment.tendered).toBe(2000);
    expect(a.payment.change_given).toBe(800);
    expect(new Set([a.id, b.id, c.id]).size).toBe(1);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect(c.replayed).toBe(true);

    expect(await countRows("sales", f.shopId)).toBe(1);
    expect(await countRows("payments", f.shopId)).toBe(1);
    expect(await stockOf(w.id)).toBe(22);
    expect(await stockOf(biscuits.id)).toBe(9);

    // Insufficient cash is rejected.
    await expectCode(
      f.cashier.api.completeSale(salePayload(shift, f.deviceId, f.cashier.userId,
        [{ product: biscuits, unit: "packet", quantity: 1 }], { method: "cash", tendered: 499 })),
      "INSUFFICIENT_PAYMENT",
    );
    // The idempotency key is also enforced by a database constraint.
    const { error } = await admin.from("sales").insert({
      shop_id: f.shopId, shift_id: shift.id, client_sale_id: payload.client_sale_id, receipt_no: 999, receipt_code: "X",
      shop_name: "x", cashier_id: f.cashier.userId, cashier_name: "x", submitted_by: f.cashier.userId, device_id: f.deviceId,
      sold_at: new Date().toISOString(), business_date: "2026-01-01", payment_method: "cash", total: 1,
    });
    expect(error?.code).toBe("23505");
  });
});

describe("4. Closing the drawer", () => {
  it("float 100 + cash sales 80 − withdrawal 20 = expected 160; counting 155 is 5 short", async () => {
    const f = await freshShop();
    const water = await addWater(f.owner.api);
    const rice = await addSimple(f.owner.api, "Rice 5 kg", 4000, "bag");
    const momoItem = await addSimple(f.owner.api, "Oil 1 L", 4500, "bottle");
    await f.owner.api.receiveStock(crypto.randomUUID(), rice.id, unit(rice, "bag").id, 5);
    await f.owner.api.receiveStock(crypto.randomUUID(), momoItem.id, unit(momoItem, "bottle").id, 5);
    await f.owner.api.receiveStock(crypto.randomUUID(), water.id, unit(water, "carton").id, 1);
    const shift = await f.cashier.api.openShift(crypto.randomUUID(), 10000, f.deviceId);

    await f.cashier.api.completeSale(salePayload(shift, f.deviceId, f.cashier.userId,
      [{ product: rice, unit: "bag", quantity: 2 }], { method: "cash", tendered: 8000 }));
    await f.cashier.api.completeSale(salePayload(shift, f.deviceId, f.cashier.userId,
      [{ product: momoItem, unit: "bottle", quantity: 1 }], { method: "momo", momo_confirmed: true }));
    const outId = crypto.randomUUID();
    await f.cashier.api.cashMovement(outId, shift.id, "out", 2000, "Paid sachet water supplier");
    await f.cashier.api.cashMovement(outId, shift.id, "out", 2000, "Paid sachet water supplier"); // retry: no double count

    const live = await f.cashier.api.shiftSummary(shift.id);
    expect(live).toMatchObject({ opening_float: 10000, cash_sales: 8000, momo_sales: 4500, cash_out: 2000, expected_cash: 16000 });

    await expectCode(f.cashier.api.closeShift(shift.id, 15500, 2), "PENDING_SALES");
    const closed = await f.cashier.api.closeShift(shift.id, 15500, 0);
    expect(closed).toMatchObject({ status: "closed", expected_cash: 16000, counted_cash: 15500, variance: -500 });

    // Closed totals are frozen: a later reversal of a sale from this shift does not rewrite them…
    const { data: sales } = await f.owner.sb.from("sales").select("id").eq("shift_id", shift.id).eq("payment_method", "cash");
    await f.owner.api.reverseSale({ clientId: crypto.randomUUID(), saleId: sales![0].id, kind: "duplicate", reason: "Entered twice" });
    const after = await f.owner.api.shiftSummary(shift.id);
    expect(after).toMatchObject({ expected_cash: 16000, cash_sales: 8000, variance: -500 });
    // …and direct edits are blocked even for the service role.
    const { error } = await admin.from("shifts").update({ counted_cash: 16000 }).eq("id", shift.id);
    expect(error?.message).toMatch(/SHIFT_CLOSED/);
  });

  it("counts each correction once: same-shift duplicate removes the sale, return records the refund", async () => {
    const f = await freshShop();
    const soap = await addSimple(f.owner.api, "Soap", 1000, "bar");
    await f.owner.api.receiveStock(crypto.randomUUID(), soap.id, unit(soap, "bar").id, 10);
    const shift = await f.cashier.api.openShift(crypto.randomUUID(), 5000, f.deviceId);
    const sale = () => f.cashier.api.completeSale(salePayload(shift, f.deviceId, f.cashier.userId,
      [{ product: soap, unit: "bar", quantity: 2 }], { method: "cash", tendered: 2000 }));
    const s1 = await sale();
    const s2 = await sale(); // a duplicate entry
    const s3 = await sale(); // later returned
    expect(await stockOf(soap.id)).toBe(4);

    await f.owner.api.reverseSale({ clientId: crypto.randomUUID(), saleId: s2.id!, kind: "duplicate", reason: "Tapped twice" });
    await f.owner.api.reverseSale({ clientId: crypto.randomUUID(), saleId: s3.id!, kind: "return", reason: "Customer returned unopened",
      refundAmount: 2000, refundMethod: "cash", goodsReturned: true });
    await expectCode(
      f.owner.api.reverseSale({ clientId: crypto.randomUUID(), saleId: s3.id!, kind: "duplicate", reason: "again" }),
      "ALREADY_REVERSED",
    );
    const t = await f.owner.api.shiftSummary(shift.id);
    // s1 + s3 were real cash sales (s2 never happened); s3's money went back out as a refund.
    expect(t).toMatchObject({ cash_sales: 4000, cash_refunds: 2000, duplicates_removed: 1, expected_cash: 5000 + 4000 - 2000 });
    expect(await stockOf(soap.id)).toBe(8);
    expect(s1.receipt_no).toBe(1);
  });
});

describe("5. Historical accuracy", () => {
  it("old receipt keeps carton of 24 after the catalogue changes to 20; reversal restores 24 exactly once", async () => {
    const f = await freshShop();
    const water = await addWater(f.owner.api);
    await f.owner.api.receiveStock(crypto.randomUUID(), water.id, unit(water, "carton").id, 2); // 48
    const shift = await f.cashier.api.openShift(crypto.randomUUID(), 0, f.deviceId);
    const sale = await f.cashier.api.completeSale(salePayload(shift, f.deviceId, f.cashier.userId,
      [{ product: water, unit: "carton", quantity: 1 }], { method: "cash", tendered: 6000 }));
    expect(await stockOf(water.id)).toBe(24);

    await f.owner.api.saveProduct({
      id: water.id, name: water.name, variant: water.variant, category: water.category, base_unit: water.base_unit,
      low_stock_threshold: 0, units: water.units.map((u) => (u.name === "carton" ? { ...u, base_qty: 20, prices: { retail: 5000 } } : u)),
    });
    expect(unit(await getProduct(f.owner.api, water.id), "carton").base_qty).toBe(20);

    const old = await f.cashier.api.getReceipt(sale.id!);
    expect(old.lines[0]).toMatchObject({ unit_name: "carton", unit_base_qty: 24, quantity: 1, unit_price: 6000, base_qty_total: 24 });

    const revId = crypto.randomUUID();
    const rev = await f.owner.api.reverseSale({ clientId: revId, saleId: sale.id!, kind: "return", reason: "Wrong water brand",
      refundAmount: 6000, refundMethod: "cash", goodsReturned: true });
    expect(rev.status).toBe("reversed");
    expect(await stockOf(water.id)).toBe(48);
    // Retrying the same reversal request is a no-op; a second reversal is refused.
    const again = await f.owner.api.reverseSale({ clientId: revId, saleId: sale.id!, kind: "return", reason: "Wrong water brand",
      refundAmount: 6000, refundMethod: "cash" });
    expect(again.replayed).toBe(true);
    await expectCode(f.owner.api.reverseSale({ clientId: crypto.randomUUID(), saleId: sale.id!, kind: "return", reason: "x again",
      refundAmount: 6000, refundMethod: "cash" }), "ALREADY_REVERSED");
    expect(await stockOf(water.id)).toBe(48);
    expect(await countRows("stock_movements", f.shopId, { kind: "reversal" })).toBe(1);
  });
});

describe("7. Permissions", () => {
  it("a cashier cannot edit prices or approve reversals, even with direct requests", async () => {
    const f = await freshShop();
    const water = await addWater(f.owner.api);
    await f.owner.api.receiveStock(crypto.randomUUID(), water.id, unit(water, "carton").id, 1);
    const shift = await f.cashier.api.openShift(crypto.randomUUID(), 0, f.deviceId);
    const sale = await f.cashier.api.completeSale(salePayload(shift, f.deviceId, f.cashier.userId,
      [{ product: water, unit: "bottle", quantity: 1 }], { method: "cash", tendered: 300 }));

    await expectCode(f.cashier.api.saveProduct({ id: water.id, name: "Water", base_unit: "bottle",
      units: [{ id: unit(water, "bottle").id, name: "bottle", base_qty: 1, is_base: true, prices: { retail: 1 } }] }), "OWNER_ONLY");
    await expectCode(f.cashier.api.reverseSale({ clientId: crypto.randomUUID(), saleId: sale.id!, kind: "duplicate", reason: "mine" }), "OWNER_ONLY");
    await expectCode(f.cashier.api.receiveStock(crypto.randomUUID(), water.id, unit(water, "carton").id, 5), "OWNER_ONLY");
    await expectCode(f.cashier.api.adjustStock(crypto.randomUUID(), water.id, "count_correction", 500, "count"), "OWNER_ONLY");

    // Direct table writes through the REST API are refused.
    const upd = await f.cashier.sb.from("unit_prices").update({ price_pesewas: 1 }).eq("unit_id", unit(water, "bottle").id).select();
    expect(upd.error?.code).toBe("42501");
    const ins = await f.cashier.sb.from("reversals").insert({ shop_id: f.shopId, sale_id: sale.id, client_id: crypto.randomUUID(),
      kind: "duplicate", reason: "direct", goods_returned: true, same_shift: true, actor_id: f.cashier.userId, actor_name: "x" });
    expect(ins.error?.code).toBe("42501");
    const raw = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/products?id=eq.${water.id}`, {
      method: "PATCH",
      headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, Authorization: `Bearer ${f.cashier.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ stock_on_hand: 9999 }),
    });
    expect(raw.status).toBe(403);

    // Custom price overrides are owner-only.
    await expectCode(f.cashier.api.completeSale(salePayload(shift, f.deviceId, f.cashier.userId,
      [{ product: water, unit: "bottle", quantity: 1, tier: "custom", price: 100 }], { method: "cash", tendered: 100 })),
      "PRICE_OVERRIDE_NOT_ALLOWED");
    // A tampered price on an approved tier is refused too.
    await expectCode(f.cashier.api.completeSale(salePayload(shift, f.deviceId, f.cashier.userId,
      [{ product: water, unit: "bottle", quantity: 1, price: 100 }], { method: "cash", tendered: 100 })),
      "CATALOGUE_CHANGED");

    const { data: price } = await admin.from("unit_prices").select("price_pesewas").eq("unit_id", unit(water, "bottle").id).eq("tier", "retail").single();
    expect(price!.price_pesewas).toBe(300);
    const { data: s } = await admin.from("sales").select("status").eq("id", sale.id!).single();
    expect(s!.status).toBe("completed");
    // Cashiers cannot read the stock ledger (owner report).
    const led = await f.cashier.sb.from("stock_movements").select("id");
    expect(led.data).toEqual([]);
  });

  it("a second shop cannot read the first shop's receipts", async () => {
    const a = await freshShop("Shop A");
    const b = await freshShop("Shop B");
    const water = await addWater(a.owner.api);
    await a.owner.api.receiveStock(crypto.randomUUID(), water.id, unit(water, "carton").id, 1);
    const shift = await a.cashier.api.openShift(crypto.randomUUID(), 0, a.deviceId);
    const sale = await a.cashier.api.completeSale(salePayload(shift, a.deviceId, a.cashier.userId,
      [{ product: water, unit: "bottle", quantity: 1 }], { method: "cash", tendered: 300 }));

    for (const actor of [b.owner, b.cashier]) {
      for (const table of ["sales", "sale_lines", "payments", "products", "shifts", "shops"]) {
        const { data, error } = await actor.sb.from(table).select("*").eq(table === "shops" ? "id" : "shop_id", a.shopId);
        expect(error).toBeNull();
        expect(data).toEqual([]);
      }
      await expectCode(actor.api.getReceipt(sale.id!), "RECEIPT_NOT_FOUND");
      await expectCode(actor.api.shiftSummary(shift.id), "SHIFT_NOT_FOUND");
    }
    // Shop B cannot sell into shop A's shift or reverse its sale.
    await expectCode(b.cashier.api.completeSale(salePayload(shift, a.deviceId, b.cashier.userId,
      [{ product: water, unit: "bottle", quantity: 1 }], { method: "cash", tendered: 300 })), "SHIFT_NOT_OPEN");
    await expectCode(b.owner.api.reverseSale({ clientId: crypto.randomUUID(), saleId: sale.id!, kind: "duplicate", reason: "steal" }),
      "RECEIPT_NOT_FOUND");
    // Anonymous visitors see nothing.
    const anon = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/sales?select=*`, {
      headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY! },
    });
    expect([401, 403]).toContain(anon.status);
  });
});

describe("8. Pending MoMo", () => {
  it("leaving to check the wallet keeps the basket; nothing is sold until the cashier confirms", async () => {
    const f = await freshShop();
    const water = await addWater(f.owner.api);
    await f.owner.api.receiveStock(crypto.randomUUID(), water.id, unit(water, "carton").id, 1);
    const shift = await f.cashier.api.openShift(crypto.randomUUID(), 0, f.deviceId);

    // Phone storage (survives leaving the app / reload).
    const mem = new Map<string, string>();
    const storage: KeyValueStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v), removeItem: (k) => void mem.delete(k) };
    const basket = emptyBasket();
    basket.lines = [{ key: "l1", productId: water.id, unitId: unit(water, "carton").id, quantity: 1, tier: "retail" }];
    basket.payment = { method: "momo", tenderedText: "", momoReference: "", momoWaitingSince: new Date().toISOString() };
    saveBasket(storage, basket);

    // An unconfirmed MoMo checkout is refused by the server.
    const payload = salePayload(shift, f.deviceId, f.cashier.userId, [{ product: water, unit: "carton", quantity: 1 }],
      { method: "momo", momo_confirmed: false }, basket.clientSaleId);
    await expectCode(f.cashier.api.completeSale(payload), "MOMO_NOT_CONFIRMED");

    // Cashier leaves and comes back.
    const back = loadBasket(storage);
    expect(back.lines).toEqual(basket.lines);
    expect(back.clientSaleId).toBe(basket.clientSaleId);
    expect(back.payment.momoWaitingSince).not.toBeNull();

    expect(await countRows("sales", f.shopId)).toBe(0);
    expect(await stockOf(water.id)).toBe(24);
    expect((await f.cashier.api.shiftSummary(shift.id)).momo_sales).toBe(0);

    // Money arrives; cashier confirms with the same checkout id.
    const r = await f.cashier.api.completeSale({ ...payload, payment: { method: "momo", momo_confirmed: true, momo_reference: "8812" } });
    expect(r.client_sale_id).toBe(basket.clientSaleId);
    expect(await stockOf(water.id)).toBe(0);
    expect((await f.cashier.api.shiftSummary(shift.id)).momo_sales).toBe(6000);
  });
});

describe("Shift rules", () => {
  it("requires an open shift, a non-empty basket and the shift's own phone", async () => {
    const f = await freshShop();
    const water = await addWater(f.owner.api);
    await f.owner.api.receiveStock(crypto.randomUUID(), water.id, unit(water, "carton").id, 1);
    const fake = { id: crypto.randomUUID() };
    await expectCode(f.cashier.api.completeSale(salePayload(fake, f.deviceId, f.cashier.userId,
      [{ product: water, unit: "bottle", quantity: 1 }], { method: "cash", tendered: 300 })), "SHIFT_NOT_OPEN");
    const shift = await f.cashier.api.openShift(crypto.randomUUID(), 0, f.deviceId);
    await expectCode(f.owner.api.openShift(crypto.randomUUID(), 0, f.deviceId), "SHIFT_ALREADY_OPEN");
    await expectCode(f.cashier.api.completeSale({ ...salePayload(shift, f.deviceId, f.cashier.userId, [], { method: "cash", tendered: 0 }) }), "EMPTY_BASKET");
    await expectCode(f.cashier.api.completeSale(salePayload(shift, "another-phone-123", f.cashier.userId,
      [{ product: water, unit: "bottle", quantity: 1 }], { method: "cash", tendered: 300 })), "WRONG_DEVICE");
  });

  it("damage and count corrections need a reason and are traceable", async () => {
    const f = await freshShop();
    const water = await addWater(f.owner.api);
    await f.owner.api.receiveStock(crypto.randomUUID(), water.id, unit(water, "carton").id, 1, "opening");
    await expectCode(f.owner.api.adjustStock(crypto.randomUUID(), water.id, "damage", 2, ""), "REASON_REQUIRED");
    await f.owner.api.adjustStock(crypto.randomUUID(), water.id, "damage", 2, "Two bottles burst");
    await f.owner.api.adjustStock(crypto.randomUUID(), water.id, "count_correction", 20, "Evening count");
    expect(await stockOf(water.id)).toBe(20);
    const { data } = await f.owner.sb.from("stock_movements").select("kind, qty_delta, balance_after, reason").eq("product_id", water.id).order("id");
    expect(data).toEqual([
      { kind: "opening", qty_delta: 24, balance_after: 24, reason: null },
      { kind: "damage", qty_delta: -2, balance_after: 22, reason: "Two bottles burst" },
      { kind: "count_correction", qty_delta: -2, balance_after: 20, reason: "Evening count" },
    ]);
    await f.owner.api.setArchived(water.id, true);
    const p = await getProduct(f.owner.api, water.id);
    expect(p.archived).toBe(true);
  });
});
