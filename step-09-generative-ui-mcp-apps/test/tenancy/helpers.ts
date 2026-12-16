// Shared pieces of the cross-tenant suite (book lesson 19.12): the two test companies, their
// marker rows, the people in them, and ways to act as one company against Neon and the server.
//
// Three companies: A and B on the shared tier (shared database, row-level security), and D on
// the dedicated tier (its own database, stockroom_dedicated, behind the tenant router).
//
// Database variables, all stockroom_connector (NOBYPASSRLS); the suite never uses an owner's
// connection string. If one is missing, every database test FAILS rather than skips:
//   - CONNECTOR_DATABASE_URL: the shared database, for direct checks and for the tools of the
//     shared companies (connectorEnv shadows the HYPERDRIVE binding with it, as before);
//   - CONNECTOR_DATABASE_URL_DEDICATED: the dedicated database, for direct checks;
//   - CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED: read by Wrangler into
//     the real HYPERDRIVE_DEDICATED binding, which the tools of company D use unchanged, so the
//     router's dedicated path runs exactly as in production.
//
// The marker rows are written by scripts/seed-tenancy.mjs (A and B, shared database) and
// scripts/seed-dedicated.ts (D, dedicated database), run by hand as the owner. The values below
// must match those scripts; requireSeeded() fails with a clear message if they don't.
import { env } from "cloudflare:workers";
import pg from "pg";
import { expect } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import { resolveTenant, type TenantContext } from "../../src/tenant";
import { connectAs } from "../mcp-client";
// The policy texts and product descriptions the seeds write (one source, so they can't drift).
export { MATRIX_POLICIES } from "../../scripts/seed-policies.ts";

// ---------- The two companies and their markers ----------

export const ORG_A = "test-matrix-a";
export const ORG_B = "test-matrix-b";
// The dedicated-tier company: its rows live only in the dedicated database.
export const ORG_D = "test-matrix-d";
// A company with no rows in Neon at all, for fail-closed checks.
export const ORG_EMPTY = "test-matrix-empty";

// Every text value company A owns starts with MARK_A, and company B's with MARK_B. A result
// that contains MARK_B while acting as A is a leak, whatever tool or table it came from.
export const MARK_A = "MATRIX-A";
export const MARK_B = "MATRIX-B";
export const MARK_D = "MATRIX-D";

// Customer, product and order 9001 exist only in company B. A guesses them and must find nothing.
export const B_ONLY_ID = 9001;
// Customer, product and order 9002 exist only in company D (dedicated database).
export const D_ONLY_ID = 9002;

// Which database each test company's rows live in, and the dedicated database's name.
export type DatabaseName = "shared" | "dedicated";
export const DEDICATED_DATABASE_NAME = "stockroom_dedicated";
export function databaseOf(orgId: string): DatabaseName {
  return orgId === ORG_D ? "dedicated" : "shared";
}

// What company A has, exactly (scripts/seed-tenancy.mjs): one category, product, customer and
// order, the order being 2 x product 1 at 10.00.
export const A_SEEDED = { customers: 1, products: 1, orders: 1, units: 2, revenue: 20 } as const;
// What company D has (scripts/seed-dedicated.ts): orders 1 (4 x product 1 at 30.00) and 9002
// (1 x product 9002 at 40.00).
export const D_SEEDED = { customers: 2, products: 2, orders: 2, units: 5, revenue: 160 } as const;

// Each company's company_settings row (scripts/seed-tenancy.mjs). A settings value can't carry
// MATRIX text, so B's are spotted by value: EUR, month 4, and 9001 as the threshold.
export const A_SETTINGS = { currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 1000 } as const;
export const B_SETTINGS = { currency: "EUR", fiscalYearStartMonth: 4, salesThreshold: 9001 } as const;
export const D_SETTINGS = { currency: "GBP", fiscalYearStartMonth: 10, salesThreshold: 9002 } as const;

// Step 8: each company's policy passages and described products (scripts/seed-policies.ts), all
// embedded with the test embedder. B and D also have a "secret-pricing" document A doesn't have.
export const POLICY_SEEDED = {
  [ORG_A]: { passages: 2, describedProducts: 1 },
  [ORG_B]: { passages: 3, describedProducts: 2 },
  [ORG_D]: { passages: 3, describedProducts: 2 },
} as const;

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
  "open_order_form",
  "create_order",
  "list_company_members",
  "list_my_companies",
  "get_company_settings",
  "update_company_settings",
  "invite_member",
  "remove_member",
  "search_sales_policy",
  "find_products",
  "add_policy_document",
] as const;
// When you add a resource or prompt, add its URI (or URI template) or name here AND a
// cross-tenant case for it in test/tenancy/, as tools.spec.ts does for tools. The step 9
// widgets' ui:// resources have theirs in resources.spec.ts.
export const RESOURCES_WITH_CASES: readonly string[] = [
  "ui://stockroom/orders-table.v1.html",
  "ui://stockroom/sales-chart.v1.html",
  "ui://stockroom/order-form.v1.html",
];
export const PROMPTS_WITH_CASES: readonly string[] = [];

// ---------- People, in the LOCAL test D1 ----------
//
// Alice is A's admin, Bob a member of A, Carol B's admin, Erin D's admin, Frank a member of D,
// and Dana a member of all three. These rows live only in the test runtime's D1 simulator,
// never in the deployed D1.
const USERS = ["matrix-alice", "matrix-bob", "matrix-carol", "matrix-dana", "matrix-erin", "matrix-frank"] as const;
export type MatrixUser = (typeof USERS)[number];
const MEMBERS: [user: MatrixUser, org: string, role: string][] = [
  ["matrix-alice", ORG_A, "admin"],
  ["matrix-bob", ORG_A, "member"],
  ["matrix-carol", ORG_B, "admin"],
  ["matrix-dana", ORG_A, "member"],
  ["matrix-dana", ORG_B, "member"],
  ["matrix-erin", ORG_D, "admin"],
  ["matrix-frank", ORG_D, "member"],
  ["matrix-dana", ORG_D, "member"],
];
// Every company needs an explicit tier (migration 0003); D is the dedicated one.
const TIERS: [org: string, tier: "shared" | "dedicated"][] = [
  [ORG_A, "shared"],
  [ORG_B, "shared"],
  [ORG_D, "dedicated"],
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
    ...TIERS.map(([o]) =>
      db.prepare('INSERT INTO "organization" ("id","name","slug","createdAt") VALUES (?,?,?,?)').bind(o, o, o, now),
    ),
    ...TIERS.map(([o, tier]) => db.prepare('INSERT INTO "tenant" ("org_id","tier") VALUES (?,?)').bind(o, tier)),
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

const CONNECTOR_VARIABLE: Record<DatabaseName, string> = {
  shared: "CONNECTOR_DATABASE_URL",
  dedicated: "CONNECTOR_DATABASE_URL_DEDICATED",
};

export function connectorUrl(database: DatabaseName = "shared"): string {
  // Secret names appear in the generated Env type only after `wrangler types`, so read it by name.
  const name = CONNECTOR_VARIABLE[database];
  const url = (env as unknown as Record<string, unknown>)[name];
  if (typeof url !== "string" || url === "") {
    throw new Error(
      `${name} is missing. Export the stockroom_connector connection string for the ${database} database. ` +
        "The cross-tenant suite fails rather than skips without it.",
    );
  }
  return url;
}

// The connection string of the real HYPERDRIVE_DEDICATED binding, which Wrangler fills from
// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED. Company D's tools use it.
export function dedicatedBindingUrl(): string {
  const url = (env as unknown as { HYPERDRIVE_DEDICATED?: { connectionString?: unknown } }).HYPERDRIVE_DEDICATED
    ?.connectionString;
  if (typeof url !== "string" || url === "") {
    throw new Error(
      "The HYPERDRIVE_DEDICATED binding has no connection string. Export " +
        "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED (stockroom_connector, stockroom_dedicated).",
    );
  }
  return url;
}

// Opens one connection (in the Workers runtime a socket can't be shared between tests), starts
// a transaction, sets app.tenant_id the same way forTenant does (or leaves it unset when orgId is
// null), runs fn and then ROLLS BACK. Nothing a test does here is ever kept, even if a policy
// were broken and a write went through. The database is where the company's rows live, unless a
// test names another one on purpose (for example, company A looking in the dedicated database).
export async function asCompany<T>(
  orgId: string | null,
  fn: (db: pg.Client) => Promise<T>,
  database: DatabaseName = orgId === null ? "shared" : databaseOf(orgId),
): Promise<T> {
  const client = new pg.Client({ connectionString: connectorUrl(database) });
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

// Like asCompany, but COMMITS, in the company's own database. Used only to clean up after a
// test that changed the acting company's own rows.
export async function commitAsCompany(orgId: string, fn: (db: pg.Client) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: connectorUrl(databaseOf(orgId)) });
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

// Who and where a connection is: the role, whether it bypasses RLS, and the database.
type Identity = { who: string; bypass: boolean; db: string };
const IDENTITY_SQL = `select current_user as who, rolbypassrls as bypass, current_database() as db
                        from pg_roles where rolname = current_user`;

async function identityOf(url: string): Promise<Identity> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    return (await client.query<Identity>(IDENTITY_SQL)).rows[0];
  } finally {
    await client.end().catch(() => {});
  }
}

// Fails (does not skip) unless:
//   - both connector strings log in as stockroom_connector without BYPASSRLS;
//   - the dedicated string and the HYPERDRIVE_DEDICATED binding both reach stockroom_dedicated,
//     and the shared string does not;
//   - all three companies' marker rows are in place, each in its own database.
// Call it in beforeAll of every database spec.
export async function requireSeeded(): Promise<void> {
  const shared = await identityOf(connectorUrl("shared"));
  expect({ who: shared.who, bypass: shared.bypass }, "CONNECTOR_DATABASE_URL must log in as stockroom_connector")
    .toEqual({ who: "stockroom_connector", bypass: false });
  expect(shared.db, "CONNECTOR_DATABASE_URL must point at the SHARED database").not.toBe(DEDICATED_DATABASE_NAME);

  const dedicated = await identityOf(connectorUrl("dedicated"));
  expect(dedicated, "CONNECTOR_DATABASE_URL_DEDICATED must be stockroom_connector on stockroom_dedicated").toEqual({
    who: "stockroom_connector", bypass: false, db: DEDICATED_DATABASE_NAME,
  });

  const binding = await identityOf(dedicatedBindingUrl());
  expect(
    binding,
    "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED must be stockroom_connector on stockroom_dedicated",
  ).toEqual({ who: "stockroom_connector", bypass: false, db: DEDICATED_DATABASE_NAME });

  const counts = (orgId: string, onlyId: number, mark: string) =>
    asCompany(orgId, async (db) =>
      (await db.query<{
        customers: number; products: number; orders: number; only: number; marked: number; settings: number;
        passages: number; markedPassages: number; testPassages: number; described: number;
      }>(
        `select (select count(*) from customers)::int as customers,
                (select count(*) from policy_passages)::int as passages,
                (select count(*) from policy_passages where content like $2 || '%')::int as "markedPassages",
                (select count(*) from policy_passages where embedding_model = 'test-embedder-v1')::int as "testPassages",
                (select count(*) from products where description_embedding is not null)::int as described,
                (select count(*) from company_settings)::int as settings,
                (select count(*) from products)::int as products,
                (select count(*) from orders)::int as orders,
                (select count(*) from orders where order_id = $1)::int
                  + (select count(*) from customers where customer_id = $1)::int
                  + (select count(*) from products where product_id = $1)::int as only,
                (select count(*) from customers where name like $2 || '%')::int as marked`,
        [onlyId, mark],
      )).rows[0],
    );

  const hint = "Run the seeds first: npm run seed:tenancy (A and B) and npm run seed:dedicated (D)";
  const a = await counts(ORG_A, B_ONLY_ID, MARK_A);
  const b = await counts(ORG_B, B_ONLY_ID, MARK_B);
  const aD = await counts(ORG_A, D_ONLY_ID, MARK_A);
  const d = await counts(ORG_D, D_ONLY_ID, MARK_D);
  const dB = await counts(ORG_D, B_ONLY_ID, MARK_D);
  expect(a.customers, `company A has no customers. ${hint}`).toBeGreaterThan(0);
  expect(a.marked, `company A's customers don't carry ${MARK_A}. ${hint}`).toBeGreaterThan(0);
  expect(a.only, `company A must not have ID ${B_ONLY_ID}. ${hint}`).toBe(0);
  expect(aD.only, `company A must not have ID ${D_ONLY_ID}. ${hint}`).toBe(0);
  expect(b.only, `company B must have customer, product and order ${B_ONLY_ID}. ${hint}`).toBe(3);
  expect(b.marked, `company B's customers don't carry ${MARK_B}. ${hint}`).toBeGreaterThan(0);
  expect(d.customers, `company D has no customers in the dedicated database. ${hint}`).toBe(D_SEEDED.customers);
  expect(d.marked, `company D's customers don't carry ${MARK_D}. ${hint}`).toBe(D_SEEDED.customers);
  expect(d.only, `company D must have customer, product and order ${D_ONLY_ID}. ${hint}`).toBe(3);
  expect(dB.only, `company D must not have ID ${B_ONLY_ID}. ${hint}`).toBe(0);
  const settingsHint = `Run npm run migrate (migration 008 in both databases), then the seeds again. ${hint}`;
  expect(a.settings, `company A has no company_settings row. ${settingsHint}`).toBe(1);
  expect(b.settings, `company B has no company_settings row. ${settingsHint}`).toBe(1);
  expect(d.settings, `company D has no company_settings row. ${settingsHint}`).toBe(1);

  // Step 8 (migration 009): every company's policy passages and product descriptions, all marked
  // and all made by the test embedder (the tests embed questions with it too).
  const policyHint = `Run npm run migrate (migration 009 in both databases), then the seeds again. ${hint}`;
  for (const [org, got] of [[ORG_A, a], [ORG_B, b], [ORG_D, d]] as const) {
    const want = POLICY_SEEDED[org];
    expect(got.passages, `${org} policy passages. ${policyHint}`).toBe(want.passages);
    expect(got.markedPassages, `${org} passages must carry their marker. ${policyHint}`).toBe(want.passages);
    expect(got.testPassages, `${org} passages must be made by the test embedder. ${policyHint}`).toBe(want.passages);
    expect(got.described, `${org} described products. ${policyHint}`).toBe(want.describedProducts);
  }
}

// ---------- Workers KV, the local test simulator ----------
//
// The same key the server builds with tenantKey(ctx, "settings"), written out by hand here so a
// bug in tenantKey can't hide itself by being used on both sides of the test.
export function settingsKeyOf(orgId: string): string {
  return `org:${orgId}:settings`;
}

export async function clearSettingsCache(): Promise<void> {
  await Promise.all([ORG_A, ORG_B, ORG_D].map((o) => env.TENANT_KV.delete(settingsKeyOf(o))));
}

// ---------- The server, as a company ----------

// The test env with HYPERDRIVE pointing at CONNECTOR_DATABASE_URL. Locally a Hyperdrive binding
// is only a connection string, and forTenant reads nothing else from it, so the tools run their
// production code against Neon as the connector role. Everything else (AUTH_DB, and
// HYPERDRIVE_DEDICATED, which company D's tools reach through the tenant router) is the test env.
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

// No other company's marker anywhere in the result.
export function expectNoneOf(marks: readonly string[], result: unknown, what: string): void {
  for (const mark of marks) expect(dump(result), `${what} returned another company's data (${mark})`).not.toContain(mark);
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
