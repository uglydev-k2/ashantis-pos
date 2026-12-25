// The stock link end to end: the real till database, the real install script in a stand-in for the website's
// database, and real HTTP between them. Needs `npm run webcopy:start` as well as the till's local database.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POST } from "@/app/api/website/sync/route";
import { addSimple, admin, cleanup, freshShop, stockOf, type ShopFixture } from "../integration/fixtures";

const web = (sql: string) =>
  new Promise<string>((ok, fail) => {
    const p = execFile("docker", ["exec", "-i", "supabase_db_ashantis-webcopy", "psql", "-U", "postgres", "-qtA", "-v", "ON_ERROR_STOP=1"], (e, out, err) => (e ? fail(new Error(err || e.message)) : ok(out.trim())));
    p.stdin!.end(sql);
  });

let server: Server;
let url = "";
let duringCall: (() => Promise<unknown>) | null = null;
let loseReply: () => boolean = () => false;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const r = await POST(new Request("http://till.test", { method: "POST", headers: { Authorization: req.headers.authorization ?? "" }, body }));
    const text = await r.text();
    await duringCall?.();
    if (loseReply()) return res.destroy();
    res.writeHead(r.status, { "Content-Type": "application/json" }).end(text);
  });
  await new Promise<void>((r) => server.listen(0, "0.0.0.0", r));
  url = `http://host.docker.internal:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await web("select till_link.stop();").catch(() => {});
  server.close();
  await cleanup();
});
beforeEach(async () => {
  duringCall = null;
  loseReply = () => false;
  await web(`select cron.unschedule(jobid) from cron.job; drop trigger if exists till_link_note_change on public.inventory;
    drop schema if exists till_link cascade; delete from vault.secrets where name = 'till_link_key'; delete from public.products;`);
  await web(readFileSync("website-db/install.sql", "utf8"));
});

type Item = { id: string; unit: string; code: string };
async function setup(items: { code: string; till?: number; web: number }[], start = true) {
  const s = await freshShop("Link");
  const by: Record<string, Item> = {};
  for (const i of items) {
    await web(`with p as (insert into products(sku, name, is_active) values ('${i.code}', '${i.code}', true) returning id) insert into inventory(product_id, on_hand) select id, ${i.web} from p;`);
    if (i.till === undefined) continue;
    const p = await addSimple(s.owner.api, `Item ${i.code}`, 1000, "piece");
    await s.owner.api.saveProduct({ ...p, variant: i.code, units: p.units });
    by[i.code] = { id: p.id, unit: p.units[0].id, code: i.code };
    if (i.till) await deliver(s, by[i.code], i.till);
  }
  const { key } = await s.owner.api.createWebsiteKey();
  await web(`select till_link.configure('${url}/', '${key}');`);
  if (start) {
    await web("select till_link.start(); select cron.unschedule('till-link');"); // tests run it by hand
    await sync();
    await sync();
  }
  return { s, by, key };
}
const sync = () => web("select till_link.sync();");
const deliver = (s: ShopFixture, p: Item, n: number) => s.owner.api.receiveStock(crypto.randomUUID(), p.id, p.unit, n);
const shopTakes = (s: ShopFixture, p: Item, n: number) => s.owner.api.adjustStock(crypto.randomUUID(), p.id, "damage", n, "Taken in shop");
const where = (code: string) => `where product_id = (select id from products where sku = '${code}')`;
/** What the website does at checkout, on release and on payment. */
const reserve = (code: string, n = 1) => web(`update inventory set reserved = reserved + ${n} ${where(code)} and on_hand - reserved >= ${n} returning 'ok';`);
const release = (code: string, n = 1) => web(`update inventory set reserved = reserved - ${n} ${where(code)};`);
const pay = (code: string, n = 1) => web(`update inventory set on_hand = on_hand - ${n}, reserved = reserved - ${n} ${where(code)};`);
const online = async (code: string) => Number(await web(`select on_hand - reserved from inventory ${where(code)};`));
const both = async (p: Item) => [await stockOf(p.id), await online(p.code)];

describe("automatic stock link", () => {
  it("previews without changing anything, then starts from the till's count", async () => {
    const { s, by } = await setup([{ code: "A", till: 7, web: 20 }, { code: "B", till: 0, web: 4 }, { code: "GHOST", web: 9 }], false);
    await web(`with p as (insert into products(sku, name, is_active, has_variants) values ('2050', 'Two colours', true, true) returning id),
      v as (insert into product_variants(product_id, sku, name) select id, '2050-' || c, c from p, unnest(array['blue','green']) c returning id, product_id)
      insert into inventory(product_id, variant_id, on_hand) select product_id, id, 5 from v;`);
    const preview = await web("select code, website_now, till_now, note from till_link.preview();");
    expect(preview).toContain("A|20|7|will change");
    expect(preview).toContain("B|4|0|WILL SHOW SOLD OUT");
    for (const c of ["2050-blue", "2050-green", "GHOST"]) expect(preview).toMatch(new RegExp(`${c}\\|\\d\\|\\|NOT LINKED`));
    expect(await both(by.A)).toEqual([7, 20]);
    expect(await sync()).toBe("off");

    await web("select till_link.start();");
    await sync();
    await sync();
    expect([await both(by.A), await both(by.B)]).toEqual([[7, 7], [0, 0]]);
    expect(await online("GHOST")).toBe(9);
    expect((await s.owner.api.websiteLinkStatus()).unmatched!.map((x) => x.code).sort()).toEqual(["2050-blue", "2050-green", "GHOST"]);
  });

  it("carries orders, cancellations, payments, shop sales and deliveries across, once each", async () => {
    const { s, by } = await setup([{ code: "A", till: 3, web: 3 }]);
    await reserve("A");
    await sync();
    expect(await both(by.A)).toEqual([2, 2]);
    await pay("A"); // already counted when it was set aside
    await sync();
    expect(await both(by.A)).toEqual([2, 2]);
    await reserve("A");
    await sync();
    await release("A");
    await sync();
    expect(await both(by.A)).toEqual([2, 2]);
    await shopTakes(s, by.A, 2);
    await sync();
    expect(await both(by.A)).toEqual([0, 0]);
    expect(await reserve("A")).toBe(""); // sold out online
    await deliver(s, by.A, 6);
    await sync();
    await sync();
    expect(await both(by.A)).toEqual([6, 6]);
    const { data } = await admin.from("stock_movements").select("kind, qty_delta").eq("product_id", by.A.id).eq("kind", "web_sync").order("id");
    expect(data!.map((m) => m.qty_delta)).toEqual([-1, -1, 1]);
  });

  it("is not confused by a lost reply or by an order arriving in the middle of a run", async () => {
    const { s, by } = await setup([{ code: "A", till: 10, web: 10 }]);
    await reserve("A", 2);
    loseReply = () => true;
    expect(await sync()).toContain("error");
    expect(await sync()).toContain("error");
    loseReply = () => false;
    await sync();
    expect(await both(by.A)).toEqual([8, 8]);

    duringCall = async () => {
      duringCall = null;
      await reserve("A", 3);
      await shopTakes(s, by.A, 1);
    };
    await sync();
    expect(await online("A")).toBe(5); // the new order still counts although the till had not heard of it
    await sync();
    expect(await both(by.A)).toEqual([4, 4]);
  });

  it("reports a last item sold on both sides and takes it from the next delivery", async () => {
    const { s, by } = await setup([{ code: "A", till: 1, web: 1 }]);
    await Promise.all([reserve("A"), shopTakes(s, by.A, 1)]);
    await sync();
    await sync();
    expect(await both(by.A)).toEqual([0, 0]);
    expect((await s.owner.api.websiteLinkStatus()).sold_twice).toMatchObject([{ code: "A", quantity: 1 }]);
    await deliver(s, by.A, 5);
    await sync();
    await sync();
    expect(await both(by.A)).toEqual([4, 4]);
    expect((await s.owner.api.websiteLinkStatus()).sold_twice).toEqual([]);
  });

  it("never holds up a checkout, and catches up after the key is turned off and replaced", async () => {
    const { s, by } = await setup([{ code: "A", till: 9, web: 9 }]);
    const slow = web(`begin; update inventory set reserved = reserved + 1 ${where("A")}; select pg_sleep(2); commit;`);
    await new Promise((r) => setTimeout(r, 500));
    await shopTakes(s, by.A, 1);
    const t = Date.now();
    await sync();
    expect(Date.now() - t).toBeLessThan(1400);
    await slow;
    await sync();
    expect(await both(by.A)).toEqual([7, 7]);

    await s.owner.api.removeWebsiteKey();
    await reserve("A");
    expect(await sync()).toContain("401");
    expect(await online("A")).toBe(6); // the website keeps selling
    const { key } = await s.owner.api.createWebsiteKey();
    await web(`select till_link.configure('${url}', '${key}');`);
    await sync();
    expect(await both(by.A)).toEqual([6, 6]);
  });

  it("stays exact through random activity on both sides with a third of replies lost", async () => {
    const { s, by } = await setup(["A", "B", "C"].map((code) => ({ code, till: 200, web: 50 })));
    const left: Record<string, number> = { A: 200, B: 200, C: 200 };
    const pick = () => "ABC"[Math.floor(Math.random() * 3)];
    loseReply = () => Math.random() < 0.33;
    let busy = true;
    const syncing = (async () => {
      while (busy) await sync();
    })();
    const worker = async (n: number) => {
      for (let k = 0; k < n; k++) {
        const c = pick(), q = 1 + Math.floor(Math.random() * 3), kind = Math.floor(Math.random() * 4);
        // Wait first, then add up: "left[c] -= await ..." would lose other workers' sums.
        const add = (n: number) => (left[c] += n);
        if (kind === 0) {
          await shopTakes(s, by[c], q);
          add(-q);
        } else if (kind === 1) {
          await deliver(s, by[c], q);
          add(q);
        } else if ((await reserve(c, q)) === "ok") {
          add(-q);
          if (kind === 2) await pay(c, q);
          else {
            await release(c, q);
            add(q);
          }
        }
      }
    };
    await Promise.all([worker(25), worker(25), worker(25), worker(25)]);
    busy = false;
    await syncing;
    loseReply = () => false;
    await sync();
    await sync();
    for (const c of "ABC") expect([c, ...(await both(by[c]))]).toEqual([c, left[c], left[c]]);
  }, 60000);

  it("runs by itself on the timer, stops, and uninstalls cleanly", async () => {
    const { by } = await setup([{ code: "A", till: 4, web: 11 }], false);
    await web("select till_link.start();");
    for (let i = 0; i < 35 && (await online("A")) !== 4; i++) await new Promise((r) => setTimeout(r, 1000));
    expect(await both(by.A)).toEqual([4, 4]);
    await web(readFileSync("website-db/uninstall.sql", "utf8"));
    await reserve("A");
    expect(await web("select count(*) from cron.job; select count(*) from pg_trigger where tgname like 'till_link%'; select count(*) from vault.secrets where name = 'till_link_key';")).toBe("0\n0\n0");
    expect(await online("A")).toBe(3);
  }, 60000);
});
