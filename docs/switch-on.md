# Switching on the automatic stock link

The website's database checks in with the till every 10 seconds. The website's code does not change. The other way, where the website's developer calls the till at checkout, is in [website-link.md](website-link.md). **Use one or the other, never both**, or online orders count twice.

## What it changes in the website's database

- A new schema, `till_link`, holding the link's own tables and functions.
- One trigger on `public.inventory` that notes how much the website itself changed a stock line.
- The `http` and `pg_cron` extensions, and two timed jobs (the link, and a nightly tidy of its log).
- The till's key, kept in Supabase Vault.
- While it is on: `inventory.on_hand` is set to match the till, with a `pos_sync` line in `inventory_movements` each time.

It does not read or touch customers, orders or payments.

## Before

1. The website's developer has read this page and `website-db/install.sql`, and agrees.
2. The newest till is live: `npx supabase db push --linked`, then push to `main`.
3. The shop exists in the live till, its products are loaded and **the shelves are counted**. The till's figures replace the website's. Leave out items already set aside for online orders.
4. Model `2050` is two products in the till, `2050-blue` and `2050-green`, as on the website. A shop loaded before this split must add them by hand.
5. The website database has a recent backup.

## Switch on

In the **website's** Supabase project, SQL Editor:

1. Run all of `website-db/install.sql`. Nothing is shared yet.
2. In the till: **More > Website stock > Create link key**. Then run, with the real key:
   ```sql
   select till_link.configure('https://ashantis-pos.vercel.app', 'akweb_...');
   ```
   The key would stay readable in the editor's history, so do not save that query.
3. See what would change. Nothing is altered by this:
   ```sql
   select * from till_link.preview();
   ```
   Stop if anything says `WILL SHOW SOLD OUT` or `NOT LINKED` and you did not expect it.
4. Start it:
   ```sql
   select till_link.start();
   ```
5. After half a minute, `select * from till_link.settings;` should show a recent `last_ok_at` and no `last_error`. Sell one item in the till and check the website, then order one online and check the till.

## Switch off

```sql
select till_link.stop();
```

The website keeps its last figures and counts for itself again. `website-db/uninstall.sql` removes the link completely.

## Good to know

- Changes take about 10 seconds to cross, and an open till screen refreshes every 30. If the last item sells on both sides in that gap, both sales go through and **More > Website stock** says so. The next delivery is reduced to match.
- If the till cannot be reached, the website keeps selling from its last figures and catches up later.
- Stock changed in the website's admin still reaches the till, but change it in the till where possible.
- The till's web address is called about 260,000 times a month. Check this against the Vercel and Supabase plan limits.
