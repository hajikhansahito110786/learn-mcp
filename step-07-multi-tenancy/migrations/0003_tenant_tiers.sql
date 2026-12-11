-- 0003: tiers are now "shared" or "dedicated", every company must have one, and the tier alone
-- picks the database (step 7, phase 4; TENANCY.md).
--
-- What changes, and why:
--   1. tier is 'shared' | 'dedicated' (the old 'enterprise' is renamed 'dedicated'). The tenant
--      router in src/tenant.ts maps shared -> HYPERDRIVE and dedicated -> HYPERDRIVE_DEDICATED.
--   2. db_binding is dropped. It repeated the tier; the binding is chosen in code from a fixed
--      map, so no row can name an arbitrary binding.
--   3. tier has NO default. The Worker now refuses a company with no tenant row (fail closed,
--      never "assume shared"), so every company gets an explicit row:
--        - existing companies without one get 'shared' (the backfill at the end);
--        - new personal companies get 'shared' at sign-up (src/auth.ts).
--
-- SQLite can't change a CHECK constraint or drop a column with a constraint on it in place, so
-- the table is rebuilt: create the new shape, copy the rows, drop the old table, rename.
-- Nothing references "tenant", so dropping it breaks no foreign key.
--
-- Run it ONCE. It is written to be pasted into the D1 Console as one block, and it is also
-- applied automatically to the local test D1 by test/apply-migrations.ts.

create table "tenant_new" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null check ("tier" in ('shared', 'dedicated')),
  "createdAt" date not null default CURRENT_TIMESTAMP
);

insert into "tenant_new" ("org_id", "tier", "createdAt")
  select "org_id",
         case "tier" when 'enterprise' then 'dedicated' else "tier" end,
         "createdAt"
    from "tenant";

drop table "tenant";

alter table "tenant_new" rename to "tenant";

-- Backfill: every company that has no row yet is on the shared tier.
insert into "tenant" ("org_id", "tier")
  select o."id", 'shared'
    from "organization" o
   where not exists (select 1 from "tenant" t where t."org_id" = o."id");
