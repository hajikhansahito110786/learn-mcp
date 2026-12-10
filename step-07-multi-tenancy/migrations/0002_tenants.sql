-- 0002: which isolation tier each company is on (step 7, TENANCY.md).
--
-- This is a D1 table, beside Better Auth's organization and member tables, even though the
-- bootcamp keeps D1 for auth data only. The reason, recorded in TENANCY.md: the tier decides
-- WHICH business database a request goes to, so it can't live inside one of those databases,
-- and keeping it here lets one D1 query check membership, role and tier together.
--
-- A company with no row is on the shared tier (shared tables with row-level security).
-- db_binding names the Hyperdrive binding of an enterprise company's dedicated database. The
-- Worker still checks it against a fixed list in code (phase 4), so a bad row can't send a
-- company's queries to an arbitrary binding.
-- Deleting a company (organization row) deletes its tenant row too.

create table "tenant" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'enterprise')),
  "db_binding" text,
  "createdAt" date not null default CURRENT_TIMESTAMP,
  check (
    ("tier" = 'shared' and "db_binding" is null)
    or ("tier" = 'enterprise' and "db_binding" is not null and length("db_binding") between 1 and 64)
  )
);
