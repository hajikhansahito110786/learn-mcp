-- 007: row-level security on every business table (book lessons 19.8 and 19.9).
--
-- ENABLE turns the policies on; FORCE applies them to the table's owner too. The policy is for
-- PUBLIC (every role), not only the connector.
--
-- What FORCE does not cover: a role with BYPASSRLS skips every policy, forced or not. On Neon
-- the default owner, neondb_owner, is a member of neon_superuser and has BYPASSRLS, so the
-- owner's seed and migration scripts are not bound by these policies and see every company's
-- rows. The real boundary is the connector role, stockroom_connector (migration 006), created
-- with NOBYPASSRLS: it is the only role the Worker connects as, and these policies bind it.
-- Treat the owner's connection string as a full-access key and keep it out of the Worker.
--
-- Why nullif: current_setting('app.tenant_id', true) returns null when the setting was never
-- created in this session. But on a pooled connection, once an earlier transaction has run
-- set_config('app.tenant_id', ..., true), the setting exists for the rest of the session and
-- reverts to an empty string, not null, when that transaction ends. Without nullif, a query with
-- no company set would compare org_id = ''. nullif turns '' back into null, so org_id = null is
-- never true and the query sees nothing: it fails closed either way.
-- The CHECK (org_id <> '') makes sure no row can ever carry an empty company.
--
-- USING decides which rows a query may see, update or delete; WITH CHECK decides which rows it
-- may insert or update to. They are identical, so a company can only write its own rows.

-- customers
alter table customers add constraint customers_org_id_not_empty check (org_id <> '');
alter table customers enable row level security;
alter table customers force row level security;
create policy tenant_isolation on customers
  for all to public
  using      (org_id = nullif(current_setting('app.tenant_id', true), ''))
  with check (org_id = nullif(current_setting('app.tenant_id', true), ''));

-- categories
alter table categories add constraint categories_org_id_not_empty check (org_id <> '');
alter table categories enable row level security;
alter table categories force row level security;
create policy tenant_isolation on categories
  for all to public
  using      (org_id = nullif(current_setting('app.tenant_id', true), ''))
  with check (org_id = nullif(current_setting('app.tenant_id', true), ''));

-- products
alter table products add constraint products_org_id_not_empty check (org_id <> '');
alter table products enable row level security;
alter table products force row level security;
create policy tenant_isolation on products
  for all to public
  using      (org_id = nullif(current_setting('app.tenant_id', true), ''))
  with check (org_id = nullif(current_setting('app.tenant_id', true), ''));

-- orders
alter table orders add constraint orders_org_id_not_empty check (org_id <> '');
alter table orders enable row level security;
alter table orders force row level security;
create policy tenant_isolation on orders
  for all to public
  using      (org_id = nullif(current_setting('app.tenant_id', true), ''))
  with check (org_id = nullif(current_setting('app.tenant_id', true), ''));

-- order_items
alter table order_items add constraint order_items_org_id_not_empty check (org_id <> '');
alter table order_items enable row level security;
alter table order_items force row level security;
create policy tenant_isolation on order_items
  for all to public
  using      (org_id = nullif(current_setting('app.tenant_id', true), ''))
  with check (org_id = nullif(current_setting('app.tenant_id', true), ''));
