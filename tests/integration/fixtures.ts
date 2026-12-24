import { config } from "dotenv";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { PosApi } from "@/lib/api";
import type { Product, SalePayload } from "@/lib/types";
import { receiptCodeFor } from "@/lib/basket";

config({ path: ".env.local" });
export const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY!;
if (!URL || !ANON || !SERVICE) throw new Error("Integration tests need .env.local (npm run env:local) and a running local Supabase.");

export const admin = createClient(URL, SERVICE, { auth: { persistSession: false } });

const createdShops: string[] = [];
const createdUsers: string[] = [];

export interface Actor {
  api: PosApi;
  sb: SupabaseClient;
  userId: string;
  token: string;
}

async function makeUser(label: string): Promise<{ id: string; email: string; password: string }> {
  const email = `${label}-${crypto.randomUUID().slice(0, 8)}@test.akpos.test`;
  const password = `pw-${crypto.randomUUID()}`;
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  createdUsers.push(data.user!.id);
  return { id: data.user!.id, email, password };
}

async function signIn(email: string, password: string, userId: string): Promise<Actor> {
  const sb = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return { api: new PosApi(sb), sb, userId, token: data.session!.access_token };
}

export interface ShopFixture {
  shopId: string;
  owner: Actor;
  cashier: Actor;
  deviceId: string;
}

/** A brand-new shop with an owner and a cashier. Marked is_demo so cleanup can purge it. */
export async function freshShop(name = "Test Shop"): Promise<ShopFixture> {
  const o = await makeUser("owner");
  const c = await makeUser("cashier");
  const owner = await signIn(o.email, o.password, o.id);
  const { shop_id } = await owner.api.createShop(`${name} ${crypto.randomUUID().slice(0, 4)}`, "Cape Coast", "Owner");
  createdShops.push(shop_id);
  await must(admin.from("shops").update({ is_demo: true }).eq("id", shop_id));
  await must(admin.from("memberships").insert({ shop_id, user_id: c.id, role: "cashier", display_name: "Cashier" }));
  const cashier = await signIn(c.email, c.password, c.id);
  return { shopId: shop_id, owner, cashier, deviceId: `test-device-${crypto.randomUUID()}` };
}

async function must<T extends { error: unknown }>(p: PromiseLike<T>): Promise<T> {
  const r = await p;
  if (r.error) throw r.error;
  return r;
}

export async function cleanup() {
  for (const id of createdShops.splice(0)) await admin.rpc("purge_demo_shop", { p_shop_id: id });
  for (const id of createdUsers.splice(0)) await admin.auth.admin.deleteUser(id);
}

/** Water 500 ml: bottle(1) / pack(6) / carton(24) with retail + wholesale prices. */
export async function addWater(api: PosApi, opts: { cartonSize?: number } = {}) {
  const { product_id } = await api.saveProduct({
    name: "Water", variant: "500 ml", category: "Drinks", base_unit: "bottle", low_stock_threshold: 6,
    units: [
      { name: "bottle", base_qty: 1, is_base: true, prices: { retail: 300, wholesale: 270 } },
      { name: "pack", base_qty: 6, prices: { retail: 1700 } },
      { name: "carton", base_qty: opts.cartonSize ?? 24, prices: { retail: 6000, wholesale: 5600 } },
    ],
  });
  return getProduct(api, product_id);
}

export async function addSimple(api: PosApi, name: string, retail: number, baseUnit = "packet") {
  const { product_id } = await api.saveProduct({
    name, variant: "", category: "Food", base_unit: baseUnit, low_stock_threshold: 0,
    units: [{ name: baseUnit, base_qty: 1, is_base: true, prices: { retail } }],
  });
  return getProduct(api, product_id);
}

export async function getProduct(api: PosApi, id: string): Promise<Product> {
  const cat = await api.getCatalogue();
  return cat.products.find((p) => p.id === id)!;
}

export function unit(p: Product, name: string) {
  const u = p.units.find((x) => x.name === name);
  if (!u) throw new Error(`no unit ${name}`);
  return u;
}

export async function stockOf(productId: string): Promise<number> {
  const { data } = await must(admin.from("products").select("stock_on_hand").eq("id", productId).single());
  return (data as { stock_on_hand: number }).stock_on_hand;
}

export async function countRows(table: string, shopId: string, extra: Record<string, unknown> = {}) {
  let q = admin.from(table).select("*", { count: "exact", head: true }).eq("shop_id", shopId);
  for (const [k, v] of Object.entries(extra)) q = q.eq(k, v);
  const { count, error } = await q;
  if (error) throw error;
  return count ?? 0;
}

type Line = { product: Product; unit: string; quantity: number; tier?: "retail" | "wholesale" | "custom"; price?: number };

export function salePayload(
  shift: { id: string },
  deviceId: string,
  cashierId: string,
  lines: Line[],
  payment: SalePayload["payment"],
  clientSaleId = crypto.randomUUID(),
): SalePayload {
  return {
    client_sale_id: clientSaleId,
    receipt_code: receiptCodeFor(clientSaleId),
    shift_id: shift.id,
    device_id: deviceId,
    origin: "online",
    sold_at: new Date().toISOString(),
    cashier_id: cashierId,
    payment,
    lines: lines.map((l) => {
      const u = unit(l.product, l.unit);
      const tier = l.tier ?? "retail";
      return {
        product_id: l.product.id,
        unit_id: u.id,
        quantity: l.quantity,
        price_tier: tier,
        unit_price: l.price ?? (tier === "custom" ? 0 : u.prices[tier]!),
        unit_base_qty: u.base_qty,
      };
    }),
  };
}
