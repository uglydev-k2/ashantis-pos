-- Automatic stock link with the website's own database (website-db/install.sql).
-- The website sends, per item, a running total of its own stock changes since the link began. The till applies
-- whatever part of that total it has not applied yet and answers with its stock. Totals, not single changes, are
-- sent, so a lost, repeated or late message can never count twice.

create table public.website_items (
  shop_id      uuid not null references public.shops(id) on delete cascade,
  ref          uuid not null,            -- the website's id for this stock line
  epoch        uuid not null,            -- changes when the website starts the link afresh
  product_id   uuid not null references public.products(id) on delete cascade,
  seen_total   integer not null default 0,
  seen_version bigint not null default 0,
  applied      integer not null default 0, -- part of seen_total already in stock_on_hand
  primary key (shop_id, ref),
  unique (shop_id, product_id)
);
alter table public.website_items enable row level security;
revoke all on public.website_items from anon, authenticated;
grant select, insert, update, delete on public.website_items to service_role;

alter table public.website_links add column unmatched jsonb not null default '[]'::jsonb;

alter table public.stock_movements drop constraint stock_movements_kind_check;
alter table public.stock_movements add constraint stock_movements_kind_check
  check (kind in ('opening','delivery','sale','reversal','damage','count_correction','adjustment','web_order','web_cancel','web_sync'));

-- p_items: [{ref, epoch, code, total, version}]. p_dry: only look up, change nothing.
create or replace function public.website_sync(p_key text, p_items jsonb, p_dry boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  w public.website_links := public._website_link(p_key);
  v_unmatched jsonb := '[]'::jsonb; v_out jsonb := '[]'::jsonb;
  r record; v_n integer; v_product uuid; v_stock integer; v_delta integer;
begin
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 2000 then
    perform public._fail('BAD_ITEMS');
  end if;
  perform pg_advisory_xact_lock(hashtextextended(w.shop_id::text || 'website_sync', 0));

  -- 1. Pair new stock lines with products by model code.
  for r in
    select i.* from jsonb_to_recordset(p_items) as i(ref uuid, epoch uuid, code text, total integer, version bigint)
     where p_dry or not exists (select 1 from public.website_items x where x.shop_id = w.shop_id and x.ref = i.ref and x.epoch = i.epoch)
     order by i.ref
  loop
    select count(*), min(p.id::text)::uuid, min(p.stock_on_hand) into v_n, v_product, v_stock from public.products p
      where p.shop_id = w.shop_id and not p.archived and p.variant <> '' and lower(trim(p.variant)) = lower(trim(r.code));
    if v_n <> 1 then
      v_unmatched := v_unmatched || jsonb_build_object('code', r.code, 'problem', case when v_n = 0 then 'not in the till' else 'used twice in the till' end);
    elsif p_dry then
      v_out := v_out || jsonb_build_object('ref', r.ref, 'stock', v_stock);
    else
      delete from public.website_items x where x.shop_id = w.shop_id
        and (x.ref = r.ref or (x.product_id = v_product
             and not exists (select 1 from jsonb_array_elements(p_items) j where (j->>'ref')::uuid = x.ref and (j->>'epoch')::uuid = x.epoch)));
      if exists (select 1 from public.website_items x where x.shop_id = w.shop_id and x.product_id = v_product) then
        v_unmatched := v_unmatched || jsonb_build_object('code', r.code, 'problem', 'used twice on the website');
      else
        insert into public.website_items(shop_id, ref, epoch, product_id) values (w.shop_id, r.ref, r.epoch, v_product);
      end if;
    end if;
  end loop;
  if p_dry then return jsonb_build_object('items', v_out, 'unmatched', v_unmatched); end if;
  update public.website_links set unmatched = v_unmatched where shop_id = w.shop_id and unmatched is distinct from v_unmatched;

  update public.website_items x set seen_total = i.total, seen_version = i.version
    from jsonb_to_recordset(p_items) as i(ref uuid, epoch uuid, total integer, version bigint)
   where x.shop_id = w.shop_id and x.ref = i.ref and x.epoch = i.epoch and i.version > x.seen_version;

  -- 2. Apply what is outstanding. Stock cannot go below zero: the rest stays outstanding (sold twice) and is
  --    taken from the next delivery. Same lock order as a till sale.
  for r in select x.ref, x.product_id, x.seen_total - x.applied as due from public.website_items x
            where x.shop_id = w.shop_id and x.seen_total <> x.applied order by x.product_id loop
    select stock_on_hand into v_stock from public.products where id = r.product_id for update;
    v_delta := greatest(r.due, -v_stock);
    if v_delta <> 0 then
      perform public._move_stock(w.shop_id, r.product_id, 'web_sync', v_delta, w.created_by, 'Website',
        case when v_delta < 0 then 'Ordered online' else 'Put back online' end);
      update public.website_items set applied = applied + v_delta where shop_id = w.shop_id and ref = r.ref;
    end if;
  end loop;

  -- 3. One statement, so each stock figure and its "applied" figure belong together.
  return jsonb_build_object('items', coalesce((
      select jsonb_agg(jsonb_build_object('ref', x.ref, 'epoch', x.epoch, 'stock', p.stock_on_hand, 'applied', x.applied))
        from public.website_items x join public.products p on p.id = x.product_id where x.shop_id = w.shop_id), '[]'::jsonb),
    'unmatched', v_unmatched);
end $$;

create or replace function public.website_link_status() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.pos_ctx := public._owner_ctx();
begin
  return coalesce((select jsonb_build_object('linked', true, 'created_at', w.created_at, 'last_used_at', w.last_used_at,
      'unmatched', w.unmatched,
      'sold_twice', coalesce((select jsonb_agg(jsonb_build_object('code', p.variant, 'name', p.name, 'quantity', x.applied - x.seen_total) order by p.variant)
        from public.website_items x join public.products p on p.id = x.product_id
        where x.shop_id = c.shop_id and x.seen_total < x.applied), '[]'::jsonb))
    from public.website_links w where w.shop_id = c.shop_id), jsonb_build_object('linked', false));
end $$;

revoke execute on function public.website_sync(text, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.website_sync(text, jsonb, boolean) to service_role;
