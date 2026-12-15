-- 006: the connector role, the least-privilege role the Worker connects as.
--
-- The owner role (the one running this migration) keeps the schema. The connector can read and
-- write business rows, but cannot change the schema, create roles or skip row-level security.
--
-- Why SQL and not the Neon console: a role made in the console or API joins neon_superuser and
-- gets BYPASSRLS, which skips every policy. A role made here gets only what is granted below.
--
-- No password here on purpose: this file is committed. Set it by hand with psql, as the owner:
--   \password stockroom_connector

-- Create the role only if it is missing, so this file is safe to run once on each Neon branch.
-- NOINHERIT: the connector never picks up rights from a role it might later be made a member of.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'stockroom_connector') then
    create role stockroom_connector
      login nosuperuser nocreatedb nocreaterole nobypassrls noinherit;
  end if;
end
$$;

-- CONNECT on this database. format(%I) quotes the name, so nothing is hard-coded per branch.
do $$
begin
  execute format('grant connect on database %I to stockroom_connector', current_database());
end
$$;

grant usage on schema public, staging to stockroom_connector;

-- Business tables: rows only. No TRUNCATE, REFERENCES, TRIGGER or DDL.
grant select, insert, update, delete
  on customers, categories, products, orders, order_items
  to stockroom_connector;

-- The step 5 flat table stays readable for the anomaly demo. Nothing else in staging,
-- and nothing at all on schema_migrations.
grant select on staging.flat_sales to stockroom_connector;

-- Row-level security does not apply to TRUNCATE, so no role the server or a script uses may run it
-- on a business table: not PUBLIC, and not the owner either.
revoke truncate
  on customers, categories, products, orders, order_items
  from public, current_user;

-- Nobody but the owner may create objects in public (already the default from Postgres 15;
-- stated here so it holds on any branch).
revoke create on schema public from public;
