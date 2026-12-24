import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { Catalogue, Customer, Me, Product, Receipt, SalePayload, Shift, Shop } from "../types";
import { PosError } from "../api";
import { demandByProduct } from "../basket";
import { productTitle } from "../units";

export interface OutboxItem {
  client_sale_id: string;
  payload: SalePayload;
  status: "pending" | "conflict";
  attempts: number;
  created_at: string;
  last_attempt_at?: string;
  last_error?: { code: string; detail: Record<string, unknown>; message: string };
}

export interface Profile {
  user_id: string;
  email: string;
  me: Me;
  shop: Shop;
}

interface PosDB extends DBSchema {
  kv: { key: string; value: unknown };
  products: { key: string; value: Product };
  receipts: { key: string; value: Receipt; indexes: { by_sold_at: string } };
  outbox: { key: string; value: OutboxItem; indexes: { by_created: string } };
}

export type PosDatabase = IDBPDatabase<PosDB>;

export function openPosDb(name = "ashantis-pos"): Promise<PosDatabase> {
  return openDB<PosDB>(name, 1, {
    upgrade(db) {
      db.createObjectStore("kv");
      db.createObjectStore("products", { keyPath: "id" });
      const r = db.createObjectStore("receipts", { keyPath: "client_sale_id" });
      r.createIndex("by_sold_at", "sold_at");
      const o = db.createObjectStore("outbox", { keyPath: "client_sale_id" });
      o.createIndex("by_created", "created_at");
    },
  });
}

// ---------------------------------------------------------------------------
// Key/value
// ---------------------------------------------------------------------------
export async function kvGet<T>(db: PosDatabase, key: string): Promise<T | undefined> {
  return (await db.get("kv", key)) as T | undefined;
}
export async function kvSet(db: PosDatabase, key: string, value: unknown) {
  await db.put("kv", value, key);
}

export async function getDeviceId(db: PosDatabase): Promise<string> {
  let id = await kvGet<string>(db, "device_id");
  if (!id) {
    id = crypto.randomUUID();
    await kvSet(db, "device_id", id);
  }
  return id;
}

export async function getProducts(db: PosDatabase): Promise<Product[]> {
  const list = await db.getAll("products");
  return list.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name) || a.variant.localeCompare(b.variant));
}

function outboxDemand(items: OutboxItem[]): Map<string, number> {
  return demandByProduct(
    items.flatMap((i) => i.payload.lines.map((l) => ({ productId: l.product_id, baseQty: l.unit_base_qty * l.quantity }))),
  );
}

/**
 * Replace the local catalogue with a fresh server copy.
 * Local stock = server stock minus sales still queued on this phone (they are not on the server yet).
 */
export async function saveCatalogue(db: PosDatabase, cat: Catalogue, email?: string) {
  const tx = db.transaction(["kv", "products", "outbox"], "readwrite");
  const queued = await tx.objectStore("outbox").getAll();
  const demand = outboxDemand(queued);
  const products = tx.objectStore("products");
  await products.clear();
  for (const p of cat.products) {
    await products.put({ ...p, stock_on_hand: Math.max(0, p.stock_on_hand - (demand.get(p.id) ?? 0)) });
  }
  const kv = tx.objectStore("kv");
  await kv.put(cat.shop, "shop");
  await kv.put(cat.me, "me");
  await kv.put(cat.open_shift, "open_shift");
  await kv.put(cat.customers ?? [], "customers");
  await kv.put({ server_time: cat.server_time, synced_at: new Date().toISOString() }, "catalogue_meta");
  if (email) {
    const profile: Profile = { user_id: cat.me.user_id, email, me: cat.me, shop: cat.shop };
    await kv.put(profile, "profile");
  }
  await tx.done;
}

/**
 * The customer book as this phone knows it. Book sales still queued on this phone are not on the server yet,
 * so they are added to the balances here (the same way queued sales are taken off local stock).
 */
export async function getCustomers(db: PosDatabase): Promise<Customer[]> {
  const [list, queued] = await Promise.all([kvGet<Customer[]>(db, "customers"), db.getAll("outbox")]);
  const owed = new Map<string, number>();
  for (const i of queued) {
    const cid = i.payload.payment.method === "credit" ? i.payload.payment.customer_id : undefined;
    if (!cid) continue;
    const total = i.payload.lines.reduce((s, l) => s + l.unit_price * l.quantity, 0);
    owed.set(cid, (owed.get(cid) ?? 0) + total);
  }
  return (list ?? []).map((c) => (owed.has(c.id) ? { ...c, balance: c.balance + owed.get(c.id)! } : c));
}

/** Put one customer (new or edited on the server) into the phone's copy of the book. */
export async function putCustomer(db: PosDatabase, c: Customer) {
  const list = (await kvGet<Customer[]>(db, "customers")) ?? [];
  const i = list.findIndex((x) => x.id === c.id);
  const clean: Customer = { id: c.id, name: c.name, phone: c.phone, credit_limit: c.credit_limit, note: c.note, active: c.active,
    created_at: c.created_at, balance: c.balance, last_payment_at: c.last_payment_at, last_credit_at: c.last_credit_at };
  if (i >= 0) list[i] = clean;
  else list.push(clean);
  list.sort((a, b) => a.name.localeCompare(b.name));
  await kvSet(db, "customers", list);
}

export async function getOpenShift(db: PosDatabase) {
  return (await kvGet<Shift | null>(db, "open_shift")) ?? null;
}

// ---------------------------------------------------------------------------
// Sales
// ---------------------------------------------------------------------------

/**
 * Record a sale the server has confirmed. Deducts local stock once (a replayed receipt does not deduct again).
 */
export async function recordServerSale(db: PosDatabase, receipt: Receipt) {
  const tx = db.transaction(["receipts", "products"], "readwrite");
  const existing = await tx.objectStore("receipts").get(receipt.client_sale_id);
  if (!existing) {
    const products = tx.objectStore("products");
    for (const l of receipt.lines) {
      const p = await products.get(l.product_id);
      if (p) await products.put({ ...p, stock_on_hand: Math.max(0, p.stock_on_hand - l.base_qty_total) });
    }
  }
  await tx.objectStore("receipts").put({ ...existing, ...receipt, sync: "synced" });
  await tx.done;
}

/**
 * Save a sale on this phone. The receipt, the local stock deduction and the queued upload are written
 * in ONE IndexedDB transaction, so either all three survive a crash/refresh or none do.
 * Idempotent on client_sale_id: a double tap returns the receipt already saved.
 */
export async function saveOfflineSale(db: PosDatabase, payload: SalePayload, receipt: Receipt): Promise<Receipt> {
  const tx = db.transaction(["receipts", "products", "outbox"], "readwrite");
  const receipts = tx.objectStore("receipts");
  const existing = await receipts.get(payload.client_sale_id);
  if (existing) {
    await tx.done;
    return { ...existing, replayed: true };
  }
  const products = tx.objectStore("products");
  const demand = demandByProduct(payload.lines.map((l) => ({ productId: l.product_id, baseQty: l.unit_base_qty * l.quantity })));
  const short: Record<string, unknown>[] = [];
  const loaded = new Map<string, Product>();
  for (const [pid, need] of demand) {
    const p = await products.get(pid);
    if (!p) {
      tx.abort();
      await tx.done.catch(() => undefined);
      throw new PosError("UNIT_NOT_FOUND");
    }
    loaded.set(pid, p);
    if (need > p.stock_on_hand) {
      short.push({ product_id: pid, name: productTitle(p), base_unit: p.base_unit, available: p.stock_on_hand, requested: need });
    }
  }
  if (short.length) {
    tx.abort();
    await tx.done.catch(() => undefined);
    throw new PosError("INSUFFICIENT_STOCK", { items: short });
  }
  for (const [pid, need] of demand) {
    const p = loaded.get(pid)!;
    await products.put({ ...p, stock_on_hand: p.stock_on_hand - need });
  }
  const saved: Receipt = { ...receipt, sync: "pending" };
  await receipts.put(saved);
  await tx.objectStore("outbox").put({
    client_sale_id: payload.client_sale_id,
    payload,
    status: "pending",
    attempts: 0,
    created_at: new Date().toISOString(),
  });
  await tx.done; // success is only reported after the transaction has committed
  return saved;
}

export async function listOutbox(db: PosDatabase): Promise<OutboxItem[]> {
  return db.getAllFromIndex("outbox", "by_created");
}

export async function outboxCounts(db: PosDatabase) {
  const items = await db.getAll("outbox");
  return {
    pending: items.filter((i) => i.status === "pending").length,
    conflicts: items.filter((i) => i.status === "conflict").length,
  };
}

/** Server has the sale: drop it from the queue and attach the server receipt number. Local prices are kept. */
export async function markSynced(db: PosDatabase, clientSaleId: string, server: Receipt) {
  const tx = db.transaction(["outbox", "receipts"], "readwrite");
  const local = await tx.objectStore("receipts").get(clientSaleId);
  await tx.objectStore("receipts").put({
    ...(local ?? server),
    id: server.id,
    receipt_no: server.receipt_no,
    recorded_at: server.recorded_at,
    status: server.status,
    reversal: server.reversal,
    sync: "synced",
  });
  await tx.objectStore("outbox").delete(clientSaleId);
  await tx.done;
}

export async function markConflict(db: PosDatabase, clientSaleId: string, err: PosError, message: string) {
  const tx = db.transaction(["outbox", "receipts"], "readwrite");
  const item = await tx.objectStore("outbox").get(clientSaleId);
  if (item) {
    await tx.objectStore("outbox").put({
      ...item,
      status: "conflict",
      attempts: item.attempts + 1,
      last_attempt_at: new Date().toISOString(),
      last_error: { code: err.code, detail: err.detail, message },
    });
    const r = await tx.objectStore("receipts").get(clientSaleId);
    if (r) await tx.objectStore("receipts").put({ ...r, sync: "conflict" });
  }
  await tx.done;
}

export async function updateOutboxItem(db: PosDatabase, item: OutboxItem) {
  await db.put("outbox", item);
}

export async function listReceipts(db: PosDatabase): Promise<Receipt[]> {
  const all = await db.getAllFromIndex("receipts", "by_sold_at");
  return all.reverse();
}

export async function getLocalReceipt(db: PosDatabase, clientSaleId: string) {
  return db.get("receipts", clientSaleId);
}

export async function putLocalReceipt(db: PosDatabase, r: Receipt) {
  await db.put("receipts", r);
}

/** Wipe everything except the device id and the outbox (used on sign-out when nothing is queued). */
export async function clearLocalSession(db: PosDatabase) {
  const tx = db.transaction(["kv", "products", "receipts"], "readwrite");
  const deviceId = await tx.objectStore("kv").get("device_id");
  await tx.objectStore("kv").clear();
  if (deviceId) await tx.objectStore("kv").put(deviceId, "device_id");
  await tx.objectStore("products").clear();
  await tx.objectStore("receipts").clear();
  await tx.done;
}
