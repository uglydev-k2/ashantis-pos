-- Credit book ("selling on book"): customers who buy now and pay later.
--   * Only the owner can sell on book or manage customers. Any member can record a repayment.
--   * A balance is never stored: it is credit sales still standing minus repayments.
--   * Repayments belong to the open shift; cash repayments are counted in the drawer's expected cash.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table public.customers (
  id            uuid primary key default gen_random_uuid(),
  shop_id       uuid not null references public.shops(id) on delete cascade,
  client_id     uuid not null,
  name          text not null check (length(trim(name)) between 1 and 80),
  phone         text check (phone is null or phone ~ '^[0-9]{9,15}$'), -- digits only, Ghana numbers as 0XXXXXXXXX
  credit_limit  integer not null default 10000 check (credit_limit between 0 and 100000000), -- pesewas
  note          text check (note is null or length(note) <= 200),
  active        boolean not null default true,   -- false = no more selling on book
  created_by    uuid not null references auth.users(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (shop_id, client_id),
  unique (id, shop_id)
);
create unique index customers_phone_per_shop on public.customers(shop_id, phone) where phone is not null;

create table public.customer_payments (
  id              uuid primary key default gen_random_uuid(),
  shop_id         uuid not null references public.shops(id) on delete cascade,
  customer_id     uuid not null,
  shift_id        uuid not null,
  client_id       uuid not null,
  method          text not null check (method in ('cash','momo')),
  amount          integer not null check (amount > 0),
  momo_reference  text check (momo_reference is null or length(momo_reference) <= 60),
  actor_id        uuid not null references auth.users(id),
  actor_name      text not null,
  created_at      timestamptz not null default now(),
  foreign key (customer_id, shop_id) references public.customers(id, shop_id) on delete cascade,
  foreign key (shift_id, shop_id) references public.shifts(id, shop_id) on delete cascade,
  unique (shop_id, client_id)
);
create index customer_payments_customer on public.customer_payments(customer_id, created_at desc);
create index customer_payments_shift on public.customer_payments(shift_id);
create trigger customer_payments_immutable before update or delete on public.customer_payments
  for each row execute function public.guard_immutable();

-- A sale can be "on book" for one customer.
alter table public.sales add column customer_id uuid;
alter table public.sales add constraint sales_customer_fk
  foreign key (customer_id, shop_id) references public.customers(id, shop_id);
alter table public.sales drop constraint sales_payment_method_check;
alter table public.sales add constraint sales_payment_method_check check (payment_method in ('cash','momo','credit'));
alter table public.sales add constraint sales_credit_customer check ((payment_method = 'credit') = (customer_id is not null));
create index sales_customer on public.sales(customer_id, sold_at desc) where customer_id is not null;

alter table public.payments drop constraint payments_method_check;
alter table public.payments add constraint payments_method_check check (method in ('cash','momo','credit'));
alter table public.payments drop constraint payments_check1;
alter table public.payments add constraint payments_method_fields check (
     (method = 'cash' and tendered is not null and change_given = tendered - amount and momo_reference is null)
  or (method = 'momo' and tendered is null and change_given is null and momo_confirmed_by is not null)
  or (method = 'credit' and tendered is null and change_given is null and momo_reference is null and momo_confirmed_by is null));

-- Frozen at close, like the other shift totals.
alter table public.shifts add column credit_sales integer, add column credit_repaid_cash integer,
  add column credit_repaid_momo integer;

-- ---------------------------------------------------------------------------
-- Read access: shop members see their own shop's customers and repayments.
-- ---------------------------------------------------------------------------
alter table public.customers enable row level security;
alter table public.customer_payments enable row level security;
revoke all on public.customers, public.customer_payments from anon, authenticated;
grant select on public.customers, public.customer_payments to authenticated;
grant select, insert, update, delete on public.customers, public.customer_payments to service_role;
create policy customers_read on public.customers for select to authenticated using (shop_id = public.my_shop_id());
create policy customer_payments_read on public.customer_payments for select to authenticated using (shop_id = public.my_shop_id());

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create or replace function public._customer_balance(p_customer uuid) returns integer
language sql stable security definer set search_path = public as $$
  select (coalesce((select sum(total) from public.sales where customer_id = p_customer and status = 'completed'), 0)
        - coalesce((select sum(amount) from public.customer_payments where customer_id = p_customer), 0))::int
$$;

create or replace function public._customer_json(p_customer uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('id', cu.id, 'name', cu.name, 'phone', cu.phone, 'credit_limit', cu.credit_limit,
    'note', cu.note, 'active', cu.active, 'created_at', cu.created_at,
    'balance', public._customer_balance(cu.id),
    'last_payment_at', (select max(created_at) from public.customer_payments where customer_id = cu.id),
    'last_credit_at', (select max(sold_at) from public.sales where customer_id = cu.id and status = 'completed'))
  from public.customers cu where cu.id = p_customer
$$;

create or replace function public._customers_json(p_shop uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(public._customer_json(cu.id) order by lower(cu.name), cu.created_at), '[]'::jsonb)
  from public.customers cu where cu.shop_id = p_shop
$$;

-- ---------------------------------------------------------------------------
-- Existing functions, updated for the credit book
-- ---------------------------------------------------------------------------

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
    'customers', public._customers_json(c.shop_id),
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
      (select coalesce(sum(total),0) from s where payment_method = 'credit')::int as credit_sales,
      (select coalesce(sum(amount),0) from public.customer_payments where shift_id = p_shift and method = 'cash')::int as credit_repaid_cash,
      (select coalesce(sum(amount),0) from public.customer_payments where shift_id = p_shift and method = 'momo')::int as credit_repaid_momo,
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
    'credit_sales', case when sh.status = 'closed' then coalesce(sh.credit_sales, 0) else t.credit_sales end,
    'credit_repaid_cash', case when sh.status = 'closed' then coalesce(sh.credit_repaid_cash, 0) else t.credit_repaid_cash end,
    'credit_repaid_momo', case when sh.status = 'closed' then coalesce(sh.credit_repaid_momo, 0) else t.credit_repaid_momo end,
    'cash_refunds', case when sh.status = 'closed' then sh.cash_refunds else t.cash_refunds end,
    'momo_refunds', case when sh.status = 'closed' then sh.momo_refunds else t.momo_refunds end,
    'cash_in', case when sh.status = 'closed' then sh.cash_in else t.cash_in end,
    'cash_out', case when sh.status = 'closed' then sh.cash_out else t.cash_out end,
    'sale_count', case when sh.status = 'closed' then sh.sale_count else t.sale_count end,
    'duplicates_removed', t.duplicates_removed,
    'earlier_shift_corrections', t.earlier_shift_corrections,
    'expected_cash', case when sh.status = 'closed' then sh.expected_cash
                     else sh.opening_float + t.cash_sales + t.credit_repaid_cash - t.cash_refunds + t.cash_in - t.cash_out end,
    'variance', sh.variance
  ) from sh, t
$$;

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
    credit_sales = (t->>'credit_sales')::int, credit_repaid_cash = (t->>'credit_repaid_cash')::int,
    credit_repaid_momo = (t->>'credit_repaid_momo')::int,
    close_note = nullif(trim(coalesce(p_note,'')),'')
  where id = p_shift_id;
  return public._shift_totals(p_shift_id);
end $$;

create or replace function public._receipt(p_sale uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', s.id, 'client_sale_id', s.client_sale_id, 'receipt_no', s.receipt_no, 'receipt_code', s.receipt_code,
    'shop_id', s.shop_id, 'shop_name', s.shop_name, 'shift_id', s.shift_id,
    'cashier_id', s.cashier_id, 'cashier_name', s.cashier_name, 'sold_at', s.sold_at, 'recorded_at', s.recorded_at,
    'business_date', s.business_date, 'payment_method', s.payment_method, 'total', s.total, 'status', s.status,
    'origin', s.origin, 'owner_approved', s.owner_approved,
    'customer', (select jsonb_build_object('id', cu.id, 'name', cu.name, 'phone', cu.phone,
                   'balance', public._customer_balance(cu.id), 'credit_limit', cu.credit_limit)
                 from public.customers cu where cu.id = s.customer_id),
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
  v_customer public.customers; v_balance integer;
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
  elsif v_method = 'credit' then
    -- Selling on book is the owner's decision only.
    if c.role <> 'owner' then perform public._fail('OWNER_ONLY', jsonb_build_object('message', 'Only the owner can sell on book')); end if;
    select * into v_customer from public.customers
     where id = nullif(p->'payment'->>'customer_id','')::uuid and shop_id = c.shop_id for update;
    if not found then perform public._fail('CUSTOMER_NOT_FOUND'); end if;
    if not v_customer.active then perform public._fail('CUSTOMER_INACTIVE', jsonb_build_object('name', v_customer.name)); end if;
    v_balance := public._customer_balance(v_customer.id);
    -- The limit is a warning: the owner can confirm and go over it.
    if v_balance + v_total > v_customer.credit_limit and not coalesce((p->'payment'->>'over_limit_ok')::boolean, false) then
      perform public._fail('OVER_CREDIT_LIMIT', jsonb_build_object('name', v_customer.name, 'balance', v_balance,
        'limit', v_customer.credit_limit, 'total', v_total));
    end if;
  else
    perform public._fail('INVALID_PAYMENT_METHOD');
  end if;

  update public.shops set receipt_seq = receipt_seq + 1 where id = c.shop_id returning receipt_seq into v_receipt_no;

  insert into public.sales(shop_id, shift_id, client_sale_id, receipt_no, receipt_code, shop_name, cashier_id, cashier_name,
      submitted_by, device_id, sold_at, business_date, payment_method, total, origin, owner_approved, customer_id)
    values (c.shop_id, v_shift.id, v_client_id, v_receipt_no,
      coalesce(nullif(p->>'receipt_code',''), upper(substr(replace(v_client_id::text,'-',''),1,8))),
      v_shop.name, v_cashier, v_cashier_name, c.user_id, p->>'device_id', v_sold_at,
      public._business_date(v_sold_at, c.shop_id), v_method, v_total, v_origin, v_accept, v_customer.id)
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
    -- A book sale took no money: reversing it clears the debt, nothing is paid out.
    if v_sale.payment_method = 'credit' and v_refund <> 0 then perform public._fail('CREDIT_SALE_NO_REFUND'); end if;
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
-- Credit book operations
-- ---------------------------------------------------------------------------
create or replace function public.list_customers() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.pos_ctx := public._ctx();
begin
  return public._customers_json(c.shop_id);
end $$;

-- Owner adds (client_id, idempotent) or edits (id) a customer.
-- p jsonb: {client_id?, id?, name, phone?, credit_limit?, note?, active?}
create or replace function public.save_customer(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c public.pos_ctx := public._owner_ctx();
  v_id uuid := nullif(p->>'id','')::uuid;
  v_client uuid := nullif(p->>'client_id','')::uuid;
  v_name text := trim(coalesce(p->>'name',''));
  v_phone text := regexp_replace(coalesce(p->>'phone',''), '[^0-9]', '', 'g');
  v_limit integer;
  v_other text;
  v_row public.customers;
begin
  if v_id is null and v_client is not null then
    select * into v_row from public.customers where shop_id = c.shop_id and client_id = v_client;
    if found then return public._customer_json(v_row.id) || '{"replayed":true}'; end if;
  end if;
  if length(v_name) = 0 then perform public._fail('NAME_REQUIRED'); end if;
  if length(v_name) > 80 then perform public._fail('NAME_TOO_LONG'); end if;
  if v_phone like '233%' and length(v_phone) = 12 then v_phone := '0' || substr(v_phone, 4); end if;
  v_phone := nullif(v_phone, '');
  if v_phone is not null and length(v_phone) not between 9 and 15 then perform public._fail('INVALID_PHONE'); end if;
  v_limit := coalesce(nullif(p->>'credit_limit','')::int, 10000);
  if v_limit < 0 or v_limit > 100000000 then perform public._fail('INVALID_AMOUNT'); end if;
  if v_phone is not null then
    select name into v_other from public.customers
     where shop_id = c.shop_id and phone = v_phone and id is distinct from v_id;
    if v_other is not null then perform public._fail('PHONE_IN_USE', jsonb_build_object('name', v_other)); end if;
  end if;

  if v_id is null then
    if v_client is null then perform public._fail('CLIENT_ID_REQUIRED'); end if;
    insert into public.customers(shop_id, client_id, name, phone, credit_limit, note, created_by)
      values (c.shop_id, v_client, v_name, v_phone, v_limit, nullif(trim(coalesce(p->>'note','')),''), c.user_id)
      returning * into v_row;
  else
    update public.customers set name = v_name, phone = v_phone, credit_limit = v_limit,
        note = nullif(trim(coalesce(p->>'note','')),''),
        active = coalesce((p->>'active')::boolean, active), updated_at = now()
      where id = v_id and shop_id = c.shop_id
      returning * into v_row;
    if not found then perform public._fail('CUSTOMER_NOT_FOUND'); end if;
  end if;
  return public._customer_json(v_row.id) || '{"replayed":false}';
end $$;

-- A customer's page: who they are, what they owe, and every book sale and repayment (newest first).
create or replace function public.customer_statement(p_customer_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.pos_ctx := public._ctx();
begin
  perform 1 from public.customers where id = p_customer_id and shop_id = c.shop_id;
  if not found then perform public._fail('CUSTOMER_NOT_FOUND'); end if;
  return jsonb_build_object(
    'customer', public._customer_json(p_customer_id),
    'entries', coalesce((
      select jsonb_agg(x.e order by x.at desc) from (
        select e, at from (
          select s.sold_at as at, jsonb_build_object('type', 'sale', 'id', s.id, 'client_sale_id', s.client_sale_id,
              'at', s.sold_at, 'amount', s.total, 'receipt_no', s.receipt_no, 'receipt_code', s.receipt_code,
              'status', s.status, 'by', s.cashier_name,
              'items', (select string_agg(l.quantity || ' × ' || l.product_name
                          || case when l.variant <> '' then ' ' || l.variant else '' end
                          || case when l.unit_base_qty > 1 then ' (' || l.unit_name || ')' else '' end, ', ' order by l.line_no)
                        from public.sale_lines l where l.sale_id = s.id)) as e
            from public.sales s where s.customer_id = p_customer_id and s.shop_id = c.shop_id
          union all
          select cp.created_at, jsonb_build_object('type', 'payment', 'id', cp.id, 'at', cp.created_at, 'amount', cp.amount,
              'method', cp.method, 'momo_reference', cp.momo_reference, 'by', cp.actor_name)
            from public.customer_payments cp where cp.customer_id = p_customer_id and cp.shop_id = c.shop_id
        ) u order by at desc limit 300
      ) x), '[]'::jsonb)
  );
end $$;

-- Any member records money a customer brought in against their book. Needs the open shift.
create or replace function public.record_customer_payment(p_client_id uuid, p_customer_id uuid, p_method text,
  p_amount integer, p_momo_reference text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.pos_ctx := public._ctx(); v_row public.customer_payments; v_cust public.customers;
  v_shift public.shifts; v_balance integer;
begin
  perform 1 from public.shops where id = c.shop_id for update;  -- same lock order as checkout
  select * into v_row from public.customer_payments where shop_id = c.shop_id and client_id = p_client_id;
  if found then
    return to_jsonb(v_row) || jsonb_build_object('balance', public._customer_balance(v_row.customer_id), 'replayed', true);
  end if;
  select * into v_cust from public.customers where id = p_customer_id and shop_id = c.shop_id for update;
  if not found then perform public._fail('CUSTOMER_NOT_FOUND'); end if;
  select * into v_shift from public.shifts where shop_id = c.shop_id and status = 'open';
  if not found then perform public._fail('SHIFT_NOT_OPEN'); end if;
  if p_method is null or p_method not in ('cash','momo') then perform public._fail('INVALID_PAYMENT_METHOD'); end if;
  if p_amount is null or p_amount <= 0 then perform public._fail('INVALID_AMOUNT'); end if;
  v_balance := public._customer_balance(p_customer_id);
  if p_amount > v_balance then
    perform public._fail('PAYMENT_EXCEEDS_BALANCE', jsonb_build_object('name', v_cust.name, 'balance', v_balance));
  end if;
  insert into public.customer_payments(shop_id, customer_id, shift_id, client_id, method, amount, momo_reference,
      actor_id, actor_name)
    values (c.shop_id, p_customer_id, v_shift.id, p_client_id, p_method, p_amount,
      case when p_method = 'momo' then nullif(trim(coalesce(p_momo_reference,'')),'') end, c.user_id, c.display_name)
    returning * into v_row;
  return to_jsonb(v_row) || jsonb_build_object('balance', v_balance - p_amount, 'replayed', false);
end $$;

-- ---------------------------------------------------------------------------
-- Grants. New functions are executable by PUBLIC by default: lock them down first.
-- ---------------------------------------------------------------------------
revoke execute on function public._customer_balance(uuid), public._customer_json(uuid), public._customers_json(uuid),
  public.list_customers(), public.save_customer(jsonb), public.customer_statement(uuid),
  public.record_customer_payment(uuid, uuid, text, integer, text)
  from public, anon, authenticated;
grant execute on function public.list_customers(), public.save_customer(jsonb), public.customer_statement(uuid),
  public.record_customer_payment(uuid, uuid, text, integer, text)
  to authenticated;
