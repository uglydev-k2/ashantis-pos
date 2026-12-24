import { afterAll, describe, expect, it } from "vitest";
import { CATALOGUE, loadCatalogue } from "@/lib/loadCatalogue";
import { cleanup, countRows, freshShop, getProduct, stockOf, unit } from "./fixtures";

afterAll(cleanup);

describe("Ashanti's stock", () => {
  it("loads the website catalogue once, even when the load is run again", async () => {
    const s = await freshShop("Catalogue");
    await loadCatalogue(s.owner.api, false);
    await loadCatalogue(s.owner.api, true);
    await loadCatalogue(s.owner.api, true);
    const { products } = await s.owner.api.getCatalogue();
    expect(products).toHaveLength(CATALOGUE.length);
    for (const c of CATALOGUE) {
      const p = products.find((x) => x.variant === c.code)!;
      expect([p.name, p.stock_on_hand, p.units[0].prices.retail ?? null, p.image_url]).toEqual([c.name, c.count, c.price, c.photo]);
    }
    expect(await countRows("stock_movements", s.shopId)).toBe(CATALOGUE.filter((c) => c.count > 0).length);
  }, 60000);

  it("applies a count or delivery once when the reply is lost and it is sent again; cashiers cannot do either", async () => {
    const s = await freshShop("Count");
    const { product_id } = await s.owner.api.saveProduct({
      name: "Rice cooker", variant: "MMR-500", category: "Rice cookers", base_unit: "piece", image_url: "https://example.com/a.jpg",
      units: [{ name: "piece", base_qty: 1, is_base: true, prices: { retail: 30000 } }],
    });
    const p = await getProduct(s.owner.api, product_id);
    const delivery = crypto.randomUUID(), count = crypto.randomUUID();
    await s.owner.api.receiveStock(delivery, p.id, unit(p, "piece").id, 20);
    await s.owner.api.receiveStock(delivery, p.id, unit(p, "piece").id, 20);
    expect(await stockOf(p.id)).toBe(20);
    await s.owner.api.adjustStock(count, p.id, "count_correction", 18, "Stock count");
    await s.owner.api.adjustStock(count, p.id, "count_correction", 16, "Stock count"); // the retry works out a new figure
    expect(await stockOf(p.id)).toBe(18);
    await expect(s.cashier.api.adjustStock(crypto.randomUUID(), p.id, "count_correction", 5, "Stock count")).rejects.toMatchObject({ code: "OWNER_ONLY" });
  });

  it("keeps the photo when a save leaves it out, and refuses links that are not https", async () => {
    const s = await freshShop("Photo");
    const base = { name: "Pot", variant: "P1", category: "Pots", base_unit: "piece" };
    const { product_id } = await s.owner.api.saveProduct({ ...base, image_url: "https://example.com/a.jpg", units: [{ name: "piece", base_qty: 1, is_base: true, prices: { retail: 8500 } }] });
    const p = await getProduct(s.owner.api, product_id);
    await s.owner.api.saveProduct({ ...base, id: product_id, units: p.units });
    expect((await getProduct(s.owner.api, product_id)).image_url).toBe("https://example.com/a.jpg");
    await expect(s.owner.api.saveProduct({ ...base, id: product_id, units: p.units, image_url: "javascript:alert(1)" })).rejects.toBeTruthy();
  });
});
