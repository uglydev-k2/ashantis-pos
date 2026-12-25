-- Removes the shop till stock link. Stock figures stay as they are. The http and pg_cron extensions are left in place.
begin;
select till_link.stop();
delete from vault.secrets where id = (select secret_id from till_link.settings);
drop trigger till_link_note_change on public.inventory;
drop schema till_link cascade;
commit;
