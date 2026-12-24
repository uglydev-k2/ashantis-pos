/**
 * Scenario 6 — offline recovery. Uses the app's real IndexedDB code (fake-indexeddb in Node) and the real server.
 */
import "fake-indexeddb/auto";
import { afterAll, describe, expect, it } from "vitest";
import { PosError } from "@/lib/api";
import { checkout } from "@/lib/checkout";
import { resolveLines, addToBasket } from "@/lib/basket";
import {
  getProducts, kvGet, listOutbox, listReceipts, openPosDb, outboxCounts, saveCatalogue, getOpenShift, type Profile,
} from "@/lib/offline/db";
import { acceptAsRecorded, syncOutbox } from "@/lib/offline/sync";
import type { Product } from "@/lib/types";
import { addWater, admin, cleanup, countRows, freshShop, stockOf, unit, getProduct } from "./fixtures";

afterAll(cleanup);

function oneBottle(water: Product) {
  return resolveLines(addToBasket([], water.id, unit(water, "bottle").id, "retail", crypto.randomUUID()), [water]);
}

describe("6. Offline recovery", () => {
  it("sells the last two bottles offline, survives a reopen, and syncs exactly once after a lost reply", async () => {
    const f = await freshShop();
    const water = await addWater(f.owner.api);
    await f.owner.api.receiveStock(crypto.randomUUID(), water.id, unit(water, "bottle").id, 2, "opening");
    await f.cashier.api.openShift(crypto.randomUUID(), 0, f.deviceId);

    // Initial online sign-in and catalogue download.
    const dbName = `pos-test-${crypto.randomUUID()}`;
    let db = await openPosDb(dbName);
    await saveCatalogue(db, await f.cashier.api.getCatalogue(), "cashier@test");
    const profile = (await kvGet<Profile>(db, "profile"))!;
    const shift = await getOpenShift(db);
    expect(shift).not.toBeNull();

    // Disconnected: two separate sales of one bottle each.
    const sell = async () => {
      const products = await getProducts(db);
      const w = products.find((p) => p.id === water.id)!;
      return checkout(db, null, {
        clientSaleId: crypto.randomUUID(), resolved: oneBottle(w), payment: { method: "cash", tendered: 500 },
        shift, deviceId: f.deviceId, me: profile.me, shop: profile.shop, online: false,
      });
    };
    const s1 = await sell();
    const s2 = await sell();
    expect(s1.savedOffline && s2.savedOffline).toBe(true);
    expect(s1.receipt.payment.change_given).toBe(200);
    // A third sale is refused locally: the phone knows stock is zero.
    await expect(sell()).rejects.toSatisfy((e: unknown) => e instanceof PosError && e.code === "INSUFFICIENT_STOCK");
    expect(await countRows("sales", f.shopId)).toBe(0); // nothing reached the server

    // Reopen the app (new connection to the same on-device database), still offline.
    db.close();
    db = await openPosDb(dbName);
    const receipts = await listReceipts(db);
    expect(receipts.map((r) => r.client_sale_id).sort()).toEqual([s1.receipt.client_sale_id, s2.receipt.client_sale_id].sort());
    expect(receipts.every((r) => r.sync === "pending" && r.total === 300)).toBe(true);
    expect((await getProducts(db)).find((p) => p.id === water.id)!.stock_on_hand).toBe(0);
    expect(await outboxCounts(db)).toEqual({ pending: 2, conflicts: 0 });

    // Reconnect. The server commits the first upload but the phone never hears back.
    let dropped = 0;
    const first = await syncOutbox(db, f.cashier.api, { dropResponse: () => dropped++ === 0 });
    expect(first.networkFailed).toBe(true);
    expect(first.remaining).toBe(2);
    expect(await countRows("sales", f.shopId)).toBe(1); // committed server-side, unknown to the phone

    // Retry: the replayed id returns the existing receipt instead of selling again.
    const second = await syncOutbox(db, f.cashier.api);
    expect(second).toMatchObject({ synced: 2, replayed: 1, conflicts: 0, remaining: 0, networkFailed: false });
    const third = await syncOutbox(db, f.cashier.api);
    expect(third.synced).toBe(0);

    expect(await countRows("sales", f.shopId)).toBe(2);
    expect(await stockOf(water.id)).toBe(0);
    const { data: moves } = await admin.from("stock_movements").select("qty_delta").eq("shop_id", f.shopId).eq("kind", "sale");
    expect(moves!.reduce((s, m) => s + m.qty_delta, 0)).toBe(-2);

    const synced = await listReceipts(db);
    expect(synced.every((r) => r.sync === "synced" && r.receipt_no !== null && r.total === 300)).toBe(true);
    expect(new Set(synced.map((r) => r.receipt_no))).toEqual(new Set([1, 2]));
    expect((await getProducts(db)).find((p) => p.id === water.id)!.stock_on_hand).toBe(0);
    db.close();
  });

  it("keeps a conflicting queued sale visible with its printed price until the owner resolves it", async () => {
    const f = await freshShop();
    const water = await addWater(f.owner.api);
    await f.owner.api.receiveStock(crypto.randomUUID(), water.id, unit(water, "carton").id, 1);
    await f.cashier.api.openShift(crypto.randomUUID(), 0, f.deviceId);
    const db = await openPosDb(`pos-test-${crypto.randomUUID()}`);
    await saveCatalogue(db, await f.cashier.api.getCatalogue(), "cashier@test");
    const profile = (await kvGet<Profile>(db, "profile"))!;
    const w = (await getProducts(db)).find((p) => p.id === water.id)!;

    const sale = await checkout(db, null, {
      clientSaleId: crypto.randomUUID(), resolved: oneBottle(w), payment: { method: "cash", tendered: 300 },
      shift: await getOpenShift(db), deviceId: f.deviceId, me: profile.me, shop: profile.shop, online: false,
    });
    // Owner raises the price while the phone is offline.
    const fresh = await getProduct(f.owner.api, water.id);
    await f.owner.api.saveProduct({ ...fresh, units: fresh.units.map((u) => (u.is_base ? { ...u, prices: { retail: 350 } } : u)) });

    const r = await syncOutbox(db, f.cashier.api);
    expect(r).toMatchObject({ synced: 0, conflicts: 1, remaining: 1 });
    const [item] = await listOutbox(db);
    expect(item.status).toBe("conflict");
    expect(item.last_error?.code).toBe("CATALOGUE_CHANGED");
    expect((await listReceipts(db))[0]).toMatchObject({ sync: "conflict", total: 300 });
    // Automatic retries skip conflicts; a cashier cannot force it through.
    expect((await syncOutbox(db, f.cashier.api)).remaining).toBe(1);
    await acceptAsRecorded(db, item);
    expect((await syncOutbox(db, f.cashier.api)).conflicts).toBe(1);
    expect((await listOutbox(db))[0].last_error?.code).toBe("OWNER_ONLY");

    // Owner signs in on the phone and accepts the receipt as printed.
    await acceptAsRecorded(db, (await listOutbox(db))[0]);
    const done = await syncOutbox(db, f.owner.api, { includeConflicts: true });
    expect(done).toMatchObject({ synced: 1, remaining: 0 });
    const { data } = await admin.from("sales").select("total, cashier_id, owner_approved").eq("client_sale_id", sale.receipt.client_sale_id).single();
    expect(data).toEqual({ total: 300, cashier_id: f.cashier.userId, owner_approved: true });
    db.close();
  });
});
