# Ashanti's Kitchenware till

Sales and stock for [Ashanti's Kitchenware](https://ashantiskitchenware.com), Dansoman-Sakaman, Accra. It is built on the same framework as Tilla (`cape-coast-pos`), as a separate project with its own database.

It does what Tilla does: cash, Mobile Money and book sales, shifts and drawer counts, returns, staff logins, and selling while the network is down.

**Changed for this shop**

- **Model codes.** Several products share a name (three are called "Rice cooker, mixed colour"), so the code from the website is on every card, search and sale. It is stored in the framework's `variant` field. Typing a full code in Sell and pressing Enter adds that product.
- **Photos.** Each product links to its photo on the website, shown small and kept on the device for offline use.
- **Her catalogue.** An empty shop can load the website's products in one go: 77 models, listed as 78 products because model 2050 is counted by colour (`src/data/catalogue.json`, copied on 24 Dec 2026).
- **Count stock.** One sheet for the whole shop. Sales made after a shelf was counted are kept.
- **Receive delivery.** One sheet for a whole container.
- **One stock count with the website.** The website reads stock from the till and takes stock from it when someone orders. See [docs/website-link.md](docs/website-link.md).
- **No receipts.** The till never prints or offers one. **Sales** keeps a record of each sale for look-ups and returns.
- **Stock totals.** Value at selling price (owner only), items on hand, running low, out of stock.

## Before real use

- **Set a price for the 10-piece cookware set UC-TS0810.** The website lists it at GH₵1.00, so it was loaded without a price and cannot be sold until it has one.
- **Count the shelves.** Opening stock is the website's figure, which nobody has checked against the shop.
- **Connect the website.** It keeps its own stock figures until the link is switched on. [docs/switch-on.md](docs/switch-on.md) links the two databases without changing the website's code. [docs/website-link.md](docs/website-link.md) is the other way, for the website's developer.
- **Enter the shop's MoMo wallet** under More. MoMo is confirmed by hand by the cashier.

## 1. Run it locally

Needs Node 20+ and Docker Desktop. Its ports (583xx and 5480) do not clash with Tilla's.

```bash
npm install
```
```bash
npx supabase start
```
```bash
npm run env:local
```
```bash
npm run seed
```
```bash
npm run build && npm run start -- -H 127.0.0.1 -p 5480
```

Open <http://127.0.0.1:5480>. The service worker, and so offline reopening, only runs in this production build.

| Demo role | Email | Password |
| --- | --- | --- |
| Owner | `owner@demo.akpos.test` | `demo-owner-2026` |
| Cashier | `cashier@demo.akpos.test` | `demo-cashier-2026` |

The demo shop has her real products, with made-up staff, customers and sales. `npm run seed` replaces only demo shops.

## 2. Setting up the real shop

1. **Create an owner account**, then **Set up your shop**.
2. **Stock** > **Load 78 products**.
3. **Stock** > **Count stock**.
4. **More**: shop phone, MoMo wallet and staff logins.
5. **Shift** > enter the cash in the drawer > **Open shift**.

## Online copy

Live at <https://ashantis-pos.vercel.app>. Vercel deploys every push to `main`. The database is the Supabase project `ashantis-pos`, and a daily GitHub Action visits the site so the free plan does not pause it.

- **The owner's login** is added in Supabase: Authentication > Users > Add user > Create new user, with "Auto Confirm User" ticked. Sign-up inside the app needs a confirmation email, which Supabase's built-in mailer does not send to outside addresses.
- **Staff logins** are added by the owner in the app, under More.
- **New files in `supabase/migrations`** are not applied by a push to GitHub. Run `npx supabase db push --linked` as well.
- Never run the demo seed against this database: its passwords are written above.

## 3. Checks

```bash
npm run typecheck
```
```bash
npm run lint
```
```bash
npm run test:unit
```
```bash
npx vitest run tests/integration
```

The stock link has its own tests, which also need a stand-in for the website's database:

```bash
npm run webcopy:start
```
```bash
npx vitest run tests/link
```

The integration tests need the local database running. They create their own shops and remove them.

## 4. Known limits

- One checkout device per shift. The owner can move a shift to another device.
- Stock changes, returns, and opening or closing a shift need a connection. Only selling works offline.
- A return covers the whole sale, not one item from it.
- No cost prices, so there is no profit report.
- Website orders change the stock but are not counted as till sales, so their money is not in the shift or sales totals.
- A till that is offline cannot tell the website what it sells until it reconnects, so the last item could sell twice in that time.
- No automatic MoMo check.
- Not yet tried on a real phone.

## 5. How it holds together

### Database (`supabase/migrations`)

- **All writes go through Postgres functions** such as `complete_sale`, `receive_stock`, `adjust_stock`, `reverse_sale`, `open_shift`, `record_cash_movement`, `close_shift` and `save_product`. Each runs in one transaction. The `anon` and `authenticated` roles have **no INSERT/UPDATE/DELETE on any table**, so a direct REST write gets `403`.
- **Row level security** scopes every read to the caller's shop. The stock ledger and catalogue audit are owner-only. Roles are checked inside each function (`OWNER_ONLY`).
- **`complete_sale`:**
  - locks the shop row, then returns the existing receipt if this `client_sale_id` was already committed (`replayed: true`);
  - checks the shift is open and held by this phone;
  - validates approved prices and conversions;
  - sums **base-unit demand per product across all lines**;
  - locks those product rows and rejects the whole basket if any product is short;
  - then writes sale, payment, receipt lines (with snapshots) and one stock movement per line.

  `unique (shop_id, client_sale_id)` enforces idempotency in the database as well.
- **Snapshots:** each receipt line stores product name, variant, base unit, unit name, conversion, quantity, price tier and actual price. Reversals use these snapshots, never the live catalogue.
- **Reversals:** at most once per sale (`unique (sale_id)`).
  - A *duplicate* restores stock and pays nothing out. If it happens in the same shift, the sale drops out of that shift's takings.
  - A *return* records the refund amount, the method (cash out of the drawer, or MoMo), and whether the goods came back to stock.
- **Credit book:** `customers` and `customer_payments` (repayments cannot be edited or deleted). A balance is never stored: it is completed book sales minus repayments. Only the owner can sell on book (`complete_sale` with method `credit`) or add and edit customers (`save_customer`); any member can `record_customer_payment`, which needs the open shift and refuses more than is owed. The credit limit is a warning the owner can override (`over_limit_ok`). Reversing a book sale clears the debt and refunds nothing. Book sales work offline for customers already on the phone; adding customers and recording payments need internet.
- **Shifts:** at most one open shift per shop (partial unique index), bound to one phone (`device_id`). Expected cash = float + cash sales + cash book payments − cash refunds + cash in − withdrawals. On close the totals are written once, and a trigger refuses any later update. Sale lines, payments, stock movements, reversals and cash movements are immutable.

### Phone (`src/lib/offline`, `src/lib/checkout.ts`)

- After sign-in, the catalogue (products, units, prices, stock and open shift) is cached in IndexedDB.
- **Checkout:** if the server is reachable it commits there. Business errors such as stock or price problems are shown, and nothing is saved. If there is **no answer** (offline or timeout), `saveOfflineSale` writes the **receipt, the local stock deduction and the queued upload in one IndexedDB transaction**. Success is shown only after that commits.
- **Sync:** the queue uploads in order, with the same `client_sale_id`. It retries every 20 seconds while sales are waiting, and on demand.
  - Network or sign-in failures keep the sale queued.
  - Business failures become **conflicts**. Conflicts stay visible on **Shift** with the receipt and a recovery path, for example record the missing delivery and then retry, or the owner accepts the printed price or pack size. Queued sales are never discarded or re-priced.
- **Closing:** the shift cannot be closed while anything is queued or in conflict.
- **Basket:** persisted in `localStorage`, including the MoMo-waiting state. Its checkout ID is reused on retries and rotated when the basket is edited after an attempt.

---
