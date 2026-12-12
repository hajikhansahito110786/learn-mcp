// The dedicated tier, straight at the databases (TENANCY.md, the tenant router).
//
//   1. The router sends each tier to its own database: forTenant, the code every tool uses,
//      lands shared companies in the shared database and company D in stockroom_dedicated.
//   2. Each company's rows are only where they belong: company D has no rows in the shared
//      database, and the shared companies have none in the dedicated one.
//   3. Row-level security is forced in the dedicated database too (defence in depth): with no
//      company set, or as another company, nothing is visible, and writes that would put rows
//      under another company are refused.
//   4. Both databases have the same tables, columns and policies (the same migrations).
//
// Connects as stockroom_connector only: CONNECTOR_DATABASE_URL (shared),
// CONNECTOR_DATABASE_URL_DEDICATED (dedicated) and the HYPERDRIVE_DEDICATED binding. Every check
// runs in a transaction that is rolled back.
import { beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { forTenant, type TenantContext } from "../../src/tenant";
import {
  DEDICATED_DATABASE_NAME, MARK_D, ORG_A, ORG_B, ORG_D, ORG_EMPTY,
  asCompany, connectorEnv, errorCodeOf, requireSeeded, tenantFor, resetLocalAuth,
  type DatabaseName,
} from "./helpers";

type Table = { schema: string; table: string; columns: string[] };

// Every table with an org_id column that the connector can reach, from the catalog (so a table
// added by a later migration is covered the moment it exists).
async function tenantTables(database: DatabaseName): Promise<Table[]> {
  return asCompany(
    null,
    async (db) =>
      (await db.query<Table>(`
        select n.nspname as schema, c.relname as "table",
               array(
                 select a.attname from pg_attribute a
                 where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
                   and a.attgenerated = '' and a.attidentity <> 'a'
                 order by a.attnum
               )::text[] as columns
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p')
          and n.nspname not in ('pg_catalog', 'information_schema')
          and n.nspname not like 'pg\\_%'
          and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped)
          and (has_table_privilege(current_user, c.oid, 'SELECT')
               or has_table_privilege(current_user, c.oid, 'INSERT')
               or has_table_privilege(current_user, c.oid, 'UPDATE')
               or has_table_privilege(current_user, c.oid, 'DELETE'))
        order by n.nspname, c.relname`)).rows,
    database,
  );
}

function name(db: pg.Client, t: Table): string {
  return `${db.escapeIdentifier(t.schema)}.${db.escapeIdentifier(t.table)}`;
}

let sharedTables: Table[] = [];
let dedicatedTables: Table[] = [];

beforeAll(async () => {
  await requireSeeded();
  sharedTables = await tenantTables("shared");
  dedicatedTables = await tenantTables("dedicated");
});

// Runs check on every table of one database and reports ALL failing tables at once.
async function forEveryTable(tables: Table[], check: (t: Table) => Promise<string | null>): Promise<void> {
  expect(tables.length, "no tables with org_id found: wrong database?").toBeGreaterThan(0);
  const problems: string[] = [];
  for (const t of tables) {
    const problem = await check(t);
    if (problem) problems.push(`${t.schema}.${t.table}: ${problem}`);
  }
  expect(problems).toEqual([]);
}

// How many rows one database shows a given company (or no company), in one table.
function visible(database: DatabaseName, orgId: string | null, t: Table): Promise<number> {
  return asCompany(orgId, async (db) => (await db.query(`select 1 from ${name(db, t)}`)).rowCount ?? 0, database);
}

describe("the tenant router sends each tier to its own database", () => {
  // forTenant is the path every tool takes. Shared companies get the test env with HYPERDRIVE on
  // CONNECTOR_DATABASE_URL; company D goes through the real HYPERDRIVE_DEDICATED binding.
  async function landsIn(tenant: TenantContext) {
    return forTenant(connectorEnv(), tenant, async (db) =>
      (await db.query<{ db: string; who: string; tenant: string }>(
        "select current_database() as db, current_user as who, current_setting('app.tenant_id', true) as tenant",
      )).rows[0],
    );
  }

  it("shared-tier companies land in the shared database, as the connector, with their company set", async () => {
    await resetLocalAuth();
    for (const [user, org] of [["matrix-alice", ORG_A], ["matrix-carol", ORG_B]] as const) {
      const tenant = await tenantFor(user, org);
      expect(tenant.tier).toBe("shared");
      const where = await landsIn(tenant);
      expect(where.db).not.toBe(DEDICATED_DATABASE_NAME);
      expect(where).toMatchObject({ who: "stockroom_connector", tenant: org });
    }
  });

  it("the dedicated-tier company lands in stockroom_dedicated, as the connector, with its company set", async () => {
    await resetLocalAuth();
    const tenant = await tenantFor("matrix-erin", ORG_D);
    expect(tenant.tier).toBe("dedicated");
    expect(await landsIn(tenant)).toEqual({ db: DEDICATED_DATABASE_NAME, who: "stockroom_connector", tenant: ORG_D });
  });

  it("a person in a shared and a dedicated company lands in the database of the company their token names", async () => {
    await resetLocalAuth();
    expect((await landsIn(await tenantFor("matrix-dana", ORG_A))).db).not.toBe(DEDICATED_DATABASE_NAME);
    expect((await landsIn(await tenantFor("matrix-dana", ORG_D))).db).toBe(DEDICATED_DATABASE_NAME);
  });
});

describe("each company's rows are only in its own database", () => {
  it("both databases have the business tables (never passes on an empty list)", () => {
    for (const tables of [sharedTables, dedicatedTables]) {
      expect(tables.map((t) => t.table)).toEqual(
        expect.arrayContaining([
          "categories", "company_settings", "customers", "order_items", "orders",
          "policy_documents", "policy_passages", "products",
        ]),
      );
    }
  });

  it("company D has rows in every table of the dedicated database (so the checks below are not empty)", async () => {
    await forEveryTable(dedicatedTables, async (t) =>
      (await visible("dedicated", ORG_D, t)) > 0 ? null : "company D has no rows; run npm run seed:dedicated");
  });

  it("company D has NO rows in the shared database", async () => {
    await forEveryTable(sharedTables, async (t) => {
      const n = await visible("shared", ORG_D, t);
      return n === 0 ? null : `${n} rows of company D in the shared database`;
    });
  });

  it("the shared companies have NO rows in the dedicated database", async () => {
    await forEveryTable(dedicatedTables, async (t) => {
      for (const org of [ORG_A, ORG_B]) {
        const n = await visible("dedicated", org, t);
        if (n !== 0) return `${n} rows of ${org} in the dedicated database`;
      }
      return null;
    });
  });

  it("in the dedicated database, select * with no WHERE as D returns only D's rows, all marked", async () => {
    await forEveryTable(dedicatedTables, (t) =>
      asCompany(ORG_D, async (db) => {
        const rows = (await db.query<{ org_id: string }>(`select org_id from ${name(db, t)}`)).rows;
        const foreign = rows.filter((r) => r.org_id !== ORG_D).length;
        return foreign === 0 ? null : `${foreign} rows of another company visible to D`;
      }, "dedicated"),
    );
    const names = await asCompany(ORG_D, async (db) =>
      (await db.query<{ name: string }>("select name from customers")).rows.map((r) => r.name), "dedicated");
    expect(names.length).toBeGreaterThan(0);
    expect(names.every((n) => n.startsWith(MARK_D))).toBe(true);
  });
});

describe("row-level security is forced in the dedicated database too", () => {
  it("with no company set, nothing is visible (fails closed)", async () => {
    await forEveryTable(dedicatedTables, async (t) => {
      const n = await visible("dedicated", null, t);
      return n === 0 ? null : `${n} rows visible with no company set`;
    });
  });

  it("a company with no rows sees no rows", async () => {
    await forEveryTable(dedicatedTables, async (t) => {
      const n = await visible("dedicated", ORG_EMPTY, t);
      return n === 0 ? null : `${n} rows visible to a company that has none`;
    });
  });

  it("as another company, update and delete with no WHERE change nothing of D's", async () => {
    await forEveryTable(dedicatedTables, (t) =>
      asCompany(ORG_A, async (db) => {
        const updated = await db.query(`update ${name(db, t)} set org_id = org_id`);
        if (updated.rowCount !== 0) return `update as A changed ${updated.rowCount} rows`;
        const deleted = await db.query(`delete from ${name(db, t)}`);
        return deleted.rowCount === 0 ? null : `delete as A removed ${deleted.rowCount} rows`;
      }, "dedicated"),
    );
  });

  it("moving D's rows to another company is refused", async () => {
    await forEveryTable(dedicatedTables, async (t) => {
      const code = await errorCodeOf(
        asCompany(ORG_D, (db) => db.query(`update ${name(db, t)} set org_id = $1`, [ORG_A]), "dedicated"),
      );
      return code === "42501" ? null : `expected a row-level security refusal (42501), got ${code ?? "success"}`;
    });
  });

  it("inserting a row under another company's org_id is refused", async () => {
    // Copies one of D's own rows with org_id swapped for A's, so only WITH CHECK should stop it.
    await forEveryTable(dedicatedTables, async (t) => {
      let copied = 0;
      const code = await errorCodeOf(
        asCompany(ORG_D, async (db) => {
          const cols = t.columns.map((c) => db.escapeIdentifier(c));
          const values = t.columns.map((c) => (c === "org_id" ? "$1::text" : db.escapeIdentifier(c)));
          const r = await db.query(
            `insert into ${name(db, t)} (${cols.join(", ")})
             select ${values.join(", ")} from ${name(db, t)} where org_id = $2 limit 1`,
            [ORG_A, ORG_D],
          );
          copied = r.rowCount ?? 0;
        }, "dedicated"),
      );
      if (code === null && copied === 0) return "D has no row to copy; run npm run seed:dedicated";
      return code === "42501" ? null : `expected a row-level security refusal (42501), got ${code ?? "success"}`;
    });
  });
});

describe("both databases have the same schema (the same migrations)", () => {
  // Tables and columns in public and staging, and the row-level security flags and policies.
  // Read from the catalog, which the connector may read in both databases.
  async function shape(database: DatabaseName) {
    return asCompany(
      null,
      async (db) => ({
        columns: (await db.query<{ col: string }>(`
          select n.nspname || '.' || c.relname || '.' || a.attname || ':' || format_type(a.atttypid, a.atttypmod) as col
          from pg_attribute a
          join pg_class c on c.oid = a.attrelid
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname in ('public', 'staging') and c.relkind in ('r', 'p', 'v', 'm')
            and a.attnum > 0 and not a.attisdropped
          order by 1`)).rows.map((r) => r.col),
        security: (await db.query<{ t: string }>(`
          select n.nspname || '.' || c.relname || ' rls=' || c.relrowsecurity || ' force=' || c.relforcerowsecurity as t
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname in ('public', 'staging') and c.relkind in ('r', 'p')
          order by 1`)).rows.map((r) => r.t),
        policies: (await db.query<{ p: string }>(`
          select schemaname || '.' || tablename || ' ' || policyname || ' ' || cmd || ' ' ||
                 coalesce(qual, '') || ' | ' || coalesce(with_check, '') as p
          from pg_policies
          where schemaname in ('public', 'staging')
          order by 1`)).rows.map((r) => r.p),
      }),
      database,
    );
  }

  it("has the same tables, columns, RLS flags and policies in the shared and dedicated databases", async () => {
    const shared = await shape("shared");
    const dedicated = await shape("dedicated");
    expect(shared.columns.length, "no columns read: wrong database?").toBeGreaterThan(0);
    expect(shared.policies.length, "no policies read: wrong database?").toBeGreaterThan(0);
    expect(dedicated).toEqual(shared);
  });
});
