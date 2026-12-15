// Checks that the database itself keeps companies apart, connected as the connector role the
// Worker uses (book lessons 19.8 to 19.10). These read the catalog only: they change no data.
//
// Every check runs against EVERY tenant database: the shared one (CONNECTOR_DATABASE_URL) and the
// dedicated one, stockroom_dedicated (CONNECTOR_DATABASE_URL_DEDICATED). The dedicated database
// holds one company's rows, but it keeps the same role, grants and forced row-level security
// (defence in depth): a bug that ever put a second company there must still not cross the line.
// If a variable is missing, every test for it FAILS rather than skips: a security check that
// quietly skips is a check that never runs.
import { env } from "cloudflare:workers";
import pg from "pg";
import { describe, it, expect } from "vitest";

// Sorted by name: the TRUNCATE check compares this list with the catalog's, in order.
// policy_documents and policy_passages since step 8 (migration 009).
const BUSINESS_TABLES = [
  "categories", "company_settings", "customers", "order_items", "orders",
  "policy_documents", "policy_passages", "products",
];

const DEDICATED_DATABASE_NAME = "stockroom_dedicated";
const DATABASES = [
  { label: "shared", variable: "CONNECTOR_DATABASE_URL" },
  { label: "dedicated", variable: "CONNECTOR_DATABASE_URL_DEDICATED" },
] as const;

function connectorUrl(variable: string): string {
  // Secret names appear in the generated Env type only after `wrangler types`,
  // so read the value by name instead of depending on that file.
  const url = (env as unknown as Record<string, unknown>)[variable];
  if (typeof url !== "string" || url === "") {
    throw new Error(`${variable} is missing. Export the stockroom_connector connection string for it.`);
  }
  return url;
}

for (const database of DATABASES) {
  // One client per query: in the Workers runtime a socket opened in one test can't be reused
  // in another, so each check opens and closes its own connection.
  async function query<T extends pg.QueryResultRow>(sql: string): Promise<T[]> {
    const client = new pg.Client({ connectionString: connectorUrl(database.variable) });
    await client.connect();
    try {
      return (await client.query<T>(sql)).rows;
    } finally {
      await client.end();
    }
  }

  describe(`row-level security in the ${database.label} database, as the connector role`, () => {
    it("is the database it should be", async () => {
      const [{ db }] = await query<{ db: string }>("select current_database() as db");
      if (database.label === "dedicated") expect(db).toBe(DEDICATED_DATABASE_NAME);
      else expect(db).not.toBe(DEDICATED_DATABASE_NAME);
    });

    it("connects as stockroom_connector, which has no BYPASSRLS", async () => {
      const rows = await query<{ who: string; rolbypassrls: boolean }>(
        "select current_user as who, rolbypassrls from pg_roles where rolname = current_user",
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].who).toBe("stockroom_connector");
      expect(rows[0].rolbypassrls).toBe(false);
    });

    it("forces RLS, with at least one policy, on every public table that has org_id", async () => {
      const rows = await query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        policies: number;
      }>(`
        select c.relname, c.relrowsecurity, c.relforcerowsecurity,
               (select count(*) from pg_policy p where p.polrelid = c.oid)::int as policies
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relkind in ('r', 'p')
          and exists (
            select 1 from pg_attribute a
            where a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
          )
        order by c.relname
      `);

      // Guard against passing on an empty list (for example, the wrong database).
      expect(rows.map((r) => r.relname)).toEqual(expect.arrayContaining(BUSINESS_TABLES));

      // Every table with org_id, including any added later, must be protected.
      const unprotected = rows
        .filter((r) => !r.relrowsecurity || !r.relforcerowsecurity || r.policies < 1)
        .map((r) => r.relname);
      expect(unprotected).toEqual([]);
    });

    it("gives neither the connector nor the owner TRUNCATE on a business table", async () => {
      // RLS does not apply to TRUNCATE, so having the right at all would empty every company.
      const rows = await query<{ relname: string; connector: boolean; owner: boolean }>(`
        select c.relname,
               has_table_privilege(current_user, c.oid, 'TRUNCATE') as connector,
               has_table_privilege(c.relowner,   c.oid, 'TRUNCATE') as owner
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relname in (${BUSINESS_TABLES.map((t) => `'${t}'`).join(", ")})
        order by c.relname
      `);
      expect(rows.map((r) => r.relname)).toEqual(BUSINESS_TABLES);
      expect(rows.filter((r) => r.connector).map((r) => r.relname)).toEqual([]);
      expect(rows.filter((r) => r.owner).map((r) => r.relname)).toEqual([]);
    });

    it("has no SECURITY DEFINER function and no view that skips the caller's policies", async () => {
      // A SECURITY DEFINER function runs as its owner, and a view without security_invoker reads
      // its tables as the view's owner: either can hand the connector rows RLS would hide.
      const definers = await query<{ proname: string }>(`
        select p.proname
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.prosecdef
      `);
      expect(definers.map((r) => r.proname)).toEqual([]);

      // Materialized views are included: they can't be security_invoker, and RLS never
      // applies to their stored rows.
      const views = await query<{ relname: string }>(`
        select c.relname
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relkind in ('v', 'm')
          and not exists (
            select 1 from unnest(coalesce(c.reloptions, '{}'::text[])) as o(opt)
            where lower(o.opt) in ('security_invoker=true', 'security_invoker=on', 'security_invoker=1')
          )
      `);
      expect(views.map((r) => r.relname)).toEqual([]);
    });
  });
}
