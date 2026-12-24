-- Server-side access for the service role (the secret key used only by /api/staff and the demo seed).
-- Local Supabase grants this by default; hosted projects created without "grant API access to new
-- tables automatically" do not, which broke adding staff and seeding there.
-- anon and authenticated are unchanged: they still read through RLS and write only through functions.

grant usage on schema public to service_role;
grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;

alter default privileges in schema public grant select, insert, update, delete on tables to service_role;
alter default privileges in schema public grant usage, select on sequences to service_role;
