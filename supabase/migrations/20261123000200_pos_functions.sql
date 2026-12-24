-- Cape Coast POS — transactional operations.
-- Every function here runs in a single transaction: either all rows are written or none are.
-- Errors are raised as SQLSTATE P0001 with message = machine code and DETAIL = JSON.

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create or replace function public._fail(p_code text, p_detail jsonb default '{}'::jsonb) returns void
language plpgsql as $$
begin
  raise exception using message = p_code, detail = p_detail::text, errcode = 'P0001';
end $$;

create type public.pos_ctx as (user_id uuid, shop_id uuid, role text, display_name text);

create or replace function public._ctx() returns public.pos_ctx
language plpgsql stable security definer set search_path = public as $$
declare c public.pos_ctx;
begin
  if auth.uid() is null then perform public._fail('NOT_SIGNED_IN'); end if;
  select m.user_id, m.shop_id, m.role, m.display_name into c
    from public.memberships m where m.user_id = auth.uid() and m.active;
  if c.shop_id is null then perform public._fail('NO_SHOP_ACCESS'); end if;
  return c;
end $$;

create or replace function public._owner_ctx() returns public.pos_ctx
language plpgsql stable security definer set search_path = public as $$
declare c public.pos_ctx := public._ctx();
begin
  if c.role <> 'owner' then perform public._fail('OWNER_ONLY'); end if;
  return c;
end $$;

create or replace function public._business_date(p_at timestamptz, p_shop uuid) returns date
language sql stable as $$
  select (p_at at time zone coalesce((select timezone from public.shops where id = p_shop), 'Africa/Accra'))::date
$$;

-- Apply a stock change and append exactly one ledger row. Caller must hold the product row lock.
create or replace function public._move_stock(
  p_shop uuid, p_product uuid, p_kind text, p_delta integer, p_actor uuid, p_actor_name text,
  p_reason text default null, p_unit_name text default null, p_unit_base_qty integer default null,
  p_unit_qty integer default null, p_sale uuid default null, p_reversal uuid default null, p_op uuid default null
) returns integer
language plpgsql security definer set search_path = public as $$
declare v_balance integer; v_name text;
begin
  select stock_on_hand, name || case when variant <> '' then ' ' || variant else '' end
    into v_balance, v_name from public.products where id = p_product and shop_id = p_shop for update;
  if not found then perform public._fail('PRODUCT_NOT_FOUND', jsonb_build_object('product_id', p_product)); end if;
  if v_balance + p_delta < 0 then
    perform public._fail('INSUFFICIENT_STOCK', jsonb_build_object('items', jsonb_build_array(jsonb_build_object(
      'product_id', p_product, 'name', v_name, 'available', v_balance, 'requested', -p_delta))));
  end if;
  update public.products set stock_on_hand = stock_on_hand + p_delta, updated_at = now()
    where id = p_product returning stock_on_hand into v_balance;
  insert into public.stock_movements(shop_id, product_id, kind, qty_delta, balance_after, unit_name, unit_base_qty,
      unit_qty, reason, sale_id, reversal_id, client_op_id, actor_id, actor_name)
    values (p_shop, p_product, p_kind, p_delta, v_balance, p_unit_name, p_unit_base_qty, p_unit_qty, p_reason,
      p_sale, p_reversal, p_op, p_actor, p_actor_name);
  return v_balance;
end $$;

-- ---------------------------------------------------------------------------
-- Shop onboarding & session context
-- ---------------------------------------------------------------------------
create or replace function public.create_shop(p_name text, p_location text, p_display_name text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_shop uuid;
begin
  if auth.uid() is null then perform public._fail('NOT_SIGNED_IN'); end if;
  if exists (select 1 from public.memberships where user_id = auth.uid()) then
    perform public._fail('ALREADY_IN_SHOP');
  end if;
  insert into public.shops(name, location) values (trim(p_name), nullif(trim(coalesce(p_location,'')), ''))
    returning id into v_shop;
  insert into public.memberships(shop_id, user_id, role, display_name)
    values (v_shop, auth.uid(), 'owner', trim(p_display_name));
  return jsonb_build_object('shop_id', v_shop);
end $$;

-- Everything the phone needs to sell offline, in one read.
create or replace function public.get_catalogue() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.pos_ctx := public._ctx();
begin
  return jsonb_build_object(
    'server_time', now(),
    'me', jsonb_build_object('user_id', c.user_id, 'role', c.role, 'display_name', c.display_name),
    'shop', (select jsonb_build_object('id', s.id, 'name', s.name, 'location', s.location, 'phone', s.phone,
                    'momo_wallet', s.momo_wallet, 'timezone', s.timezone, 'is_demo', s.is_demo)
               from public.shops s where s.id = c.shop_id),
    'open_shift', (select to_jsonb(sh) from public.shifts sh where sh.shop_id = c.shop_id and sh.status = 'open'),
    'products', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id, 'name', p.name, 'variant', p.variant, 'category', p.category, 'base_unit', p.base_unit,
        'low_stock_threshold', p.low_stock_threshold, 'stock_on_hand', p.stock_on_hand,
        'favourite', p.favourite, 'archived', p.archived,
        'units', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', u.id, 'name', u.name, 'base_qty', u.base_qty, 'is_base', u.is_base, 'sort_order', u.sort_order,
            'active', u.active,
            'prices', coalesce((select jsonb_object_agg(up.tier, up.price_pesewas) from public.unit_prices up
                                 where up.unit_id = u.id and up.active), '{}'::jsonb))
            order by u.sort_order, u.base_qty)
          from public.product_units u where u.product_id = p.id), '[]'::jsonb))
        order by p.category, p.name, p.variant)
      from public.products p where p.shop_id = c.shop_id), '[]'::jsonb)
  );
end $$;

-- ---------------------------------------------------------------------------
-- Catalogue management (owner)
-- ---------------------------------------------------------------------------
-- p jsonb: {id?, name, variant, category, base_unit, low_stock_threshold, favourite,
--           units: [{id?, name, base_qty, is_base, active, prices: {retail?: int|null, wholesale?: int|null}}]}
create or replace function public.save_product(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c public.pos_ctx := public._owner_ctx();
  v_id uuid := nullif(p->>'id','')::uuid;
  v_unit jsonb; v_unit_id uuid; v_old record; v_tier text; v_price integer; v_old_price integer;
  v_keep uuid[] := '{}'; v_base_count integer := 0; v_i integer := 0;
begin
  if jsonb_typeof(p->'units') <> 'array' or jsonb_array_length(p->'units') = 0 then
    perform public._fail('UNITS_REQUIRED');
  end if;
  if v_id is null then
    insert into public.products(shop_id, name, variant, category, base_unit, low_stock_threshold, favourite)
      values (c.shop_id, trim(p->>'name'), trim(coalesce(p->>'variant','')), trim(coalesce(nullif(p->>'category',''),'General')),
              trim(p->>'base_unit'), coalesce((p->>'low_stock_threshold')::int, 0), coalesce((p->>'favourite')::boolean, false))
      returning id into v_id;
  else
    update public.products set name = trim(p->>'name'), variant = trim(coalesce(p->>'variant','')),
        category = trim(coalesce(nullif(p->>'category',''),'General')), base_unit = trim(p->>'base_unit'),
        low_stock_threshold = coalesce((p->>'low_stock_threshold')::int, 0),
        favourite = coalesce((p->>'favourite')::boolean, false), updated_at = now()
      where id = v_id and shop_id = c.shop_id;
    if not found then perform public._fail('PRODUCT_NOT_FOUND'); end if;
  end if;

  for v_unit in select * from jsonb_array_elements(p->'units') loop
    v_i := v_i + 1;
    v_unit_id := nullif(v_unit->>'id','')::uuid;
    if coalesce((v_unit->>'is_base')::boolean, false) then
      v_base_count := v_base_count + 1;
      if (v_unit->>'base_qty')::int <> 1 then perform public._fail('BASE_UNIT_MUST_BE_ONE'); end if;
    end if;
    if v_unit_id is null then
      insert into public.product_units(shop_id, product_id, name, base_qty, is_base, sort_order, active)
        values (c.shop_id, v_id, trim(v_unit->>'name'), (v_unit->>'base_qty')::int,
                coalesce((v_unit->>'is_base')::boolean, false), v_i, coalesce((v_unit->>'active')::boolean, true))
        returning id into v_unit_id;
    else
      select * into v_old from public.product_units where id = v_unit_id and product_id = v_id and shop_id = c.shop_id;
      if not found then perform public._fail('UNIT_NOT_FOUND'); end if;
      if v_old.base_qty <> (v_unit->>'base_qty')::int then
        insert into public.catalogue_changes(shop_id, actor_id, entity, entity_id, change)
          values (c.shop_id, c.user_id, 'unit_conversion', v_unit_id,
                  jsonb_build_object('unit', v_old.name, 'from', v_old.base_qty, 'to', (v_unit->>'base_qty')::int));
      end if;
      update public.product_units set name = trim(v_unit->>'name'), base_qty = (v_unit->>'base_qty')::int,
          is_base = coalesce((v_unit->>'is_base')::boolean, false), sort_order = v_i,
          active = coalesce((v_unit->>'active')::boolean, true), updated_at = now()
        where id = v_unit_id;
    end if;
    v_keep := v_keep || v_unit_id;

    foreach v_tier in array array['retail','wholesale'] loop
      v_price := nullif(v_unit->'prices'->>v_tier, '')::int;
      select price_pesewas into v_old_price from public.unit_prices
        where unit_id = v_unit_id and tier = v_tier and active;
      if v_price is null then
        update public.unit_prices set active = false, updated_at = now(), updated_by = c.user_id
          where unit_id = v_unit_id and tier = v_tier and active;
      else
        if v_price <= 0 then perform public._fail('PRICE_MUST_BE_POSITIVE'); end if;
        insert into public.unit_prices(shop_id, unit_id, tier, price_pesewas, active, updated_by)
          values (c.shop_id, v_unit_id, v_tier, v_price, true, c.user_id)
          on conflict (unit_id, tier) do update set price_pesewas = excluded.price_pesewas, active = true,
            updated_at = now(), updated_by = c.user_id;
      end if;
      if v_old_price is distinct from v_price then
        insert into public.catalogue_changes(shop_id, actor_id, entity, entity_id, change)
          values (c.shop_id, c.user_id, 'price', v_unit_id,
                  jsonb_build_object('tier', v_tier, 'from', v_old_price, 'to', v_price));
      end if;
    end loop;
  end loop;

  if v_base_count <> 1 then perform public._fail('EXACTLY_ONE_BASE_UNIT'); end if;
  -- Units removed from the payload are deactivated, never deleted (receipts keep their snapshots anyway).
  update public.product_units set active = false, updated_at = now()
    where product_id = v_id and not (id = any(v_keep)) and active;
  if (select count(*) from public.product_units where product_id = v_id and active)
     <> (select count(distinct lower(name)) from public.product_units where product_id = v_id and active) then
    perform public._fail('DUPLICATE_UNIT_NAME');
  end if;
  return jsonb_build_object('product_id', v_id);
end $$;

create or replace function public.set_product_archived(p_product_id uuid, p_archived boolean) returns void
language plpgsql security definer set search_path = public as $$
declare c public.pos_ctx := public._owner_ctx();
begin
  update public.products set archived = p_archived, updated_at = now() where id = p_product_id and shop_id = c.shop_id;
  if not found then perform public._fail('PRODUCT_NOT_FOUND'); end if;
end $$;

create or replace function public.update_shop(p_name text, p_location text, p_phone text, p_momo_wallet text) returns void
language plpgsql security definer set search_path = public as $$
declare c public.pos_ctx := public._owner_ctx();
begin
  update public.shops set name = trim(p_name), location = nullif(trim(coalesce(p_location,'')),''),
    phone = nullif(trim(coalesce(p_phone,'')),''), momo_wallet = nullif(trim(coalesce(p_momo_wallet,'')),'')
  where id = c.shop_id;
end $$;

-- ---------------------------------------------------------------------------
-- Stock: receiving and manual adjustments (owner)
-- ---------------------------------------------------------------------------
create or replace function public.receive_stock(p_client_id uuid, p_product_id uuid, p_unit_id uuid,
  p_unit_qty integer, p_kind text default 'delivery', p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.pos_ctx := public._owner_ctx(); v_unit record; v_balance integer; v_res jsonb;
begin
  select result into v_res from public.client_ops where shop_id = c.shop_id and client_id = p_client_id;
  if found then return v_res || '{"replayed":true}'; end if;
  if p_kind not in ('opening','delivery') then perform public._fail('INVALID_KIND'); end if;
  if p_unit_qty is null or p_unit_qty <= 0 or p_unit_qty > 100000 then perform public._fail('INVALID_QUANTITY'); end if;
  select * into v_unit from public.product_units where id = p_unit_id and product_id = p_product_id and shop_id = c.shop_id;
  if not found then perform public._fail('UNIT_NOT_FOUND'); end if;
  v_balance := public._move_stock(c.shop_id, p_product_id, p_kind, p_unit_qty * v_unit.base_qty, c.user_id, c.display_name,
    nullif(trim(coalesce(p_note,'')),''), v_unit.name, v_unit.base_qty, p_unit_qty, null, null, p_client_id);
  v_res := jsonb_build_object('added', p_unit_qty * v_unit.base_qty, 'balance', v_balance);
  insert into public.client_ops(shop_id, client_id, kind, result) values (c.shop_id, p_client_id, 'receive', v_res);
  return v_res;
end $$;

-- p_kind: 'damage' (p_qty = base units removed) or 'count_correction' (p_qty = physical count in base units)
create or replace function public.adjust_stock(p_client_id uuid, p_product_id uuid, p_kind text, p_qty integer, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare c public.pos_ctx := public._owner_ctx(); v_on_hand integer; v_delta integer; v_balance integer; v_res jsonb;
begin
  select result into v_res from public.client_ops where shop_id = c.shop_id and client_id = p_client_id;
  if found then return v_res || '{"replayed":true}'; end if;
  if length(trim(coalesce(p_reason,''))) < 3 then perform public._fail('REASON_REQUIRED'); end if;
  if p_qty is null or p_qty < 0 then perform public._fail('INVALID_QUANTITY'); end if;
  select stock_on_hand into v_on_hand from public.products where id = p_product_id and shop_id = c.shop_id for update;
  if not found then perform public._fail('PRODUCT_NOT_FOUND'); end if;
  if p_kind = 'damage' then v_delta := -p_qty;
  elsif p_kind = 'count_correction' then v_delta := p_qty - v_on_hand;
  else perform public._fail('INVALID_KIND'); end if;
  if v_delta = 0 then
    v_res := jsonb_build_object('delta', 0, 'balance', v_on_hand);
  else
    v_balance := public._move_stock(c.shop_id, p_product_id, p_kind, v_delta, c.user_id, c.display_name, trim(p_reason),
      null, null, null, null, null, p_client_id);
    v_res := jsonb_build_object('delta', v_delta, 'balance', v_balance);
  end if;
  insert into public.client_ops(shop_id, client_id, kind, result) values (c.shop_id, p_client_id, 'adjust', v_res);
  return v_res;
end $$;

-- ---------------------------------------------------------------------------
-- Shifts and drawer
-- ---------------------------------------------------------------------------
create or replace function public.open_shift(p_client_id uuid, p_opening_float integer, p_device_id text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.pos_ctx := public._ctx(); v_shift public.shifts;
begin
  perform 1 from public.shops where id = c.shop_id for update;
  select * into v_shift from public.shifts where shop_id = c.shop_id and client_id = p_client_id;
  if found then return to_jsonb(v_shift); end if;
  select * into v_shift from public.shifts where shop_id = c.shop_id and status = 'open';
  if found then perform public._fail('SHIFT_ALREADY_OPEN', jsonb_build_object('shift_id', v_shift.id)); end if;
  if p_opening_float is null or p_opening_float < 0 then perform public._fail('INVALID_AMOUNT'); end if;
  if length(coalesce(p_device_id,'')) < 8 then perform public._fail('DEVICE_REQUIRED'); end if;
  insert into public.shifts(shop_id, client_id, device_id, opened_by, business_date, opening_float)
    values (c.shop_id, p_client_id, p_device_id, c.user_id, public._business_date(now(), c.shop_id), p_opening_float)
    returning * into v_shift;
  return to_jsonb(v_shift);
end $$;

-- Owner moves the active shift to another phone (e.g. the pilot phone was replaced).
create or replace function public.move_shift_to_device(p_shift_id uuid, p_device_id text) returns void
language plpgsql security definer set search_path = public as $$
declare c public.pos_ctx := public._owner_ctx();
begin
  update public.shifts set device_id = p_device_id where id = p_shift_id and shop_id = c.shop_id and status = 'open';
  if not found then perform public._fail('SHIFT_NOT_OPEN'); end if;
end $$;

create or replace function public.record_cash_movement(p_client_id uuid, p_shift_id uuid, p_kind text,
  p_amount integer, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.pos_ctx := public._ctx(); v_row public.cash_movements;
begin
  select * into v_row from public.cash_movements where shop_id = c.shop_id and client_id = p_client_id;
  if found then return to_jsonb(v_row); end if;
  perform 1 from public.shifts where id = p_shift_id and shop_id = c.shop_id and status = 'open' for update;
  if not found then perform public._fail('SHIFT_NOT_OPEN'); end if;
  if p_kind not in ('in','out') then perform public._fail('INVALID_KIND'); end if;
  if p_amount is null or p_amount <= 0 then perform public._fail('INVALID_AMOUNT'); end if;
  if length(trim(coalesce(p_reason,''))) < 3 then perform public._fail('REASON_REQUIRED'); end if;
  insert into public.cash_movements(shop_id, shift_id, client_id, kind, amount, reason, actor_id, actor_name)
    values (c.shop_id, p_shift_id, p_client_id, p_kind, p_amount, trim(p_reason), c.user_id, c.display_name)
    returning * into v_row;
  return to_jsonb(v_row);
end $$;

-- Live totals for an open shift; frozen totals for a closed one.
create or replace function public._shift_totals(p_shift uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  with sh as (select * from public.shifts where id = p_shift),
  dup as (  -- duplicate entries corrected within the same shift: never happened
    select r.sale_id from public.reversals r where r.shift_id = p_shift and r.kind = 'duplicate' and r.same_shift),
  s as (select * from public.sales where shift_id = p_shift and id not in (select sale_id from dup)),
  t as (
    select
      (select coalesce(sum(total),0) from s where payment_method = 'cash')::int as cash_sales,
      (select coalesce(sum(total),0) from s where payment_method = 'momo')::int as momo_sales,
      (select count(*) from s)::int as sale_count,
      (select coalesce(sum(refund_amount),0) from public.reversals where shift_id = p_shift and kind = 'return' and refund_method = 'cash')::int as cash_refunds,
      (select coalesce(sum(refund_amount),0) from public.reversals where shift_id = p_shift and kind = 'return' and refund_method = 'momo')::int as momo_refunds,
      (select coalesce(sum(amount),0) from public.cash_movements where shift_id = p_shift and kind = 'in')::int as cash_in,
      (select coalesce(sum(amount),0) from public.cash_movements where shift_id = p_shift and kind = 'out')::int as cash_out,
      (select count(*) from dup)::int as duplicates_removed,
      (select coalesce(sum(sa.total),0) from public.reversals r join public.sales sa on sa.id = r.sale_id
        where r.shift_id = p_shift and r.kind = 'duplicate' and not r.same_shift)::int as earlier_shift_corrections
  )
  select jsonb_build_object(
    'shift_id', sh.id, 'status', sh.status, 'opening_float', sh.opening_float, 'business_date', sh.business_date,
    'opened_at', sh.opened_at, 'closed_at', sh.closed_at, 'counted_cash', sh.counted_cash,
    'cash_sales', case when sh.status = 'closed' then sh.cash_sales else t.cash_sales end,
    'momo_sales', case when sh.status = 'closed' then sh.momo_sales else t.momo_sales end,
    'cash_refunds', case when sh.status = 'closed' then sh.cash_refunds else t.cash_refunds end,
    'momo_refunds', case when sh.status = 'closed' then sh.momo_refunds else t.momo_refunds end,
    'cash_in', case when sh.status = 'closed' then sh.cash_in else t.cash_in end,
    'cash_out', case when sh.status = 'closed' then sh.cash_out else t.cash_out end,
    'sale_count', case when sh.status = 'closed' then sh.sale_count else t.sale_count end,
    'duplicates_removed', t.duplicates_removed,
    'earlier_shift_corrections', t.earlier_shift_corrections,
    'expected_cash', case when sh.status = 'closed' then sh.expected_cash
                     else sh.opening_float + t.cash_sales - t.cash_refunds + t.cash_in - t.cash_out end,
    'variance', sh.variance
  ) from sh, t
$$;

create or replace function public.shift_summary(p_shift_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.pos_ctx := public._ctx();
begin
  perform 1 from public.shifts where id = p_shift_id and shop_id = c.shop_id;
  if not found then perform public._fail('SHIFT_NOT_FOUND'); end if;
  return public._shift_totals(p_shift_id);
end $$;

-- p_pending_on_device: number of unsynced sales / conflicts reported by the checkout phone. Must be 0.
create or replace function public.close_shift(p_shift_id uuid, p_counted_cash integer, p_pending_on_device integer,
  p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.pos_ctx := public._ctx(); v_sh public.shifts; t jsonb;
begin
  select * into v_sh from public.shifts where id = p_shift_id and shop_id = c.shop_id for update;
  if not found then perform public._fail('SHIFT_NOT_FOUND'); end if;
  if v_sh.status = 'closed' then return public._shift_totals(p_shift_id) || '{"replayed":true}'; end if;
  if coalesce(p_pending_on_device, 1) <> 0 then
    perform public._fail('PENDING_SALES', jsonb_build_object('pending', p_pending_on_device));
  end if;
  if p_counted_cash is null or p_counted_cash < 0 then perform public._fail('INVALID_AMOUNT'); end if;
  t := public._shift_totals(p_shift_id);
  update public.shifts set status = 'closed', closed_by = c.user_id, closed_at = now(),
    counted_cash = p_counted_cash, expected_cash = (t->>'expected_cash')::int,
    variance = p_counted_cash - (t->>'expected_cash')::int,
    cash_sales = (t->>'cash_sales')::int, momo_sales = (t->>'momo_sales')::int,
    cash_refunds = (t->>'cash_refunds')::int, momo_refunds = (t->>'momo_refunds')::int,
    cash_in = (t->>'cash_in')::int, cash_out = (t->>'cash_out')::int, sale_count = (t->>'sale_count')::int,
    close_note = nullif(trim(coalesce(p_note,'')),'')
  where id = p_shift_id;
  return public._shift_totals(p_shift_id);
end $$;

-- ---------------------------------------------------------------------------
-- Sales
-- ---------------------------------------------------------------------------
create or replace function public._receipt(p_sale uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', s.id, 'client_sale_id', s.client_sale_id, 'receipt_no', s.receipt_no, 'receipt_code', s.receipt_code,
    'shop_id', s.shop_id, 'shop_name', s.shop_name, 'shift_id', s.shift_id,
    'cashier_id', s.cashier_id, 'cashier_name', s.cashier_name, 'sold_at', s.sold_at, 'recorded_at', s.recorded_at,
    'business_date', s.business_date, 'payment_method', s.payment_method, 'total', s.total, 'status', s.status,
    'origin', s.origin, 'owner_approved', s.owner_approved,
    'payment', (select jsonb_build_object('method', p.method, 'amount', p.amount, 'tendered', p.tendered,
                  'change_given', p.change_given, 'momo_reference', p.momo_reference)
                from public.payments p where p.sale_id = s.id),
    'lines', (select jsonb_agg(jsonb_build_object('line_no', l.line_no, 'product_id', l.product_id, 'unit_id', l.unit_id,
                'product_name', l.product_name, 'variant', l.variant, 'base_unit', l.base_unit, 'unit_name', l.unit_name,
                'unit_base_qty', l.unit_base_qty, 'quantity', l.quantity, 'price_tier', l.price_tier,
                'unit_price', l.unit_price, 'line_total', l.line_total, 'base_qty_total', l.base_qty_total)
                order by l.line_no) from public.sale_lines l where l.sale_id = s.id),
    'reversal', (select jsonb_build_object('id', r.id, 'kind', r.kind, 'reason', r.reason, 'refund_amount', r.refund_amount,
                   'refund_method', r.refund_method, 'goods_returned', r.goods_returned, 'actor_name', r.actor_name,
                   'created_at', r.created_at)
                 from public.reversals r where r.sale_id = s.id)
  ) from public.sales s where s.id = p_sale
$$;

create or replace function public.get_receipt(p_sale_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.pos_ctx := public._ctx();
begin
  perform 1 from public.sales where id = p_sale_id and shop_id = c.shop_id;
  if not found then perform public._fail('RECEIPT_NOT_FOUND'); end if;
  return public._receipt(p_sale_id);
end $$;

/*
 complete_sale(p jsonb)
 {
   client_sale_id uuid, receipt_code text, shift_id uuid, device_id text,
   origin 'online'|'offline', sold_at timestamptz (offline only),
   cashier_id uuid (optional; owner may submit a queued sale on behalf of a cashier),
   accept_recorded boolean (owner only: keep the price/conversion already printed on an offline receipt),
   payment: {method 'cash'|'momo', tendered int (cash), momo_confirmed bool, momo_reference text},
   lines: [{product_id, unit_id, quantity, price_tier 'retail'|'wholesale'|'custom', unit_price int, unit_base_qty int}]
 }
 Idempotent on (shop, client_sale_id): a replay returns the original receipt with "replayed": true.
*/
create or replace function public.complete_sale(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c public.pos_ctx := public._ctx();
  v_client_id uuid := (p->>'client_sale_id')::uuid;
  v_shop public.shops; v_shift public.shifts; v_existing uuid;
  v_line jsonb; v_unit record; v_tier text; v_price integer; v_approved integer; v_conv integer;
  v_qty integer; v_accept boolean := coalesce((p->>'accept_recorded')::boolean, false);
  v_origin text := coalesce(p->>'origin', 'online');
  v_sold_at timestamptz; v_total integer := 0; v_method text := p->'payment'->>'method';
  v_tendered integer; v_cashier uuid := coalesce(nullif(p->>'cashier_id','')::uuid, c.user_id); v_cashier_name text;
  v_sale uuid; v_receipt_no integer; v_i integer := 0; v_short jsonb := '[]'::jsonb; v_conflicts jsonb := '[]'::jsonb;
  r record;
begin
  if v_client_id is null then perform public._fail('CLIENT_SALE_ID_REQUIRED'); end if;
  -- Serialise checkouts per shop (one pilot phone) and make replays race-free.
  select * into v_shop from public.shops where id = c.shop_id for update;
  select id into v_existing from public.sales where shop_id = c.shop_id and client_sale_id = v_client_id;
  if v_existing is not null then
    return public._receipt(v_existing) || '{"replayed":true}';
  end if;

  if v_accept and c.role <> 'owner' then perform public._fail('OWNER_ONLY'); end if;
  if v_origin not in ('online','offline') then perform public._fail('INVALID_ORIGIN'); end if;

  select * into v_shift from public.shifts where id = (p->>'shift_id')::uuid and shop_id = c.shop_id;
  if not found or v_shift.status <> 'open' then perform public._fail('SHIFT_NOT_OPEN'); end if;
  if v_shift.device_id is distinct from p->>'device_id' then
    perform public._fail('WRONG_DEVICE', jsonb_build_object('message', 'Another phone holds this shift'));
  end if;

  if jsonb_typeof(p->'lines') <> 'array' or jsonb_array_length(p->'lines') = 0 then
    perform public._fail('EMPTY_BASKET');
  end if;
  if jsonb_array_length(p->'lines') > 200 then perform public._fail('TOO_MANY_LINES'); end if;

  if v_cashier <> c.user_id then
    if c.role <> 'owner' then perform public._fail('OWNER_ONLY'); end if;
  end if;
  select display_name into v_cashier_name from public.memberships where shop_id = c.shop_id and user_id = v_cashier;
  if v_cashier_name is null then perform public._fail('CASHIER_NOT_IN_SHOP'); end if;

  v_sold_at := case when v_origin = 'offline' and p ? 'sold_at'
                    then least((p->>'sold_at')::timestamptz, now()) else now() end;

  -- Resolve every line against the catalogue into a temp table.
  create temp table if not exists _sale_lines (
    line_no int, product_id uuid, unit_id uuid, product_name text, variant text, base_unit text, unit_name text,
    unit_base_qty int, quantity int, price_tier text, unit_price int) on commit drop;
  truncate _sale_lines;

  for v_line in select * from jsonb_array_elements(p->'lines') loop
    v_i := v_i + 1;
    v_qty := (v_line->>'quantity')::int;
    if v_qty is null or v_qty <= 0 or v_qty > 100000 then
      perform public._fail('INVALID_QUANTITY', jsonb_build_object('line', v_i));
    end if;
    select u.id, u.name, u.base_qty, u.active, pr.id as product_id, pr.name as product_name, pr.variant, pr.base_unit,
           pr.archived
      into v_unit
      from public.product_units u join public.products pr on pr.id = u.product_id
     where u.id = (v_line->>'unit_id')::uuid and u.product_id = (v_line->>'product_id')::uuid and u.shop_id = c.shop_id;
    if not found then perform public._fail('UNIT_NOT_FOUND', jsonb_build_object('line', v_i)); end if;

    v_tier := coalesce(v_line->>'price_tier', 'retail');
    v_price := nullif(v_line->>'unit_price','')::int;
    v_conv := coalesce(nullif(v_line->>'unit_base_qty','')::int, v_unit.base_qty);

    if v_tier = 'custom' then
      if c.role <> 'owner' and not v_accept then perform public._fail('PRICE_OVERRIDE_NOT_ALLOWED', jsonb_build_object('line', v_i)); end if;
      if v_price is null or v_price <= 0 then perform public._fail('INVALID_PRICE', jsonb_build_object('line', v_i)); end if;
    elsif v_tier in ('retail','wholesale') then
      select price_pesewas into v_approved from public.unit_prices where unit_id = v_unit.id and tier = v_tier and active;
      if v_price is null then v_price := v_approved; end if;
      if v_approved is null or v_price <> v_approved then
        if not v_accept then
          v_conflicts := v_conflicts || jsonb_build_object('line', v_i, 'type', 'price',
            'name', v_unit.product_name, 'unit', v_unit.name, 'tier', v_tier, 'recorded', v_price, 'current', v_approved);
        end if;
      end if;
      if v_price is null or v_price <= 0 then perform public._fail('INVALID_PRICE', jsonb_build_object('line', v_i)); end if;
    else
      perform public._fail('INVALID_PRICE_TIER', jsonb_build_object('line', v_i));
    end if;

    if v_conv <> v_unit.base_qty and not v_accept then
      v_conflicts := v_conflicts || jsonb_build_object('line', v_i, 'type', 'conversion',
        'name', v_unit.product_name, 'unit', v_unit.name, 'recorded', v_conv, 'current', v_unit.base_qty);
    end if;
    if (v_unit.archived or not v_unit.active) and not v_accept then
      v_conflicts := v_conflicts || jsonb_build_object('line', v_i, 'type', 'unavailable',
        'name', v_unit.product_name, 'unit', v_unit.name);
    end if;

    insert into _sale_lines values (v_i, v_unit.product_id, v_unit.id, v_unit.product_name, v_unit.variant,
      v_unit.base_unit, v_unit.name, v_conv, v_qty, v_tier, v_price);
  end loop;

  if jsonb_array_length(v_conflicts) > 0 then
    perform public._fail('CATALOGUE_CHANGED', jsonb_build_object('items', v_conflicts));
  end if;

  -- Total base-unit demand per product across ALL lines (cartons + singles of the same item), checked under lock.
  perform 1 from public.products where id in (select product_id from _sale_lines) order by id for update;
  for r in
    select d.product_id, d.demand, pr.stock_on_hand, pr.base_unit,
           pr.name || case when pr.variant <> '' then ' ' || pr.variant else '' end as name
      from (select product_id, sum(unit_base_qty * quantity)::int as demand from _sale_lines group by product_id) d
      join public.products pr on pr.id = d.product_id
     order by d.product_id
  loop
    if r.demand > r.stock_on_hand then
      v_short := v_short || jsonb_build_object('product_id', r.product_id, 'name', r.name, 'base_unit', r.base_unit,
        'available', r.stock_on_hand, 'requested', r.demand);
    end if;
  end loop;
  if jsonb_array_length(v_short) > 0 then perform public._fail('INSUFFICIENT_STOCK', jsonb_build_object('items', v_short)); end if;

  select coalesce(sum(unit_price * quantity), 0)::int into v_total from _sale_lines;

  if v_method = 'cash' then
    v_tendered := (p->'payment'->>'tendered')::int;
    if v_tendered is null or v_tendered < v_total then
      perform public._fail('INSUFFICIENT_PAYMENT', jsonb_build_object('total', v_total, 'tendered', v_tendered));
    end if;
  elsif v_method = 'momo' then
    if not coalesce((p->'payment'->>'momo_confirmed')::boolean, false) then perform public._fail('MOMO_NOT_CONFIRMED'); end if;
  else
    perform public._fail('INVALID_PAYMENT_METHOD');
  end if;

  update public.shops set receipt_seq = receipt_seq + 1 where id = c.shop_id returning receipt_seq into v_receipt_no;

  insert into public.sales(shop_id, shift_id, client_sale_id, receipt_no, receipt_code, shop_name, cashier_id, cashier_name,
      submitted_by, device_id, sold_at, business_date, payment_method, total, origin, owner_approved)
    values (c.shop_id, v_shift.id, v_client_id, v_receipt_no,
      coalesce(nullif(p->>'receipt_code',''), upper(substr(replace(v_client_id::text,'-',''),1,8))),
      v_shop.name, v_cashier, v_cashier_name, c.user_id, p->>'device_id', v_sold_at,
      public._business_date(v_sold_at, c.shop_id), v_method, v_total, v_origin, v_accept)
    returning id into v_sale;

  insert into public.payments(shop_id, sale_id, method, amount, tendered, change_given, momo_reference, momo_confirmed_by)
    values (c.shop_id, v_sale, v_method, v_total,
      case when v_method = 'cash' then v_tendered end,
      case when v_method = 'cash' then v_tendered - v_total end,
      case when v_method = 'momo' then nullif(trim(coalesce(p->'payment'->>'momo_reference','')),'') end,
      case when v_method = 'momo' then v_cashier end);

  for r in select * from _sale_lines order by line_no loop
    insert into public.sale_lines(shop_id, sale_id, line_no, product_id, unit_id, product_name, variant, base_unit,
        unit_name, unit_base_qty, quantity, price_tier, unit_price, line_total, base_qty_total)
      values (c.shop_id, v_sale, r.line_no, r.product_id, r.unit_id, r.product_name, r.variant, r.base_unit,
        r.unit_name, r.unit_base_qty, r.quantity, r.price_tier, r.unit_price, r.unit_price * r.quantity,
        r.unit_base_qty * r.quantity);
    perform public._move_stock(c.shop_id, r.product_id, 'sale', -(r.unit_base_qty * r.quantity), c.user_id, v_cashier_name,
      null, r.unit_name, r.unit_base_qty, r.quantity, v_sale, null, v_client_id);
  end loop;

  return public._receipt(v_sale) || '{"replayed":false}';
end $$;

-- ---------------------------------------------------------------------------
-- Reversal of a full sale (owner), at most once.
--   duplicate: the sale never happened — stock deduction undone, no cash/MoMo paid out.
--   return:    customer brought goods back — record money returned and whether stock came back.
-- Stock is restored from each line's snapshot conversion, never the live catalogue.
-- ---------------------------------------------------------------------------
create or replace function public.reverse_sale(p_client_id uuid, p_sale_id uuid, p_kind text, p_reason text,
  p_refund_amount integer default 0, p_refund_method text default null, p_goods_returned boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare c public.pos_ctx := public._owner_ctx(); v_sale public.sales; v_shift uuid; v_rev uuid; r record;
  v_refund integer := coalesce(p_refund_amount, 0); v_method text := p_refund_method; v_goods boolean := coalesce(p_goods_returned, true);
begin
  select * into v_sale from public.sales where id = p_sale_id and shop_id = c.shop_id for update;
  if not found then perform public._fail('RECEIPT_NOT_FOUND'); end if;
  select id into v_rev from public.reversals where sale_id = p_sale_id;
  if v_rev is not null then
    if exists (select 1 from public.reversals where id = v_rev and client_id = p_client_id) then
      return public._receipt(p_sale_id) || '{"replayed":true}';
    end if;
    perform public._fail('ALREADY_REVERSED');
  end if;
  if length(trim(coalesce(p_reason,''))) < 3 then perform public._fail('REASON_REQUIRED'); end if;
  if p_kind = 'duplicate' then
    v_refund := 0; v_method := null; v_goods := true;
  elsif p_kind = 'return' then
    if v_refund < 0 or v_refund > v_sale.total then perform public._fail('INVALID_REFUND', jsonb_build_object('max', v_sale.total)); end if;
    if v_refund = 0 then v_method := null;
    elsif v_method is null or v_method not in ('cash','momo') then perform public._fail('REFUND_METHOD_REQUIRED'); end if;
  else
    perform public._fail('INVALID_KIND');
  end if;

  select id into v_shift from public.shifts where shop_id = c.shop_id and status = 'open' for update;
  if v_method = 'cash' and v_shift is null then perform public._fail('CASH_REFUND_NEEDS_OPEN_SHIFT'); end if;

  insert into public.reversals(shop_id, sale_id, client_id, kind, reason, refund_amount, refund_method, goods_returned,
      shift_id, same_shift, actor_id, actor_name)
    values (c.shop_id, p_sale_id, p_client_id, p_kind, trim(p_reason), v_refund, v_method, v_goods,
      v_shift, v_shift is not null and v_shift = v_sale.shift_id, c.user_id, c.display_name)
    returning id into v_rev;

  if v_goods then
    for r in select * from public.sale_lines where sale_id = p_sale_id order by product_id, line_no loop
      perform public._move_stock(c.shop_id, r.product_id, 'reversal', r.base_qty_total, c.user_id, c.display_name,
        p_kind || ': ' || trim(p_reason), r.unit_name, r.unit_base_qty, r.quantity, p_sale_id, v_rev, p_client_id);
    end loop;
  end if;

  update public.sales set status = 'reversed' where id = p_sale_id;
  return public._receipt(p_sale_id) || '{"replayed":false}';
end $$;

-- ---------------------------------------------------------------------------
-- Staff (owner). New accounts are created by the server route with the service key.
-- ---------------------------------------------------------------------------
create or replace function public.update_member(p_user_id uuid, p_role text, p_active boolean, p_display_name text)
returns void language plpgsql security definer set search_path = public as $$
declare c public.pos_ctx := public._owner_ctx();
begin
  if p_user_id = c.user_id and (p_role <> 'owner' or not p_active) then perform public._fail('CANNOT_DEMOTE_SELF'); end if;
  if p_role not in ('owner','cashier') then perform public._fail('INVALID_ROLE'); end if;
  update public.memberships set role = p_role, active = p_active, display_name = trim(p_display_name)
    where shop_id = c.shop_id and user_id = p_user_id;
  if not found then perform public._fail('MEMBER_NOT_FOUND'); end if;
end $$;

-- Demo reset: only the service role (seed script) may purge, and only demo shops.
create or replace function public.purge_demo_shop(p_shop_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.shops where id = p_shop_id and is_demo) then
    perform public._fail('NOT_A_DEMO_SHOP');
  end if;
  perform set_config('app.allow_purge', 'on', true);
  delete from public.shops where id = p_shop_id;
end $$;

-- ---------------------------------------------------------------------------
-- Grants: clients may only call the public operations.
-- ---------------------------------------------------------------------------
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function
  public.my_shop_id(), public.my_role(),
  public.create_shop(text, text, text), public.get_catalogue(), public.save_product(jsonb),
  public.set_product_archived(uuid, boolean), public.update_shop(text, text, text, text),
  public.receive_stock(uuid, uuid, uuid, integer, text, text), public.adjust_stock(uuid, uuid, text, integer, text),
  public.open_shift(uuid, integer, text), public.move_shift_to_device(uuid, text),
  public.record_cash_movement(uuid, uuid, text, integer, text), public.shift_summary(uuid),
  public.close_shift(uuid, integer, integer, text), public.get_receipt(uuid), public.complete_sale(jsonb),
  public.reverse_sale(uuid, uuid, text, text, integer, text, boolean), public.update_member(uuid, text, boolean, text)
to authenticated;
revoke execute on function public.purge_demo_shop(uuid) from public, anon, authenticated;
grant execute on function public.purge_demo_shop(uuid) to service_role;
