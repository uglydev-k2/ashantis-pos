// Loads the demo shop. Safe to re-run: it removes only shops flagged is_demo and the demo logins.
//   npm run seed
import "dotenv/config";
import { config } from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { PosApi } from "../src/lib/api";
import { CATALOGUE, loadCatalogue } from "../src/lib/loadCatalogue";
import { DEMO_ACCOUNTS, DEMO_SHOP } from "./demo-data";

config({ path: ".env.local" });
const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const service = process.env.SUPABASE_SERVICE_ROLE_KEY!;
if (!url || !anon || !service) throw new Error("Missing env. Run `npm run env:local` first.");
if (!/^http:\/\/(127\.0\.0\.1|localhost)/.test(url) && process.env.ALLOW_REMOTE_SEED !== "1") {
  throw new Error(`Refusing to seed demo data into non-local Supabase (${url}). Set ALLOW_REMOTE_SEED=1 to override.`);
}

const admin = createClient(url, service, { auth: { persistSession: false } });

async function removeDemo() {
  const { data: shops, error } = await admin.from("shops").select("id").eq("is_demo", true);
  if (error) throw error;
  for (const s of shops ?? []) {
    const { error: e } = await admin.rpc("purge_demo_shop", { p_shop_id: s.id });
    if (e) throw e;
  }
  const { data: users } = await admin.auth.admin.listUsers({ perPage: 1000 });
  const demoEmails = new Set(Object.values(DEMO_ACCOUNTS).map((a) => a.email));
  for (const u of users?.users ?? []) {
    if (u.email && demoEmails.has(u.email)) await admin.auth.admin.deleteUser(u.id);
  }
  return shops?.length ?? 0;
}

async function createUser(email: string, password: string, name: string) {
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { name } });
  if (error) throw error;
  return data.user!.id;
}

async function main() {
  const removed = await removeDemo();
  const ownerId = await createUser(DEMO_ACCOUNTS.owner.email, DEMO_ACCOUNTS.owner.password, DEMO_ACCOUNTS.owner.name);
  const cashierId = await createUser(DEMO_ACCOUNTS.cashier.email, DEMO_ACCOUNTS.cashier.password, DEMO_ACCOUNTS.cashier.name);

  const ownerClient = createClient(url, anon, { auth: { persistSession: false } });
  const { error: signErr } = await ownerClient.auth.signInWithPassword(DEMO_ACCOUNTS.owner);
  if (signErr) throw signErr;
  const owner = new PosApi(ownerClient);

  const { shop_id } = await owner.createShop(DEMO_SHOP.name, DEMO_SHOP.location, DEMO_ACCOUNTS.owner.name);
  const { error: shopErr } = await admin
    .from("shops")
    .update({ is_demo: true, phone: DEMO_SHOP.phone, momo_wallet: DEMO_SHOP.momo_wallet })
    .eq("id", shop_id);
  if (shopErr) throw shopErr;
  const { error: memErr } = await admin
    .from("memberships")
    .insert({ shop_id, user_id: cashierId, role: "cashier", display_name: DEMO_ACCOUNTS.cashier.name });
  if (memErr) throw memErr;

  await loadCatalogue(owner, true);

  const book = await seedCreditBook(owner);

  console.log(`Demo shop ready${removed ? ` (replaced ${removed} old demo shop)` : ""}: ${DEMO_SHOP.name}`);
  console.log(`  owner   ${DEMO_ACCOUNTS.owner.email} / ${DEMO_ACCOUNTS.owner.password}`);
  console.log(`  cashier ${DEMO_ACCOUNTS.cashier.email} / ${DEMO_ACCOUNTS.cashier.password}`);
  console.log(`  ${CATALOGUE.length} products, owner id ${ownerId.slice(0, 8)}…`);
  console.log(`  ${book.customers} book customers owing ${(book.owed / 100).toFixed(2)} cedis`);
}

/**
 * A few regulars on the credit book, with history: book sales and repayments made on a setup shift that is
 * then closed balanced, so the demo phone still starts with no open shift.
 * Demo customers have no phone numbers on purpose: a WhatsApp reminder must never reach a real person.
 */
async function seedCreditBook(owner: PosApi) {
  const cat = await owner.getCatalogue();
  const item = (code: string) => {
    const prod = cat.products.find((x) => x.variant === code)!;
    const u = prod.units.find((x) => x.is_base)!;
    return { product_id: prod.id, unit_id: u.id, unit_price: u.prices.retail!, unit_base_qty: u.base_qty };
  };
  const device = "demo-setup-phone";
  const shift = await owner.openShift(crypto.randomUUID(), 0, device);
  const customer = (name: string, limit: number, note?: string) =>
    owner.saveCustomer({ client_id: crypto.randomUUID(), name, credit_limit: limit, note: note ?? null });
  const sellOnBook = (customerId: string, daysAgo: number, lines: { item: ReturnType<typeof item>; qty: number }[]) => {
    const id = crypto.randomUUID();
    return owner.completeSale({
      client_sale_id: id,
      receipt_code: id.replace(/-/g, "").slice(0, 8).toUpperCase(),
      shift_id: shift.id,
      device_id: device,
      origin: "offline", // lets the sale carry an earlier date, as if it was rung up days ago
      sold_at: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
      cashier_id: cat.me.user_id,
      payment: { method: "credit", customer_id: customerId, over_limit_ok: true },
      lines: lines.map((l) => ({ ...l.item, quantity: l.qty, price_tier: "retail" as const })),
    });
  };

  const akosua = await customer("Akosua, chop bar (demo)", 500000, "Pays at month end");
  await sellOnBook(akosua.id, 9, [{ item: item("958-3"), qty: 1 }, { item: item("228-10"), qty: 12 }]);
  await sellOnBook(akosua.id, 4, [{ item: item("557-4"), qty: 4 }]);
  await owner.recordCustomerPayment(crypto.randomUUID(), akosua.id, "cash", 50000);

  const yaw = await customer("Yaw, guest house (demo)", 200000);
  await sellOnBook(yaw.id, 5, [{ item: item("958-4"), qty: 6 }, { item: item("FB50"), qty: 2 }]);

  const adjoa = await customer("Adjoa (demo)", 100000);
  const s = await sellOnBook(adjoa.id, 6, [{ item: item("MMR-300"), qty: 1 }]);
  await owner.recordCustomerPayment(crypto.randomUUID(), adjoa.id, "momo", s.total, "DEMO-MOMO-1");

  const totals = await owner.shiftSummary(shift.id);
  await owner.closeShift(shift.id, totals.expected_cash, 0, "Demo setup: credit book history");
  const list = await owner.listCustomers();
  return { customers: list.length, owed: list.reduce((t, c) => t + Math.max(0, c.balance), 0) };
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
