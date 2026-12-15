-- 008: per-company settings (step 7, phase 3).
--
-- One row per company: the currency its amounts are shown in, the month its fiscal year starts,
-- and the order total above which a sale counts as "large". A company with no row uses the
-- defaults in src/settings.ts until an admin saves a change.
--
-- Business data, so it lives in Neon under the same rules as every other business table:
--   - org_id is the primary key: one row per company, and the company is in the key.
--   - CHECK (org_id <> '') so no row can carry an empty company.
--   - row-level security ENABLED and FORCED, with the same tenant_isolation policy as 007,
--     including nullif(..., '') so a pooled connection with no company set sees nothing.
--   - the connector gets rows only (SELECT, INSERT, UPDATE, DELETE), never TRUNCATE, which
--     row-level security does not cover.
--
-- The Worker caches each company's row in Workers KV under org:<orgId>:settings
-- (src/settings.ts). Neon stays the source of truth; an update writes here first and then
-- clears that one KV entry.

create table company_settings (
  org_id                  text          not null primary key,
  currency                char(3)       not null default 'USD',
  fiscal_year_start_month smallint      not null default 1,
  sales_threshold         numeric(14,2) not null default 0,
  updated_by              text,
  updated_at              timestamptz   not null default now(),
  constraint company_settings_org_id_not_empty check (org_id <> ''),
  constraint company_settings_currency_iso check (currency ~ '^[A-Z]{3}$'),
  constraint company_settings_month_range check (fiscal_year_start_month between 1 and 12),
  constraint company_settings_threshold_range check (sales_threshold >= 0)
);

alter table company_settings enable row level security;
alter table company_settings force row level security;
create policy tenant_isolation on company_settings
  for all to public
  using      (org_id = nullif(current_setting('app.tenant_id', true), ''))
  with check (org_id = nullif(current_setting('app.tenant_id', true), ''));

grant select, insert, update, delete on company_settings to stockroom_connector;

-- Row-level security does not apply to TRUNCATE: nobody the server or a script uses may run it,
-- not PUBLIC and not the owner either (the same rule as 006 for the other business tables).
revoke truncate on company_settings from public, current_user;
