-- Cape Coast POS — core schema
-- Money is stored as integer pesewas (GH₵1.00 = 100). Stock is stored as integer base units.
-- All writes go through SECURITY DEFINER functions in 20261123000200_pos_functions.sql.
-- Clients (anon/authenticated) get SELECT only, filtered by row level security.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Shops & staff
-- ---------------------------------------------------------------------------
create table public.shops (
  id            uuid primary key default gen_random_uuid(),
  name          text not null check (length(trim(name)) between 1 and 120),
  location      text,
  phone         text,
  momo_wallet   text,            -- shop's own MoMo wallet number shown to cashiers
  timezone      text not null default 'Africa/Accra',
  is_demo       boolean not null default false,
  receipt_seq   integer not null default 0,
  created_at    timestamptz not null default now()
);

create table public.memberships (
  shop_id       uuid not null references public.shops(id) on delete cascade,
  user_id       uuid not null references auth.users(id) on delete cascade,
  role          text not null check (role in ('owner','cashier')),
  display_name  text not null check (length(trim(display_name)) between 1 and 60),
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  primary key (shop_id, user_id)
);
-- Pilot: a user belongs to one shop.
create unique index memberships_one_shop_per_user on public.memberships(user_id);

-- ---------------------------------------------------------------------------
-- Catalogue
-- ---------------------------------------------------------------------------
create table public.products (
  id                   uuid primary key default gen_random_uuid(),
  shop_id              uuid not null references public.shops(id) on delete cascade,
  name                 text not null check (length(trim(name)) between 1 and 80),
  variant              text not null default '' check (length(variant) <= 60), -- size / variant e.g. "500 ml"
  category             text not null default 'General' check (length(trim(category)) between 1 and 40),
  base_unit            text not null check (length(trim(base_unit)) between 1 and 20), -- e.g. "bottle"
  low_stock_threshold  integer not null default 0 check (low_stock_threshold >= 0),
  stock_on_hand        integer not null default 0 check (stock_on_hand >= 0),
  favourite            boolean not null default false,
  archived             boolean not null default false,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (id, shop_id)
);
create index products_shop on public.products(shop_id, archived);

-- Permitted selling units and their conversion into the base unit.
create table public.product_units (
  id          uuid primary key default gen_random_uuid(),
  shop_id     uuid not null references public.shops(id) on delete cascade,
  product_id  uuid not null,
  name        text not null check (length(trim(name)) between 1 and 30), -- "bottle", "pack of 6", "carton"
  base_qty    integer not null check (base_qty between 1 and 100000),     -- base units per selling unit
  is_base     boolean not null default false,
  sort_order  integer not null default 0,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  foreign key (product_id, shop_id) references public.products(id, shop_id) on delete cascade,
  unique (id, shop_id)
);
create index product_units_product on public.product_units(product_id);
create unique index product_units_one_base on public.product_units(product_id) where is_base;

-- Approved price for a selling unit at a price tier. Unit and tier are independent.
create table public.unit_prices (
  id              uuid primary key default gen_random_uuid(),
  shop_id         uuid not null references public.shops(id) on delete cascade,
  unit_id         uuid not null,
  tier            text not null check (tier in ('retail','wholesale')),
  price_pesewas   integer not null check (price_pesewas > 0),
  active          boolean not null default true,
  updated_at      timestamptz not null default now(),
  updated_by      uuid references auth.users(id),
  foreign key (unit_id, shop_id) references public.product_units(id, shop_id) on delete cascade,
  unique (unit_id, tier)
);

-- Audit of every catalogue price / conversion change.
create table public.catalogue_changes (
  id          bigint generated always as identity primary key,
  shop_id     uuid not null references public.shops(id) on delete cascade,
  actor_id    uuid references auth.users(id),
  entity      text not null,
  entity_id   uuid not null,
  change      jsonb not null,
  created_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Shifts & drawer
-- ---------------------------------------------------------------------------
create table public.shifts (
  id                 uuid primary key default gen_random_uuid(),
  shop_id            uuid not null references public.shops(id) on delete cascade,
  client_id          uuid not null,
  device_id          text not null,      -- the one checkout phone allowed to sell on this shift
  status             text not null default 'open' check (status in ('open','closed')),
  opened_by          uuid not null references auth.users(id),
  opened_at          timestamptz not null default now(),
  business_date      date not null,
  opening_float      integer not null check (opening_float >= 0),
  closed_by          uuid references auth.users(id),
  closed_at          timestamptz,
  -- Frozen totals written once at close.
  counted_cash       integer,
  expected_cash      integer,
  variance           integer,
  cash_sales         integer,
  momo_sales         integer,
  cash_refunds       integer,
  momo_refunds       integer,
  cash_in            integer,
  cash_out           integer,
  sale_count         integer,
  close_note         text,
  unique (shop_id, client_id),
  unique (id, shop_id)
);
create unique index shifts_one_open_per_shop on public.shifts(shop_id) where status = 'open';

create table public.cash_movements (
  id          uuid primary key default gen_random_uuid(),
  shop_id     uuid not null references public.shops(id) on delete cascade,
  shift_id    uuid not null,
  client_id   uuid not null,
  kind        text not null check (kind in ('in','out')),
  amount      integer not null check (amount > 0),
  reason      text not null check (length(trim(reason)) between 3 and 200),
  actor_id    uuid not null references auth.users(id),
  actor_name  text not null,
  created_at  timestamptz not null default now(),
  foreign key (shift_id, shop_id) references public.shifts(id, shop_id) on delete cascade,
  unique (shop_id, client_id)
);

-- ---------------------------------------------------------------------------
-- Sales, payments, receipt lines
-- ---------------------------------------------------------------------------
create table public.sales (
  id               uuid primary key default gen_random_uuid(),
  shop_id          uuid not null references public.shops(id) on delete cascade,
  shift_id         uuid not null,
  client_sale_id   uuid not null,          -- stable checkout-attempt id (idempotency key)
  receipt_no       integer not null,
  receipt_code     text not null,          -- short code printed on the phone receipt, known offline
  shop_name        text not null,
  cashier_id       uuid not null references auth.users(id),
  cashier_name     text not null,
  submitted_by     uuid not null references auth.users(id),
  device_id        text not null,
  sold_at          timestamptz not null,   -- when the cashier completed it (phone clock)
  recorded_at      timestamptz not null default now(), -- when the server committed it
  business_date    date not null,
  payment_method   text not null check (payment_method in ('cash','momo')),
  total            integer not null check (total > 0),
  status           text not null default 'completed' check (status in ('completed','reversed')),
  origin           text not null default 'online' check (origin in ('online','offline')),
  owner_approved   boolean not null default false,
  foreign key (shift_id, shop_id) references public.shifts(id, shop_id),
  unique (shop_id, client_sale_id),
  unique (shop_id, receipt_no),
  unique (id, shop_id)
);
create index sales_shop_date on public.sales(shop_id, business_date desc, receipt_no desc);
create index sales_shift on public.sales(shift_id);
create index sales_code on public.sales(shop_id, receipt_code);

create table public.payments (
  id               uuid primary key default gen_random_uuid(),
  shop_id          uuid not null references public.shops(id) on delete cascade,
  sale_id          uuid not null unique,  -- one payment per sale in the MVP
  method           text not null check (method in ('cash','momo')),
  amount           integer not null check (amount > 0),
  tendered         integer check (tendered is null or tendered >= amount),
  change_given     integer check (change_given is null or change_given >= 0),
  momo_reference   text check (momo_reference is null or length(momo_reference) <= 60),
  momo_confirmed_by uuid references auth.users(id),
  created_at       timestamptz not null default now(),
  foreign key (sale_id, shop_id) references public.sales(id, shop_id) on delete cascade,
  check ((method = 'cash' and tendered is not null and change_given = tendered - amount and momo_reference is null)
      or (method = 'momo' and tendered is null and change_given is null and momo_confirmed_by is not null))
);

create table public.sale_lines (
  id             uuid primary key default gen_random_uuid(),
  shop_id        uuid not null references public.shops(id) on delete cascade,
  sale_id        uuid not null,
  line_no        integer not null,
  product_id     uuid not null,
  unit_id        uuid,
  -- Snapshots: receipts and reversals never read the live catalogue.
  product_name   text not null,
  variant        text not null,
  base_unit      text not null,
  unit_name      text not null,
  unit_base_qty  integer not null check (unit_base_qty > 0),
  quantity       integer not null check (quantity > 0),
  price_tier     text not null check (price_tier in ('retail','wholesale','custom')),
  unit_price     integer not null check (unit_price > 0),
  line_total     integer not null,
  base_qty_total integer not null,
  foreign key (sale_id, shop_id) references public.sales(id, shop_id) on delete cascade,
  foreign key (product_id, shop_id) references public.products(id, shop_id),
  check (line_total = unit_price * quantity),
  check (base_qty_total = unit_base_qty * quantity),
  unique (sale_id, line_no)
);

-- Full-sale reversal, at most once per sale.
create table public.reversals (
  id              uuid primary key default gen_random_uuid(),
  shop_id         uuid not null references public.shops(id) on delete cascade,
  sale_id         uuid not null unique,
  client_id       uuid not null,
  kind            text not null check (kind in ('duplicate','return')),
  reason          text not null check (length(trim(reason)) between 3 and 300),
  refund_amount   integer not null default 0 check (refund_amount >= 0),
  refund_method   text check (refund_method in ('cash','momo')),
  goods_returned  boolean not null,
  shift_id        uuid,               -- shift in which the reversal was recorded (null if none open)
  same_shift      boolean not null,   -- original sale belongs to the same shift
  actor_id        uuid not null references auth.users(id),
  actor_name      text not null,
  created_at      timestamptz not null default now(),
  foreign key (sale_id, shop_id) references public.sales(id, shop_id),
  unique (shop_id, client_id),
  check ((kind = 'duplicate' and refund_amount = 0 and refund_method is null and goods_returned)
      or (kind = 'return' and (refund_amount = 0) = (refund_method is null)))
);

-- ---------------------------------------------------------------------------
-- Stock ledger (every change to stock_on_hand has exactly one row here)
-- ---------------------------------------------------------------------------
create table public.stock_movements (
  id             bigint generated always as identity primary key,
  shop_id        uuid not null references public.shops(id) on delete cascade,
  product_id     uuid not null,
  kind           text not null check (kind in ('opening','delivery','sale','reversal','damage','count_correction','adjustment')),
  qty_delta      integer not null check (qty_delta <> 0),
  balance_after  integer not null check (balance_after >= 0),
  unit_name      text,
  unit_base_qty  integer,
  unit_qty       integer,
  reason         text,
  sale_id        uuid,
  reversal_id    uuid,
  client_op_id   uuid,
  actor_id       uuid not null references auth.users(id),
  actor_name     text not null,
  created_at     timestamptz not null default now(),
  foreign key (product_id, shop_id) references public.products(id, shop_id),
  check (kind not in ('damage','count_correction','adjustment') or length(trim(coalesce(reason,''))) >= 3)
);
create index stock_movements_product on public.stock_movements(product_id, id desc);
create index stock_movements_sale on public.stock_movements(sale_id) where sale_id is not null;

-- Idempotency record for non-sale operations (receiving, adjustments, cash movements…)
create table public.client_ops (
  shop_id     uuid not null references public.shops(id) on delete cascade,
  client_id   uuid not null,
  kind        text not null,
  result      jsonb not null,
  created_at  timestamptz not null default now(),
  primary key (shop_id, client_id)
);

-- ---------------------------------------------------------------------------
-- Immutability guards
-- ---------------------------------------------------------------------------
create or replace function public.guard_immutable() returns trigger
language plpgsql as $$
begin
  if current_setting('app.allow_purge', true) = 'on' then
    return coalesce(new, old);
  end if;
  raise exception 'IMMUTABLE: % rows cannot be changed', tg_table_name using errcode = 'P0001';
end $$;

create trigger sale_lines_immutable before update or delete on public.sale_lines
  for each row execute function public.guard_immutable();
create trigger payments_immutable before update or delete on public.payments
  for each row execute function public.guard_immutable();
create trigger stock_movements_immutable before update or delete on public.stock_movements
  for each row execute function public.guard_immutable();
create trigger reversals_immutable before update or delete on public.reversals
  for each row execute function public.guard_immutable();
create trigger cash_movements_immutable before update or delete on public.cash_movements
  for each row execute function public.guard_immutable();

-- Sales may only change status completed -> reversed.
create or replace function public.guard_sales() returns trigger
language plpgsql as $$
begin
  if current_setting('app.allow_purge', true) = 'on' then return coalesce(new, old); end if;
  if tg_op = 'DELETE' then raise exception 'IMMUTABLE: sales cannot be deleted' using errcode = 'P0001'; end if;
  if old.status = 'completed' and new.status = 'reversed'
     and (to_jsonb(new) - 'status') = (to_jsonb(old) - 'status') then
    return new;
  end if;
  raise exception 'IMMUTABLE: sales cannot be edited' using errcode = 'P0001';
end $$;
create trigger sales_guard before update or delete on public.sales
  for each row execute function public.guard_sales();

-- Closed shifts are frozen.
create or replace function public.guard_shifts() returns trigger
language plpgsql as $$
begin
  if current_setting('app.allow_purge', true) = 'on' then return coalesce(new, old); end if;
  if tg_op = 'DELETE' then raise exception 'IMMUTABLE: shifts cannot be deleted' using errcode = 'P0001'; end if;
  if old.status = 'closed' then
    raise exception 'SHIFT_CLOSED: closed shift totals cannot be changed' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger shifts_guard before update or delete on public.shifts
  for each row execute function public.guard_shifts();

-- ---------------------------------------------------------------------------
-- Row level security: read-only, shop-scoped. No direct writes from clients.
-- ---------------------------------------------------------------------------
create or replace function public.my_shop_id() returns uuid
language sql stable security definer set search_path = public as $$
  select shop_id from public.memberships where user_id = auth.uid() and active limit 1
$$;

create or replace function public.my_role() returns text
language sql stable security definer set search_path = public as $$
  select role from public.memberships where user_id = auth.uid() and active limit 1
$$;

do $$
declare t text;
begin
  foreach t in array array['shops','memberships','products','product_units','unit_prices','catalogue_changes',
                           'shifts','cash_movements','sales','payments','sale_lines','reversals',
                           'stock_movements','client_ops'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
  end loop;
end $$;

grant select on public.shops, public.memberships, public.products, public.product_units, public.unit_prices,
  public.shifts, public.cash_movements, public.sales, public.payments, public.sale_lines, public.reversals,
  public.stock_movements, public.catalogue_changes to authenticated;

create policy shops_read on public.shops for select to authenticated using (id = public.my_shop_id());
create policy memberships_read on public.memberships for select to authenticated using (shop_id = public.my_shop_id());
create policy products_read on public.products for select to authenticated using (shop_id = public.my_shop_id());
create policy units_read on public.product_units for select to authenticated using (shop_id = public.my_shop_id());
create policy prices_read on public.unit_prices for select to authenticated using (shop_id = public.my_shop_id());
create policy shifts_read on public.shifts for select to authenticated using (shop_id = public.my_shop_id());
create policy cash_read on public.cash_movements for select to authenticated using (shop_id = public.my_shop_id());
create policy sales_read on public.sales for select to authenticated using (shop_id = public.my_shop_id());
create policy payments_read on public.payments for select to authenticated using (shop_id = public.my_shop_id());
create policy lines_read on public.sale_lines for select to authenticated using (shop_id = public.my_shop_id());
create policy reversals_read on public.reversals for select to authenticated using (shop_id = public.my_shop_id());
-- Stock ledger and catalogue audit are owner reports.
create policy movements_read on public.stock_movements for select to authenticated
  using (shop_id = public.my_shop_id() and public.my_role() = 'owner');
create policy catalogue_changes_read on public.catalogue_changes for select to authenticated
  using (shop_id = public.my_shop_id() and public.my_role() = 'owner');
