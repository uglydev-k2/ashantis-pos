-- Shop till stock link. Runs in the WEBSITE's database; the website's own code does not change.
--
-- Everything lives in the schema "till_link", apart from one trigger on public.inventory that notes how much
-- the website itself has changed each stock line. Every 10 seconds the database sends those totals to the till
-- and sets on_hand to match the till's answer. The till's address and key are the only secrets it needs.
-- Installing does not start it. See docs/switch-on.md. Remove with website-db/uninstall.sql.

begin;
create extension if not exists http with schema extensions;
create extension if not exists pg_cron;

create schema till_link;
revoke all on schema till_link from public;

create table till_link.settings (
  only_row      boolean primary key default true check (only_row),
  url           text not null,
  secret_id     uuid not null,          -- the key itself is in Supabase Vault
  enabled       boolean not null default false,
  last_ok_at    timestamptz,
  last_error    text,
  last_error_at timestamptz,
  unmatched     jsonb not null default '[]'::jsonb
);

create table till_link.items (
  inventory_id uuid primary key references public.inventory(id) on delete cascade,
  epoch        uuid not null default gen_random_uuid(),
  own_total    integer not null default 0,  -- net change to (on_hand - reserved) made by the website itself
  version      bigint not null default 0,
  sold_twice   integer not null default 0
);

create function till_link.note_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_delta integer := (new.on_hand - new.reserved) - (old.on_hand - old.reserved);
begin
  if v_delta <> 0 and coalesce(current_setting('till_link.applying', true), '') <> 'on' then
    update till_link.items set own_total = own_total + v_delta, version = version + 1 where inventory_id = new.id;
  end if;
  return null;
end $$;
create trigger till_link_note_change after update of on_hand, reserved on public.inventory
  for each row execute function till_link.note_change();

-- Stock lines on sale. A product with one stock line uses the product's code; colours use their own.
create view till_link.live as
  select i.id as inventory_id, i.on_hand, i.reserved,
         case when count(*) over (partition by i.product_id) = 1 then p.sku else coalesce(v.sku, p.sku) end as code
    from public.inventory i join public.products p on p.id = i.product_id
    left join public.product_variants v on v.id = i.variant_id
   where p.is_active and p.archived_at is null and coalesce(v.is_active, true);

create function till_link.configure(p_url text, p_key text) returns text
language plpgsql set search_path = '' as $$
declare v_id uuid := (select secret_id from till_link.settings);
begin
  if v_id is null then
    v_id := vault.create_secret(trim(p_key), 'till_link_key', 'Key for the shop till');
    insert into till_link.settings(url, secret_id) values (rtrim(trim(p_url), '/'), v_id);
  else
    perform vault.update_secret(v_id, trim(p_key));
    update till_link.settings set url = rtrim(trim(p_url), '/');
  end if;
  return 'Saved. Now run: select * from till_link.preview();';
end $$;

create function till_link.call(p_body jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare s till_link.settings; r extensions.http_response;
begin
  select * into strict s from till_link.settings;
  perform extensions.http_set_curlopt('CURLOPT_TIMEOUT_MS', '8000');
  r := extensions.http(('POST', s.url || '/api/website/sync',
    array[extensions.http_header('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where id = s.secret_id))],
    'application/json', p_body::text)::extensions.http_request);
  if r.status <> 200 then raise exception 'till answered %: %', r.status, left(r.content, 200); end if;
  return r.content::jsonb;
end $$;

-- What starting the link would do. Changes nothing.
create function till_link.preview() returns table(code text, website_now integer, till_now integer, note text)
language plpgsql set search_path = '' as $$
declare v jsonb := till_link.call(jsonb_build_object('dry', true, 'items', (select jsonb_agg(jsonb_build_object(
  'ref', l.inventory_id, 'epoch', l.inventory_id, 'code', l.code, 'total', 0, 'version', 0)) from till_link.live l)));
begin
  return query select l.code, l.on_hand - l.reserved, (i->>'stock')::int,
      case when i is null then 'NOT LINKED: no single match in the till'
           when (i->>'stock')::int = 0 and l.on_hand > l.reserved then 'WILL SHOW SOLD OUT'
           when (i->>'stock')::int <> l.on_hand - l.reserved then 'will change' else 'same' end
      || case when l.reserved > 0 then format(' (%s held for orders)', l.reserved) else '' end
    from till_link.live l left join jsonb_array_elements(v->'items') i on (i->>'ref')::uuid = l.inventory_id
   order by (i is null) desc, l.code;
end $$;

create function till_link.sync() returns text
language plpgsql set search_path = '' as $$
declare v jsonb; r record; inv public.inventory; v_own integer; v_target integer; v_new integer; v_changed integer := 0;
begin
  if not coalesce((select enabled from till_link.settings), false) then return 'off'; end if;
  if not pg_try_advisory_xact_lock(7730001) then return 'already running'; end if;

  -- New stock lines are noted first and sent on the next run, so no order in between is missed.
  if exists (select 1 from till_link.live l where not exists (select 1 from till_link.items t where t.inventory_id = l.inventory_id)) then
    set local lock_timeout = '2s';
    lock table public.inventory in share row exclusive mode;
    insert into till_link.items(inventory_id) select l.inventory_id from till_link.live l on conflict do nothing;
    return 'new items noted';
  end if;

  begin
    v := till_link.call(jsonb_build_object('items', (
      select jsonb_agg(jsonb_build_object('ref', t.inventory_id, 'epoch', t.epoch, 'total', t.own_total, 'version', t.version,
        'code', coalesce(l.code, ''))) from till_link.items t left join till_link.live l using (inventory_id))));
  exception when others then
    update till_link.settings set last_error = sqlerrm, last_error_at = now();
    return 'error: ' || sqlerrm;
  end;

  perform set_config('till_link.applying', 'on', true);
  for r in select (i->>'ref')::uuid as id, (i->>'epoch')::uuid as epoch, (i->>'stock')::int as stock, (i->>'applied')::int as applied
             from jsonb_array_elements(v->'items') i loop
    -- A line busy with a checkout is left for the next run: the link never makes a customer wait.
    select * into inv from public.inventory where id = r.id for update skip locked;
    continue when not found;
    select own_total into v_own from till_link.items where inventory_id = r.id and epoch = r.epoch;
    continue when not found;
    v_target := r.stock - r.applied + v_own;       -- till stock, plus website changes the till has not applied yet
    v_new := inv.reserved + greatest(v_target, 0);
    if v_new <> inv.on_hand then
      update public.inventory set on_hand = v_new, updated_at = now() where id = r.id;
      insert into public.inventory_movements(inventory_id, delta_on_hand, delta_reserved, reason, source, on_hand_before, on_hand_after)
        values (r.id, v_new - inv.on_hand, 0, 'Shop till', 'pos_sync', inv.on_hand, v_new);
      v_changed := v_changed + 1;
    end if;
    update till_link.items set sold_twice = greatest(-v_target, 0) where inventory_id = r.id and sold_twice <> greatest(-v_target, 0);
  end loop;
  perform set_config('till_link.applying', '', true);
  update till_link.settings set last_ok_at = now(), last_error = null, last_error_at = null, unmatched = v->'unmatched';
  return format('ok, %s changed', v_changed);
end $$;

create function till_link.start() returns text
language plpgsql set search_path = '' as $$
begin
  if (select enabled from till_link.settings) then return 'Already on.'; end if;
  perform till_link.preview();                     -- stops here if the till cannot be reached
  delete from till_link.items;                     -- the till's figures become the starting point
  update till_link.settings set enabled = true, last_ok_at = null, last_error = null, last_error_at = null;
  perform cron.schedule('till-link', '10 seconds', 'select till_link.sync()');
  perform cron.schedule('till-link-tidy', '17 3 * * *',
    $q$delete from cron.job_run_details where command like '%till_link.sync%' and end_time < now() - interval '2 days'$q$);
  return 'On. Check with: select * from till_link.settings;';
end $$;

create function till_link.stop() returns text
language plpgsql set search_path = '' as $$
begin
  perform cron.unschedule(jobid) from cron.job where jobname in ('till-link', 'till-link-tidy');
  update till_link.settings set enabled = false;
  return 'Off. The website keeps its last figures and counts for itself again.';
end $$;

revoke execute on all functions in schema till_link from public;
commit;
