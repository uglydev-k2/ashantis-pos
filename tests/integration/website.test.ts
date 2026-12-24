import { afterAll, describe, expect, it } from "vitest";
import { GET } from "@/app/api/website/stock/route";
import { POST as ORDER } from "@/app/api/website/orders/route";
import { POST as CANCEL } from "@/app/api/website/orders/cancel/route";
import { addSimple, cleanup, countRows, freshShop, salePayload, stockOf } from "./fixtures";

afterAll(cleanup);

const call = async (fn: (r: Request) => Promise<Response>, key: string, body?: unknown) => {
  const r = await fn(new Request("http://till.test/api", { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${key}` }, body: body ? JSON.stringify(body) : undefined }));
  return { status: r.status, body: await r.json() };
};

async function linkedShop(stock: number) {
  const s = await freshShop("Web");
  const add = async (name: string, code: string, n: number) => {
    const p = await addSimple(s.owner.api, name, 30000, "piece");
    await s.owner.api.saveProduct({ ...p, variant: code, units: p.units });
    if (n) await s.owner.api.receiveStock(crypto.randomUUID(), p.id, p.units[0].id, n);
    return { ...p, variant: code };
  };
  const cooker = await add("Rice cooker", "MMR-500", stock);
  const kettle = await add("Kettle", "958-4", 5);
  return { s, cooker, kettle, key: (await s.owner.api.createWebsiteKey()).key };
}

describe("website stock link", () => {
  it("shares one stock count both ways", async () => {
    const { s, cooker, key } = await linkedShop(3);
    const seen = async () => (await call(GET, key)).body.products.find((p: { code: string }) => p.code === "MMR-500");
    expect(await seen()).toMatchObject({ available: 3, sold_out: false });

    // Website sells one: the till sees it.
    expect(await call(ORDER, key, { order_ref: "W-1", items: [{ code: "mmr-500", quantity: 1 }] })).toMatchObject({ status: 200, body: { status: "placed" } });
    expect((await s.cashier.api.getCatalogue()).products.find((p) => p.id === cooker.id)!.stock_on_hand).toBe(2);

    // The till sells the rest: the website sees sold out and can no longer take an order.
    const shift = await s.owner.api.openShift(crypto.randomUUID(), 0, s.deviceId);
    await s.cashier.api.completeSale(salePayload(shift, s.deviceId, s.cashier.userId, [{ product: cooker, unit: "piece", quantity: 2 }], { method: "cash", tendered: 60000 }));
    expect(await seen()).toMatchObject({ available: 0, sold_out: true });
    expect(await call(ORDER, key, { order_ref: "W-2", items: [{ code: "MMR-500", quantity: 1 }] })).toMatchObject({ status: 409, body: { error: "INSUFFICIENT_STOCK", items: [{ code: "MMR-500", available: 0, requested: 1 }] } });
  });

  it("gives the last item to only one buyer", async () => {
    const { s, cooker, key } = await linkedShop(1);
    const shift = await s.owner.api.openShift(crypto.randomUUID(), 0, s.deviceId);
    const till = s.cashier.api
      .completeSale(salePayload(shift, s.deviceId, s.cashier.userId, [{ product: cooker, unit: "piece", quantity: 1 }], { method: "cash", tendered: 30000 }))
      .then(() => true, () => false);
    const web = [1, 2, 3].map((n) => call(ORDER, key, { order_ref: `R-${n}`, items: [{ code: "MMR-500", quantity: 1 }] }).then((r) => r.status === 200));
    expect((await Promise.all([till, ...web])).filter(Boolean)).toHaveLength(1);
    expect(await stockOf(cooker.id)).toBe(0);
  });

  it("counts a repeated order or cancel once, and refuses the whole order if one item is short", async () => {
    const { s, cooker, kettle, key } = await linkedShop(4);
    const order = { order_ref: "W-9", items: [{ code: "MMR-500", quantity: 1 }, { code: "958-4", quantity: 2 }, { code: "MMR-500", quantity: 1 }] };
    await Promise.all([call(ORDER, key, order), call(ORDER, key, order)]);
    expect((await call(ORDER, key, order)).body).toMatchObject({ replayed: true });
    expect([await stockOf(cooker.id), await stockOf(kettle.id)]).toEqual([2, 3]);
    expect((await call(ORDER, key, { ...order, items: [{ code: "958-4", quantity: 1 }] })).body.error).toBe("ORDER_CHANGED");

    expect((await call(ORDER, key, { order_ref: "W-10", items: [{ code: "958-4", quantity: 1 }, { code: "MMR-500", quantity: 3 }] })).status).toBe(409);
    expect(await stockOf(kettle.id)).toBe(3);

    await Promise.all([call(CANCEL, key, { order_ref: "W-9" }), call(CANCEL, key, { order_ref: "W-9" })]);
    expect([await stockOf(cooker.id), await stockOf(kettle.id)]).toEqual([4, 5]);
    expect((await call(ORDER, key, order)).body.error).toBe("ORDER_CANCELLED");
    expect(await countRows("stock_movements", s.shopId, { kind: "web_cancel" })).toBe(2);
  });

  it("refuses bad keys, bad input, other shops' products and non-owners", async () => {
    const { s, key } = await linkedShop(2);
    const other = await linkedShop(2);
    expect((await call(GET, "akweb_wrong")).status).toBe(401);
    expect((await call(ORDER, key, { order_ref: "X", items: [{ code: "NOPE", quantity: 1 }] })).body).toMatchObject({ error: "UNKNOWN_CODE", items: [{ code: "nope", problem: "unknown" }] });
    for (const items of [null, [], [{ code: "MMR-500", quantity: -1 }], [{ code: "MMR-500", quantity: 1.5 }], [{ quantity: 1 }], ["MMR-500"]])
      expect((await call(ORDER, key, { order_ref: "X", items })).body.error).toBe("BAD_ITEMS");
    expect((await call(CANCEL, other.key, { order_ref: "nothing" })).status).toBe(404);
    await expect(s.cashier.api.createWebsiteKey()).rejects.toMatchObject({ code: "OWNER_ONLY" });
    expect((await s.owner.sb.rpc("website_stock", { p_key: key })).error).toBeTruthy(); // server only
    expect((await s.owner.sb.from("website_links").select("*")).error).toBeTruthy();

    const next = (await s.owner.api.createWebsiteKey()).key;
    expect((await call(GET, key)).status).toBe(401);
    expect((await call(GET, next)).status).toBe(200);
    expect((await s.owner.api.websiteLinkStatus()).linked).toBe(true);
    await s.owner.api.removeWebsiteKey();
    expect((await call(GET, next)).status).toBe(401);
  });
});
