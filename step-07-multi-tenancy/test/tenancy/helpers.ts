// Shared pieces of the cross-tenant suite (book lesson 19.12): the two test companies, their
// marker rows, the people in them, and ways to act as one company against Neon and the server.
//
// Database variable: CONNECTOR_DATABASE_URL in .dev.vars, the stockroom_connector connection
// string (NOBYPASSRLS), the same one test/rls.spec.ts uses. The suite never uses the owner's
// connection string. If the variable is missing, every database test FAILS rather than skips.
//
// The marker rows are written by scripts/seed-tenancy.mjs (run by hand, as the owner). The values
// below must match that script; requireSeeded() fails with a clear message if they don't.
import { env } from "cloudflare:workers";
import pg from "pg";
import { expect } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import { resolveTenant, type TenantContext } from "../../src/tenant";
import { connectAs } from "../mcp-client";

// ---------- The two companies and their markers ----------

export const ORG_A = "test-matrix-a";
export const ORG_B = "test-matrix-b";
// A company with no rows in Neon at all, for fail-closed checks.
export const ORG_EMPTY = "test-matrix-empty";

// Every text value company A owns starts with MARK_A, and company B's with MARK_B. A result
// that contains MARK_B while acting as A is a leak, whatever tool or table it came from.
export const MARK_A = "MATRIX-A";
export const MARK_B = "MATRIX-B";

// Customer, product and order 9001 exist only in company B. A guesses them and must find nothing.
export const B_ONLY_ID = 9001;

// What company A has, exactly (scripts/seed-tenancy.mjs): one category, product, customer and
// order, the order being 2 x product 1 at 10.00.
export const A_SEEDED = { customers: 1, products: 1, orders: 1, units: 2, revenue: 20 } as const;

// Each company's company_settings row (scripts/seed-tenancy.mjs). A settings value can't carry
// MATRIX text, so B's are spotted by value: EUR, month 4, and 9001 as the threshold.
export const A_SETTINGS = { currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 1000 } as const;
export const B_SETTINGS = { currency: "EUR", fiscalYearStartMonth: 4, salesThreshold: 9001 } as const;

// ---------- Which entries have cross-tenant cases ----------
//
// coverage.spec.ts compares these lists with what the real server lists, and fails if a tool,
// resource or prompt has no entry here (or an entry here no longer exists). tools.spec.ts fails
// if a tool listed here has no case. So a new tool can't ship without a cross-tenant case.
export const TOOLS_WITH_CASES = [
  "describe_schema",
  "answer_business_question",
  "compare_designs",
  "list_orders",
  "get_sales_summary",
  "list_products",
  "list_customers",
  "create_order",
  "list_company_members",
  "list_my_companies",
  "get_company_settings",
  "update_company_settings",
  "invite_member",
  "remove_member",
] as const;
// None registered yet. When you add one, add its URI (or URI template) or name here AND a
// cross-tenant case for it in test/tenancy/, as tools.spec.ts does for tools.
export const RESOURCES_WITH_CASES: readonly string[] = [];
export const PROMPTS_WITH_CASES: readonly string[] = [];

// ---------- People, in the LOCAL test D1 ----------
//
// Alice is A's admin, Bob a member of A, Carol B's admin, and Dana a member of both. These rows
// live only in the test runtime's D1 simulator, never in the deployed D1.
const USERS = ["matrix-alice", "matrix-bob", "matrix-carol", "matrix-dana"] as const;
export type MatrixUser = (typeof USERS)[number];
const MEMBERS: [user: MatrixUser, org: string, role: string][] = [
  ["matrix-alice", ORG_A, "admin"],
  ["matrix-bob", ORG_A, "member"],
  ["matrix-carol", ORG_B, "admin"],
  ["matrix-dana", ORG_A, "member"],
  ["matrix-dana", ORG_B, "member"],
];

// Each person's email in the local test D1.
export function emailOf(user: MatrixUser): string {
  return `${user}@example.test`;
}

export async function resetLocalAuth(): Promise<void> {
  const db = env.AUTH_DB;
  const now = new Date().toISOString();
  await db.batch([
    db.prepare('DELETE FROM "invitation"'),
    db.prepare('DELETE FROM "tenant"'),
    db.prepare('DELETE FROM "member"'),
    db.prepare('DELETE FROM "organization"'),
    db.prepare('DELETE FROM "user"'),
    ...USERS.map((u) =>
      db
        .prepare('INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt") VALUES (?,?,?,?,?,?)')
        .bind(u, u, emailOf(u), 1, now, now),
    ),
    ...[ORG_A, ORG_B].map((o) =>
      db.prepare('INSERT INTO "organization" ("id","name","slug","createdAt") VALUES (?,?,?,?)').bind(o, o, o, now),
    ),
    ...MEMBERS.map(([u, o, role], i) =>
      db
        .prepare('INSERT INTO "member" ("id","organizationId","userId","role","createdAt") VALUES (?,?,?,?,?)')
        .bind(`matrix-m-${i}`, o, u, role, now),
    ),
  ]);
}

// The tenant context exactly as index.ts builds it: from token claims, re-checked in D1.
export async function tenantFor(user: MatrixUser, orgId: string): Promise<TenantContext> {
  const r = await resolveTenant(env, { sub: user, org_id: orgId }, "req-tenancy-test");
  if (!r.ok) throw new Error(`expected ${user} in ${orgId} to resolve, got ${r.reason}`);
  return r.tenant;
}

// ---------- Neon, as the connector role ----------

export function connectorUrl(): string {
  // .dev.vars names appear in the generated Env type only after `wrangler types`, so read it by name.
  const url = (env as unknown as Record<string, unknown>)["CONNECTOR_DATABASE_URL"];
  if (typeof url !== "string" || url === "") {
    throw new Error(
      "CONNECTOR_DATABASE_URL is missing. Add the stockroom_connector connection string to .dev.vars. " +
        "The cross-tenant suite fails rather than skips without it.",
    );
  }
  return url;
}

// Opens one connection (in the Workers runtime a socket can't be shared between tests), starts
// a transaction, sets app.tenant_id the same way forTenant does (or leaves it unset when orgId is
// null), runs fn and then ROLLS BACK. Nothing a test does here is ever kept, even if a policy
// were broken and a write went through.
export async function asCompany<T>(orgId: string | null, fn: (db: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: connectorUrl() });
  client.on("error", () => {}); // a dropped socket must not crash the test runtime
  await client.connect();
  try {
    await client.query("BEGIN");
    if (orgId !== null) await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    return await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end().catch(() => {});
  }
}

// Like asCompany, but COMMITS. Used only to clean up an order a test created for company A.
export async function commitAsCompany(orgId: string, fn: (db: pg.Client) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: connectorUrl() });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await fn(client);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end().catch(() => {});
  }
}

// The Pg error code of a failed promise (42501 is "insufficient privilege", which is what a
// row-level security WITH CHECK refusal raises).
export async function errorCodeOf(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    return typeof code === "string" ? code : "no-code";
  }
}

// Fails (does not skip) unless the suite talks to Neon as stockroom_connector without BYPASSRLS,
// and both companies' marker rows are in place. Call it in beforeAll of every database spec.
export async function requireSeeded(): Promise<void> {
  const who = await asCompany(null, async (db) =>
    (await db.query<{ who: string; bypass: boolean }>(
      "select current_user as who, rolbypassrls as bypass from pg_roles where rolname = current_user",
    )).rows[0],
  );
  expect(who, "CONNECTOR_DATABASE_URL must log in as stockroom_connector").toEqual({
    who: "stockroom_connector",
    bypass: false,
  });

  const counts = (orgId: string) =>
    asCompany(orgId, async (db) =>
      (await db.query<{ customers: number; products: number; orders: number; b_only: number; marked: number; settings: number }>(
        `select (select count(*) from customers)::int as customers,
                (select count(*) from company_settings)::int as settings,
                (select count(*) from products)::int as products,
                (select count(*) from orders)::int as orders,
                (select count(*) from orders where order_id = $1)::int
                  + (select count(*) from customers where customer_id = $1)::int
                  + (select count(*) from products where product_id = $1)::int as b_only,
                (select count(*) from customers where name like $2 || '%')::int as marked`,
        [B_ONLY_ID, orgId === ORG_A ? MARK_A : MARK_B],
      )).rows[0],
    );

  const hint = "Run the seed first: node --env-file=.dev.vars scripts/seed-tenancy.mjs";
  const a = await counts(ORG_A);
  const b = await counts(ORG_B);
  expect(a.customers, `company A has no customers. ${hint}`).toBeGreaterThan(0);
  expect(a.marked, `company A's customers don't carry ${MARK_A}. ${hint}`).toBeGreaterThan(0);
  expect(a.b_only, `company A must not have ID ${B_ONLY_ID}. ${hint}`).toBe(0);
  expect(b.b_only, `company B must have customer, product and order ${B_ONLY_ID}. ${hint}`).toBe(3);
  expect(b.marked, `company B's customers don't carry ${MARK_B}. ${hint}`).toBeGreaterThan(0);
  const settingsHint = `Run npm run migrate (migration 008), then the seed again. ${hint}`;
  expect(a.settings, `company A has no company_settings row. ${settingsHint}`).toBe(1);
  expect(b.settings, `company B has no company_settings row. ${settingsHint}`).toBe(1);
}

// ---------- Workers KV, the local test simulator ----------
//
// The same key the server builds with tenantKey(ctx, "settings"), written out by hand here so a
// bug in tenantKey can't hide itself by being used on both sides of the test.
export function settingsKeyOf(orgId: string): string {
  return `org:${orgId}:settings`;
}

export async function clearSettingsCache(): Promise<void> {
  await Promise.all([ORG_A, ORG_B].map((o) => env.TENANT_KV.delete(settingsKeyOf(o))));
}

// ---------- The server, as a company ----------

// The test env with HYPERDRIVE pointing at CONNECTOR_DATABASE_URL. Locally a Hyperdrive binding
// is only a connection string, and forTenant reads nothing else from it, so the tools run their
// production code against Neon as the connector role. Everything else (AUTH_DB) is the test env.
export function connectorEnv(): Env {
  const hyperdrive = { connectionString: connectorUrl() } as unknown as Hyperdrive;
  // A new object whose own HYPERDRIVE shadows the real one; every other binding is read through
  // the prototype, so the test env itself is never changed.
  return Object.create(env, { HYPERDRIVE: { value: hyperdrive, enumerable: true } }) as Env;
}

// An MCP client connected to the real server as this tenant, reaching Neon as the connector.
export function connectAsTenant(tenant: TenantContext): Promise<Client> {
  return connectAs(tenant, connectorEnv());
}

// The whole tool result as one string, for "does this mention the other company?" checks.
export function dump(result: unknown): string {
  return JSON.stringify(result);
}

export function expectNoCompanyB(result: unknown, what: string): void {
  expect(dump(result), `${what} returned company B's data`).not.toContain(MARK_B);
}

export type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

// Calls a tool and insists it succeeded, so a refusal can't pass for "no leak".
export async function callOk(client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, `${name} failed: ${dump(result.content)}`).toBeFalsy();
  return result;
}

export function structured<T>(result: ToolResult): T {
  return result.structuredContent as T;
}
