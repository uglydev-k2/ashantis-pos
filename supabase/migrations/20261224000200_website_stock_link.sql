-- Website stock link. The till holds the only stock count. The website reads it and takes stock from it
-- through /api/website/*, using a key the owner creates. Only the key's hash is stored.

create table public.website_links (
  shop_id      uuid primary key references public.shops(id) on delete cascade,
  key_hash     text not null unique,
  created_by   uuid not null references auth.users(id),
  created_at   timestamptz not null default now(),
  last_used_at timestamptz
);

create table public.web_orders (
  shop_id      uuid not null references public.shops(id) on delete cascade,
  order_ref    text not null check (length(order_ref) between 1 and 64),
  items        jsonb not null,           -- [{product_id, code, name, quantity}], one row per product
  status       text not null default 'placed' check (status in ('placed','cancelled')),
  created_at   timestamptz not null default now(),
  cancelled_at timestamptz,
  primary key (shop_id, order_ref)
);

alter table public.website_links enable row level security;
alter table public.web_orders enable row level security;
revoke all on public.website_links, public.web_orders from anon, authenticated;
grant select, insert, update, delete on public.website_links, public.web_orders to service_role;

alter table public.stock_movements drop constraint stock_movements_kind_check;
alter table public.stock_movements add constraint stock_movements_kind_check
  check (kind in ('opening','delivery','sale','reversal','damage','count_correction','adjustment','web_order','web_cancel'));

-- Owner: status, new key (replaces the old one at once), switch off -----------------------------
create or replace function public.website_link_status() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.pos_ctx := public._owner_ctx();
begin
  return coalesce((select jsonb_build_object('linked', true, 'created_at', w.created_at, 'last_used_at', w.last_used_at)
                     from public.website_links w where w.shop_id = c.shop_id), jsonb_build_object('linked', false));
end $$;

create or replace function public.create_website_key() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c public.pos_ctx := public._owner_ctx();
  v_key text := 'akweb_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  insert into public.website_links(shop_id, key_hash, created_by)
    values (c.shop_id, encode(sha256(convert_to(v_key, 'UTF8')), 'hex'), c.user_id)
    on conflict (shop_id) do update
      set key_hash = excluded.key_hash, created_by = excluded.created_by, created_at = now(), last_used_at = null;
  return jsonb_build_object('key', v_key);
end $$;

create or replace function public.remove_website_key() returns void
language plpgsql security definer set search_path = public as $$
declare c public.pos_ctx := public._owner_ctx();
begin
  delete from public.website_links where shop_id = c.shop_id;
end $$;

-- Website (server only) --------------------------------------------------------------------------
create or replace function public._website_link(p_key text) returns public.website_links
language plpgsql security definer set search_path = public as $$
declare w public.website_links;
begin
  select * into w from public.website_links
    where key_hash = encode(sha256(convert_to(coalesce(p_key, ''), 'UTF8')), 'hex');
  if not found then perform public._fail('BAD_KEY'); end if;
  -- At most one write a minute, so busy page loads do not queue behind each other.
  update public.website_links set last_used_at = now()
    where shop_id = w.shop_id and (last_used_at is null or last_used_at < now() - interval '1 minute');
  return w;
end $$;

create or replace function public.website_stock(p_key text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare w public.website_links := public._website_link(p_key);
begin
  return jsonb_build_object('as_of', now(), 'products', coalesce((
    select jsonb_agg(jsonb_build_object('code', p.variant, 'name', p.name, 'available', p.stock_on_hand,
                                        'sold_out', p.stock_on_hand = 0) order by p.variant)
      from public.products p where p.shop_id = w.shop_id and not p.archived and p.variant <> ''), '[]'::jsonb));
end $$;

-- All or nothing. Sending the same order again changes nothing and returns the same answer.
create or replace function public.website_order(p_key text, p_order_ref text, p_items jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  w public.website_links := public._website_link(p_key);
  v_ref text := trim(coalesce(p_order_ref, ''));
  v_items jsonb; v_bad jsonb; v_short jsonb; v_old public.web_orders; r record;
begin
  if length(v_ref) not between 1 and 64 then perform public._fail('BAD_ORDER_REF'); end if;
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 200 then
    perform public._fail('BAD_ITEMS');
  end if;
  if exists (select 1 from jsonb_array_elements(p_items) i
              where jsonb_typeof(i) <> 'object' or trim(coalesce(i->>'code','')) = ''
                 or coalesce(i->>'quantity','') !~ '^[1-9][0-9]{0,4}$') then
    perform public._fail('BAD_ITEMS');
  end if;

  perform pg_advisory_xact_lock(hashtextextended(w.shop_id::text || v_ref, 0));

  select * into v_old from public.web_orders where shop_id = w.shop_id and order_ref = v_ref;
  if found then
    if v_old.status = 'cancelled' then perform public._fail('ORDER_CANCELLED'); end if;
    if (select jsonb_object_agg(lower(i->>'code'), (i->>'quantity')::int) from jsonb_array_elements(v_old.items) i)
       is distinct from
       (select jsonb_object_agg(code, qty) from (select lower(trim(i->>'code')) as code, sum((i->>'quantity')::int)::int as qty
          from jsonb_array_elements(p_items) i group by 1) s) then
      perform public._fail('ORDER_CHANGED');
    end if;
    return jsonb_build_object('order_ref', v_ref, 'status', v_old.status, 'replayed', true);
  end if;

  -- Each code must match exactly one product on sale.
  with want as (select lower(trim(i->>'code')) as code, sum((i->>'quantity')::int)::int as qty
                  from jsonb_array_elements(p_items) i group by 1),
       hit as (select want.code, want.qty, count(p.id) as n, min(p.id::text)::uuid as product_id
                 from want left join public.products p
                   on p.shop_id = w.shop_id and not p.archived and lower(trim(p.variant)) = want.code
                group by want.code, want.qty)
  select jsonb_agg(jsonb_build_object('code', hit.code, 'problem', case when n = 0 then 'unknown' else 'used twice' end)) filter (where n <> 1),
         jsonb_agg(jsonb_build_object('product_id', hit.product_id, 'quantity', hit.qty)) filter (where n = 1)
    into v_bad, v_items from hit;
  if v_bad is not null then perform public._fail('UNKNOWN_CODE', jsonb_build_object('items', v_bad)); end if;

  -- Same lock order as a till sale, so the last item goes to exactly one of them.
  perform 1 from public.products where id in (select (i->>'product_id')::uuid from jsonb_array_elements(v_items) i) order by id for update;
  select jsonb_agg(jsonb_build_object('product_id', p.id, 'code', p.variant, 'name', p.name, 'quantity', (i->>'quantity')::int) order by p.id),
         jsonb_agg(jsonb_build_object('code', p.variant, 'name', p.name, 'available', p.stock_on_hand, 'requested', (i->>'quantity')::int))
           filter (where p.stock_on_hand < (i->>'quantity')::int)
    into v_items, v_short
    from jsonb_array_elements(v_items) i join public.products p on p.id = (i->>'product_id')::uuid;
  if v_short is not null then perform public._fail('INSUFFICIENT_STOCK', jsonb_build_object('items', v_short)); end if;

  insert into public.web_orders(shop_id, order_ref, items) values (w.shop_id, v_ref, v_items);
  for r in select (i->>'product_id')::uuid as id, (i->>'quantity')::int as qty from jsonb_array_elements(v_items) i loop
    perform public._move_stock(w.shop_id, r.id, 'web_order', -r.qty, w.created_by, 'Website', 'Order ' || v_ref);
  end loop;
  return jsonb_build_object('order_ref', v_ref, 'status', 'placed', 'replayed', false);
end $$;

create or replace function public.website_cancel(p_key text, p_order_ref text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  w public.website_links := public._website_link(p_key);
  v_ref text := trim(coalesce(p_order_ref, '')); v_old public.web_orders; r record;
begin
  perform pg_advisory_xact_lock(hashtextextended(w.shop_id::text || v_ref, 0));
  select * into v_old from public.web_orders where shop_id = w.shop_id and order_ref = v_ref;
  if not found then perform public._fail('ORDER_NOT_FOUND'); end if;
  if v_old.status = 'cancelled' then
    return jsonb_build_object('order_ref', v_ref, 'status', 'cancelled', 'replayed', true);
  end if;
  for r in select (i->>'product_id')::uuid as id, (i->>'quantity')::int as qty
             from jsonb_array_elements(v_old.items) i order by 1 loop
    perform public._move_stock(w.shop_id, r.id, 'web_cancel', r.qty, w.created_by, 'Website', 'Order ' || v_ref || ' cancelled');
  end loop;
  update public.web_orders set status = 'cancelled', cancelled_at = now() where shop_id = w.shop_id and order_ref = v_ref;
  return jsonb_build_object('order_ref', v_ref, 'status', 'cancelled', 'replayed', false);
end $$;

revoke execute on function public.website_link_status(), public.create_website_key(), public.remove_website_key(),
  public._website_link(text), public.website_stock(text), public.website_order(text, text, jsonb), public.website_cancel(text, text)
  from public, anon, authenticated;
grant execute on function public.website_link_status(), public.create_website_key(), public.remove_website_key() to authenticated;
grant execute on function public.website_stock(text), public.website_order(text, text, jsonb), public.website_cancel(text, text) to service_role;
