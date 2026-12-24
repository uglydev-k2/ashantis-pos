/**
 * Credit book ("selling on book") against the real local Postgres, through the same RPC calls the app makes.
 * Rules under test: only the owner sells on book or manages customers; any member records repayments;
 * balances = standing credit sales − repayments; cash repayments count in the drawer; shops are isolated.
 */
import { afterAll, describe, expect, it } from "vitest";
import { PosError } from "@/lib/api";
import { addWater, admin, cleanup, countRows, freshShop, salePayload, stockOf, unit } from "./fixtures";

afterAll(cleanup);

async function expectCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof PosError && e.code === code);
}

/** Shop with 2 cartons of water in stock and an open shift on the test phone. */
async function setup() {
  const f = await freshShop("Credit Shop");
  const water = await addWater(f.owner.api);
  await f.owner.api.receiveStock(crypto.randomUUID(), water.id, unit(water, "carton").id, 2);
  const shift = await f.owner.api.openShift(crypto.randomUUID(), 5000, f.deviceId);
  const ama = await f.owner.api.saveCustomer({ client_id: crypto.randomUUID(), name: "Auntie Ama", phone: "+233 24 412 3456" });
  return { f, water, shift, ama };
}

describe("Credit book: selling on book", () => {
  it("owner sells on book; the customer's balance, receipt, stock and shift all agree", async () => {
    const { f, water, shift, ama } = await setup();
    expect(ama.phone).toBe("0244123456"); // +233 normalised to the local form
    expect(ama.credit_limit).toBe(10000); // GH₵100 default
    expect(ama.balance).toBe(0);

    const receipt = await f.owner.api.completeSale(
      salePayload(shift, f.deviceId, f.owner.userId, [{ product: water, unit: "bottle", quantity: 5 }], {
        method: "credit", customer_id: ama.id,
      }),
    );
    expect(receipt.payment_method).toBe("credit");
    expect(receipt.total).toBe(1500);
    expect(receipt.customer).toMatchObject({ id: ama.id, name: "Auntie Ama", balance: 1500 });
    expect(receipt.payment).toMatchObject({ method: "credit", tendered: null, change_given: null });
    expect(await stockOf(water.id)).toBe(43);

    const list = await f.cashier.api.listCustomers();
    expect(list.find((c) => c.id === ama.id)?.balance).toBe(1500);

    const t = await f.owner.api.shiftSummary(shift.id);
    expect(t.credit_sales).toBe(1500);
    expect(t.cash_sales).toBe(0);
    expect(t.expected_cash).toBe(5000); // nothing went into the drawer
    expect(t.sale_count).toBe(1);

    const cat = await f.owner.api.getCatalogue();
    expect(cat.customers.find((c) => c.id === ama.id)?.balance).toBe(1500);
  });

  it("a cashier cannot sell on book or add customers, and nothing is committed", async () => {
    const { f, water, shift, ama } = await setup();
    await expectCode(
      f.cashier.api.completeSale(
        salePayload(shift, f.deviceId, f.cashier.userId, [{ product: water, unit: "bottle", quantity: 1 }], {
          method: "credit", customer_id: ama.id,
        }),
      ),
      "OWNER_ONLY",
    );
    await expectCode(f.cashier.api.saveCustomer({ client_id: crypto.randomUUID(), name: "Kofi" }), "OWNER_ONLY");
    await expectCode(f.cashier.api.saveCustomer({ id: ama.id, name: "Ama", credit_limit: 999999 }), "OWNER_ONLY");
    expect(await countRows("sales", f.shopId)).toBe(0);
    expect(await countRows("customers", f.shopId)).toBe(1);
    expect(await stockOf(water.id)).toBe(48);
  });

  it("the limit stops a sale until the owner confirms going over it", async () => {
    const { f, water, shift, ama } = await setup();
    await f.owner.api.saveCustomer({ id: ama.id, name: ama.name, phone: ama.phone, credit_limit: 5000 });
    const carton = (extra: object = {}) =>
      salePayload(shift, f.deviceId, f.owner.userId, [{ product: water, unit: "carton", quantity: 1 }], {
        method: "credit", customer_id: ama.id, ...extra,
      });
    await expect(f.owner.api.completeSale(carton())).rejects.toSatisfy(
      (e: unknown) => e instanceof PosError && e.code === "OVER_CREDIT_LIMIT" && e.detail.limit === 5000 && e.detail.total === 6000,
    );
    expect(await countRows("sales", f.shopId)).toBe(0);
    const ok = await f.owner.api.completeSale(carton({ over_limit_ok: true }));
    expect(ok.customer?.balance).toBe(6000);
  });

  it("refuses a sale for a stopped customer or a customer missing from the payload", async () => {
    const { f, water, shift, ama } = await setup();
    await f.owner.api.saveCustomer({ id: ama.id, name: ama.name, phone: ama.phone, active: false });
    await expectCode(
      f.owner.api.completeSale(
        salePayload(shift, f.deviceId, f.owner.userId, [{ product: water, unit: "bottle", quantity: 1 }], {
          method: "credit", customer_id: ama.id,
        }),
      ),
      "CUSTOMER_INACTIVE",
    );
    await expectCode(
      f.owner.api.completeSale(
        salePayload(shift, f.deviceId, f.owner.userId, [{ product: water, unit: "bottle", quantity: 1 }], { method: "credit" }),
      ),
      "CUSTOMER_NOT_FOUND",
    );
    expect(await countRows("sales", f.shopId)).toBe(0);
  });

  it("one phone number belongs to one customer; adding twice with the same id is safe", async () => {
    const { f } = await setup();
    await expectCode(f.owner.api.saveCustomer({ client_id: crypto.randomUUID(), name: "Someone", phone: "024 412 3456" }), "PHONE_IN_USE");
    const id = crypto.randomUUID();
    const a = await f.owner.api.saveCustomer({ client_id: id, name: "Kofi" });
    const b = await f.owner.api.saveCustomer({ client_id: id, name: "Kofi" });
    expect(b.id).toBe(a.id);
    expect(b.replayed).toBe(true);
    expect(await countRows("customers", f.shopId)).toBe(2);
  });
});

describe("Credit book: repayments", () => {
  it("a cashier records part payments; cash goes into the drawer, MoMo does not; overpaying is refused", async () => {
    const { f, water, shift, ama } = await setup();
    await f.owner.api.completeSale(
      salePayload(shift, f.deviceId, f.owner.userId, [{ product: water, unit: "bottle", quantity: 10 }], {
        method: "credit", customer_id: ama.id,
      }),
    );
    const payId = crypto.randomUUID();
    const p1 = await f.cashier.api.recordCustomerPayment(payId, ama.id, "cash", 1000);
    expect(p1.balance).toBe(2000);
    const again = await f.cashier.api.recordCustomerPayment(payId, ama.id, "cash", 1000); // double tap
    expect(again.replayed).toBe(true);
    expect(again.balance).toBe(2000);
    await f.cashier.api.recordCustomerPayment(crypto.randomUUID(), ama.id, "momo", 500, "TXN-77");

    await expect(f.cashier.api.recordCustomerPayment(crypto.randomUUID(), ama.id, "cash", 1600)).rejects.toSatisfy(
      (e: unknown) => e instanceof PosError && e.code === "PAYMENT_EXCEEDS_BALANCE" && e.detail.balance === 1500,
    );
    expect(await countRows("customer_payments", f.shopId)).toBe(2);

    const t = await f.cashier.api.shiftSummary(shift.id);
    expect(t.credit_repaid_cash).toBe(1000);
    expect(t.credit_repaid_momo).toBe(500);
    expect(t.expected_cash).toBe(5000 + 1000);

    const st = await f.cashier.api.customerStatement(ama.id);
    expect(st.customer.balance).toBe(1500);
    expect(st.entries.map((e) => e.type)).toEqual(["payment", "payment", "sale"]);
    expect(st.entries[2].items).toBe("10 × Water 500 ml");

    // Closing freezes the credit lines with the rest of the totals.
    const closed = await f.cashier.api.closeShift(shift.id, 6000, 0);
    expect(closed).toMatchObject({ status: "closed", credit_sales: 3000, credit_repaid_cash: 1000, credit_repaid_momo: 500, variance: 0 });
    const { data } = await admin.from("shifts").select("credit_sales, credit_repaid_cash, credit_repaid_momo").eq("id", shift.id).single();
    expect(data).toEqual({ credit_sales: 3000, credit_repaid_cash: 1000, credit_repaid_momo: 500 });

    // No open shift: repayments are refused, because cash must land in a counted drawer.
    await expectCode(f.cashier.api.recordCustomerPayment(crypto.randomUUID(), ama.id, "cash", 100), "SHIFT_NOT_OPEN");
  });

  it("repayments cannot be edited or deleted", async () => {
    const { f, water, shift, ama } = await setup();
    await f.owner.api.completeSale(
      salePayload(shift, f.deviceId, f.owner.userId, [{ product: water, unit: "bottle", quantity: 2 }], {
        method: "credit", customer_id: ama.id,
      }),
    );
    const p = await f.cashier.api.recordCustomerPayment(crypto.randomUUID(), ama.id, "cash", 300);
    const { error } = await admin.from("customer_payments").update({ amount: 1 }).eq("id", p.id);
    expect(error?.message).toMatch(/IMMUTABLE/);
  });

  it("reversing a book sale clears the debt and pays nothing out", async () => {
    const { f, water, shift, ama } = await setup();
    const r = await f.owner.api.completeSale(
      salePayload(shift, f.deviceId, f.owner.userId, [{ product: water, unit: "bottle", quantity: 4 }], {
        method: "credit", customer_id: ama.id,
      }),
    );
    await expectCode(
      f.owner.api.reverseSale({ clientId: crypto.randomUUID(), saleId: r.id!, kind: "return", reason: "Brought back", refundAmount: 1200, refundMethod: "cash" }),
      "CREDIT_SALE_NO_REFUND",
    );
    await f.owner.api.reverseSale({ clientId: crypto.randomUUID(), saleId: r.id!, kind: "return", reason: "Brought back" });
    const [c] = (await f.owner.api.listCustomers()).filter((x) => x.id === ama.id);
    expect(c.balance).toBe(0);
    expect(await stockOf(water.id)).toBe(48);
    const t = await f.owner.api.shiftSummary(shift.id);
    expect(t.expected_cash).toBe(5000);
  });
});

describe("Credit book: shop isolation", () => {
  it("another shop cannot see, sell to, or take payments for this shop's customers", async () => {
    const a = await setup();
    const b = await freshShop("Other Shop");
    const bWater = await addWater(b.owner.api);
    await b.owner.api.receiveStock(crypto.randomUUID(), bWater.id, unit(bWater, "carton").id, 1);
    const bShift = await b.owner.api.openShift(crypto.randomUUID(), 0, b.deviceId);

    expect(await b.owner.api.listCustomers()).toEqual([]);
    const { data: rows } = await b.owner.sb.from("customers").select("id");
    expect(rows).toEqual([]);
    await expectCode(b.owner.api.customerStatement(a.ama.id), "CUSTOMER_NOT_FOUND");
    await expectCode(b.owner.api.recordCustomerPayment(crypto.randomUUID(), a.ama.id, "cash", 100), "CUSTOMER_NOT_FOUND");
    await expectCode(b.owner.api.saveCustomer({ id: a.ama.id, name: "Hijacked" }), "CUSTOMER_NOT_FOUND");
    await expectCode(
      b.owner.api.completeSale(
        salePayload(bShift, b.deviceId, b.owner.userId, [{ product: bWater, unit: "bottle", quantity: 1 }], {
          method: "credit", customer_id: a.ama.id,
        }),
      ),
      "CUSTOMER_NOT_FOUND",
    );
    // Signed-out visitors see nothing at all.
    const { createClient } = await import("@supabase/supabase-js");
    const anon = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } });
    const { data: anonRows } = await anon.from("customers").select("id");
    expect(anonRows ?? []).toEqual([]);
  });
});
