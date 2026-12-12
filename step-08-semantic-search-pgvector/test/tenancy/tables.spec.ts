// Every table with an org_id column, straight at the database, as company A against company B.
//
// The tables come from the catalog, not from a hand-written list, so a table added by a later
// migration is covered the moment it exists. These queries have NO company filter of their own:
// they are what a tool with its WHERE clause removed would send, and row-level security alone must
// keep company B out. Every check runs in a transaction that is rolled back, so nothing is kept.
//
// Connects as stockroom_connector through CONNECTOR_DATABASE_URL, as test/rls.spec.ts does.
import { beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { ORG_A, ORG_B, ORG_EMPTY, asCompany, errorCodeOf, requireSeeded } from "./helpers";

type TenantTable = {
  schema: string;
  table: string;
  // Columns an INSERT may name: not generated, not GENERATED ALWAYS AS IDENTITY.
  columns: string[];
  reachable: boolean; // has the connector any of SELECT, INSERT, UPDATE, DELETE on it?
};

// Read the catalog without a company set: the catalog is not row-secured.
async function tenantTables(): Promise<TenantTable[]> {
  return asCompany(null, async (db) => {
    const rows = await db.query<{ schema: string; table: string; columns: string[]; reachable: boolean }>(`
      select n.nspname as schema, c.relname as "table",
             array(
               select a.attname from pg_attribute a
               where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
                 and a.attgenerated = '' and a.attidentity <> 'a'
               order by a.attnum
             )::text[] as columns,
             (has_table_privilege(current_user, c.oid, 'SELECT')
               or has_table_privilege(current_user, c.oid, 'INSERT')
               or has_table_privilege(current_user, c.oid, 'UPDATE')
               or has_table_privilege(current_user, c.oid, 'DELETE')) as reachable
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p')
        and n.nspname not in ('pg_catalog', 'information_schema')
        and n.nspname not like 'pg\\_%'
        and exists (
          select 1 from pg_attribute a
          where a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
        )
      order by n.nspname, c.relname`);
    return rows.rows;
  });
}

// Discovered in beforeAll; the tests below loop over it.
let tables: TenantTable[] = [];

beforeAll(async () => {
  await requireSeeded();
  tables = await tenantTables();
});

function name(db: pg.Client, t: TenantTable): string {
  return `${db.escapeIdentifier(t.schema)}.${db.escapeIdentifier(t.table)}`;
}

function reachableTables(): TenantTable[] {
  return tables.filter((t) => t.reachable);
}

// Runs check for every table and reports ALL failing tables at once, not just the first.
async function forEveryTable(check: (t: TenantTable) => Promise<string | null>): Promise<void> {
  expect(reachableTables().length, "no tables with org_id found: wrong database?").toBeGreaterThan(0);
  const problems: string[] = [];
  for (const t of reachableTables()) {
    const problem = await check(t);
    if (problem) problems.push(`${t.schema}.${t.table}: ${problem}`);
  }
  expect(problems).toEqual([]);
}

describe("every table with org_id keeps company B out of company A's transactions", () => {
  it("finds the business tables (never passes on an empty list)", () => {
    const names = reachableTables().map((t) => t.table);
    expect(names).toEqual(
      expect.arrayContaining([
        "categories", "customers", "order_items", "orders", "products", "policy_documents", "policy_passages",
      ]),
    );
  });

  it("has seeded rows for both companies in every table, so no check below is empty", async () => {
    await forEveryTable(async (t) => {
      const count = (org: string) =>
        asCompany(org, async (db) => (await db.query(`select 1 from ${name(db, t)} limit 1`)).rowCount ?? 0);
      if ((await count(ORG_A)) === 0) return "company A has no rows; add marker rows to scripts/seed-tenancy.mjs (policy rows: scripts/seed-policies.ts)";
      if ((await count(ORG_B)) === 0) return "company B has no rows; add marker rows to scripts/seed-tenancy.mjs";
      return null;
    });
  });

  it("select * with no WHERE returns only A's rows", async () => {
    await forEveryTable((t) =>
      asCompany(ORG_A, async (db) => {
        const rows = (await db.query<{ org_id: string }>(`select org_id from ${name(db, t)}`)).rows;
        const foreign = rows.filter((r) => r.org_id !== ORG_A).length;
        return foreign === 0 ? null : `${foreign} rows of another company visible to A`;
      }),
    );
  });

  it("select * with no company set returns nothing at all (fails closed)", async () => {
    await forEveryTable((t) =>
      asCompany(null, async (db) => {
        const n = (await db.query(`select 1 from ${name(db, t)}`)).rowCount ?? 0;
        return n === 0 ? null : `${n} rows visible with no company set`;
      }),
    );
  });

  it("a company with no rows sees no rows", async () => {
    await forEveryTable((t) =>
      asCompany(ORG_EMPTY, async (db) => {
        const n = (await db.query(`select 1 from ${name(db, t)}`)).rowCount ?? 0;
        return n === 0 ? null : `${n} rows visible to a company that has none`;
      }),
    );
  });

  it("update aimed at B changes 0 rows; update with no WHERE touches only A's rows", async () => {
    await forEveryTable((t) =>
      asCompany(ORG_A, async (db) => {
        const aimed = await db.query(`update ${name(db, t)} set org_id = org_id where org_id = $1`, [ORG_B]);
        if (aimed.rowCount !== 0) return `update aimed at B changed ${aimed.rowCount} rows`;
        const visible = (await db.query(`select 1 from ${name(db, t)}`)).rowCount;
        const all = await db.query(`update ${name(db, t)} set org_id = org_id`);
        return all.rowCount === visible ? null : `update with no WHERE changed ${all.rowCount} rows, A has ${visible}`;
      }),
    );
  });

  it("update that moves A's rows to B is refused", async () => {
    await forEveryTable(async (t) => {
      const code = await errorCodeOf(
        asCompany(ORG_A, (db) => db.query(`update ${name(db, t)} set org_id = $1`, [ORG_B])),
      );
      return code === "42501" ? null : `expected a row-level security refusal (42501), got ${code ?? "success"}`;
    });
  });

  it("delete aimed at B changes 0 rows", async () => {
    await forEveryTable((t) =>
      asCompany(ORG_A, async (db) => {
        const aimed = await db.query(`delete from ${name(db, t)} where org_id = $1`, [ORG_B]);
        if (aimed.rowCount !== 0) return `delete aimed at B removed ${aimed.rowCount} rows`;
        const notA = await db.query(`delete from ${name(db, t)} where org_id <> $1`, [ORG_A]);
        return notA.rowCount === 0 ? null : `delete of "not A" removed ${notA.rowCount} rows`;
      }),
    );
  });

  it("insert with B's org_id is refused", async () => {
    // Copies one of A's own rows with org_id swapped for B's, so the row is otherwise valid for
    // any table, including tables added later. Only the WITH CHECK policy should stop it.
    await forEveryTable(async (t) => {
      let copied = 0;
      const code = await errorCodeOf(
        asCompany(ORG_A, async (db) => {
          const cols = t.columns.map((c) => db.escapeIdentifier(c));
          const values = t.columns.map((c) => (c === "org_id" ? "$1::text" : db.escapeIdentifier(c)));
          const r = await db.query(
            `insert into ${name(db, t)} (${cols.join(", ")})
             select ${values.join(", ")} from ${name(db, t)} where org_id = $2 limit 1`,
            [ORG_B, ORG_A],
          );
          copied = r.rowCount ?? 0;
        }),
      );
      if (code === null && copied === 0) return "A has no row to copy; add marker rows to scripts/seed-tenancy.mjs";
      return code === "42501" ? null : `expected a row-level security refusal (42501), got ${code ?? "success"}`;
    });
  });
});

describe("tables the connector can't reach at all", () => {
  it("are listed so nobody mistakes them for covered", () => {
    // A table with org_id that the connector has no rights on can't leak through the Worker, but
    // it isn't tested above either. Today this list should be empty.
    expect(tables.filter((t) => !t.reachable).map((t) => `${t.schema}.${t.table}`)).toEqual([]);
  });
});
