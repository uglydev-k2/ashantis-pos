create table public.products (
  id uuid primary key default gen_random_uuid(), slug text not null unique default gen_random_uuid()::text, sku text not null unique,
  name text not null, price numeric not null default 1, is_active boolean not null default false,
  has_variants boolean not null default false, archived_at timestamptz
);
create table public.product_variants (
  id uuid primary key default gen_random_uuid(), product_id uuid not null references public.products(id) on delete cascade,
  sku text not null unique, name text not null, is_active boolean not null default true
);
create table public.inventory (
  id uuid primary key default gen_random_uuid(), product_id uuid not null references public.products(id) on delete cascade,
  variant_id uuid unique references public.product_variants(id) on delete cascade,
  on_hand integer not null default 0 check (on_hand >= 0), reserved integer not null default 0 check (reserved >= 0),
  low_stock_threshold integer not null default 3, updated_at timestamptz not null default now(), check (reserved <= on_hand)
);
create unique index inventory_product_no_variant_idx on public.inventory(product_id) where variant_id is null;
create table public.inventory_movements (
  id bigserial primary key, inventory_id uuid not null references public.inventory(id) on delete cascade,
  delta_on_hand integer not null default 0, delta_reserved integer not null default 0, reason text not null,
  source text not null check (source in ('sale','adjustment','reservation','reservation_release','restock','pos_sync','pos_sale','wholesale_sale','return','damaged','reversal','stock_count')),
  actor_user_id uuid, order_id uuid, notes text, created_at timestamptz not null default now(), on_hand_before integer, on_hand_after integer
);
