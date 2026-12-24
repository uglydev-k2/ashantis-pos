-- Product photos: a link to the picture on the shop's website (several of her products share a name).
-- get_catalogue and save_product are the earlier versions plus image_url.
alter table public.products add column image_url text
  check (image_url is null or (image_url ~ '^https://' and length(image_url) <= 500));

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
        'favourite', p.favourite, 'archived', p.archived, 'image_url', p.image_url,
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
    insert into public.products(shop_id, name, variant, category, base_unit, low_stock_threshold, favourite, image_url)
      values (c.shop_id, trim(p->>'name'), trim(coalesce(p->>'variant','')), trim(coalesce(nullif(p->>'category',''),'General')),
              trim(p->>'base_unit'), coalesce((p->>'low_stock_threshold')::int, 0), coalesce((p->>'favourite')::boolean, false),
              nullif(trim(coalesce(p->>'image_url','')),''))
      returning id into v_id;
  else
    update public.products set name = trim(p->>'name'), variant = trim(coalesce(p->>'variant','')),
        category = trim(coalesce(nullif(p->>'category',''),'General')), base_unit = trim(p->>'base_unit'),
        low_stock_threshold = coalesce((p->>'low_stock_threshold')::int, 0),
        favourite = coalesce((p->>'favourite')::boolean, false),
        -- Left out of the payload = keep the photo that is there.
        image_url = case when p ? 'image_url' then nullif(trim(coalesce(p->>'image_url','')),'') else image_url end,
        updated_at = now()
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
