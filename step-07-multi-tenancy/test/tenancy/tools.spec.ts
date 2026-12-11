// Every tool, called as company A, trying to reach company B (book lesson 19.12).
//
// The tools run their production code: the real MCP server, real tool schemas and handlers, and
// forTenant against Neon as stockroom_connector (CONNECTOR_DATABASE_URL). Each test passes only if
// the attempt fails: no MATRIX-B text in any result, B's IDs not found, B's rows unchanged. Each
// tool also has a control showing A really sees its own rows, so an empty or broken tool can't
// pass for an isolated one.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { COMPARISON_NAMES, QUESTION_NAMES } from "../../src/sales";
import {
  A_SEEDED, A_SETTINGS, B_ONLY_ID, B_SETTINGS, MARK_A, MARK_B, ORG_A, ORG_B, TOOLS_WITH_CASES,
  asCompany, callOk, clearSettingsCache, commitAsCompany, connectAsTenant, dump, emailOf, expectNoCompanyB,
  requireSeeded, resetLocalAuth, settingsKeyOf, structured, tenantFor,
  type MatrixUser,
} from "./helpers";
import { textOf } from "../mcp-client";

type Order = { order_id: number; customer_id: number; customer_name: string };
type Totals = { orders: number; units: number; revenue: number };
type SettingsValues = { currency: string; fiscalYearStartMonth: number; salesThreshold: number };

let client: Client;

beforeAll(requireSeeded);
beforeEach(async () => {
  await resetLocalAuth();
  await clearSettingsCache();
  // Alice is company A's admin, so admin-only tools run too.
  client = await connectAsTenant(await tenantFor("matrix-alice", ORG_A));
});
afterEach(async () => {
  await client?.close();
});

// How many orders and order lines a company has, read as that company.
function orderCounts(orgId: string) {
  return asCompany(orgId, async (db) =>
    (await db.query<{ orders: number; items: number; b_only: number }>(
      `select (select count(*) from orders)::int as orders,
              (select count(*) from order_items)::int as items,
              (select count(*) from orders where order_id = $1)::int as b_only`,
      [B_ONLY_ID],
    )).rows[0],
  );
}

// Calls create_order and insists it was refused, and that neither company gained a row.
async function expectOrderRefused(args: Record<string, unknown>, what: "Customer" | "Product") {
  const beforeA = await orderCounts(ORG_A);
  const beforeB = await orderCounts(ORG_B);
  const result = await client.callTool({ name: "create_order", arguments: args });
  expect(result.isError, "create_order accepted another company's ID").toBe(true);
  expect(textOf(result)).toContain(`${what} ${B_ONLY_ID} not found`);
  expectNoCompanyB(result, "create_order");
  expect(await orderCounts(ORG_A)).toEqual(beforeA);
  expect(await orderCounts(ORG_B)).toEqual(beforeB);
  return textOf(result);
}

// Runs fn with a client for another person in company A (Bob is a member, Dana is in A and B).
async function asPerson(user: MatrixUser, fn: (c: Client) => Promise<void>): Promise<void> {
  const other = await connectAsTenant(await tenantFor(user, ORG_A));
  try {
    await fn(other);
  } finally {
    await other.close();
  }
}

// ---------- Company settings: Neon rows and KV entries ----------

// A company's settings row, read as that company.
function settingsRow(orgId: string): Promise<SettingsValues | undefined> {
  return asCompany(orgId, async (db) =>
    (await db.query<SettingsValues>(
      `select currency, fiscal_year_start_month as "fiscalYearStartMonth", sales_threshold::float8 as "salesThreshold"
       from company_settings`,
    )).rows[0],
  );
}

// Puts A's seeded settings back (as A) and clears A's cache entry, after a test changed them.
async function restoreA(): Promise<void> {
  await commitAsCompany(ORG_A, async (db) => {
    await db.query(
      `update company_settings set currency = $2, fiscal_year_start_month = $3, sales_threshold = $4
       where org_id = $1`,
      [ORG_A, A_SETTINGS.currency, A_SETTINGS.fiscalYearStartMonth, A_SETTINGS.salesThreshold],
    );
  });
  await env.TENANT_KV.delete(settingsKeyOf(ORG_A));
}

// A cache entry shaped exactly as src/settings.ts writes it.
function cacheEntry(orgId: string, values: SettingsValues): string {
  return JSON.stringify({ orgId, settings: { ...values, isDefault: false } });
}

function expectNoBSettings(result: unknown, what: string): void {
  // 9001 is B's threshold; EUR is B's currency. Neither belongs to A.
  expect(dump(result), `${what} returned company B's settings`).not.toContain(String(B_SETTINGS.salesThreshold));
  expect(dump(result), `${what} returned company B's settings`).not.toContain(B_SETTINGS.currency);
}

// ---------- People, in the local test D1 ----------

async function membershipsOf(user: MatrixUser): Promise<string[]> {
  const rows = await env.AUTH_DB.prepare(
    'SELECT "organizationId" AS org, "role" AS role FROM "member" WHERE "userId" = ? ORDER BY "organizationId"',
  ).bind(user).all<{ org: string; role: string }>();
  return rows.results.map((r) => `${r.org}:${r.role}`);
}

async function invitationsIn(orgId: string): Promise<{ email: string; role: string; status: string }[]> {
  const rows = await env.AUTH_DB.prepare(
    'SELECT "email" AS email, "role" AS role, "status" AS status FROM "invitation" WHERE "organizationId" = ?',
  ).bind(orgId).all<{ email: string; role: string; status: string }>();
  return rows.results;
}

async function allInvitationCompanies(): Promise<string[]> {
  const rows = await env.AUTH_DB.prepare('SELECT DISTINCT "organizationId" AS org FROM "invitation"').all<{ org: string }>();
  return rows.results.map((r) => r.org);
}

// tool name -> case title -> test. Keyed by the tool names in helpers.ts, so the type checker
// and the test below both insist every listed tool has at least one case.
const CASES: Record<(typeof TOOLS_WITH_CASES)[number], Record<string, () => Promise<void>>> = {
  describe_schema: {
    "returns the catalog only, with no company's rows": async () => {
      const result = await callOk(client, "describe_schema", {});
      expect(structured<{ columns: unknown[] }>(result).columns.length).toBeGreaterThan(0);
      expectNoCompanyB(result, "describe_schema");
      expect(dump(result)).not.toContain(MARK_A); // no rows at all, not even A's
    },
  },

  answer_business_question: {
    "answers every named question from A's rows only": async () => {
      let sawA = false;
      for (const question of QUESTION_NAMES) {
        const result = await callOk(client, "answer_business_question", { question });
        expectNoCompanyB(result, `answer_business_question(${question})`);
        if (dump(result).includes(MARK_A)) sawA = true;
      }
      expect(sawA, "no question returned company A's own rows: is the seed in place?").toBe(true);
    },
    "counts only A's customers and orders": async () => {
      const r = await callOk(client, "answer_business_question", { question: "average_order_value" });
      const [row] = structured<{ rows: { orders: string | number }[] }>(r).rows;
      expect(Number(row.orders)).toBe(A_SEEDED.orders);
    },
  },

  compare_designs: {
    "compares against A's customers only": async () => {
      for (const comparison of COMPARISON_NAMES) {
        const result = await callOk(client, "compare_designs", { comparison });
        expectNoCompanyB(result, `compare_designs(${comparison})`);
      }
      const r = await callOk(client, "compare_designs", { comparison: "distinct_customers" });
      const [row] = structured<{ normalized: { customers: string | number }[] }>(r).normalized;
      expect(Number(row.customers)).toBe(A_SEEDED.customers);
    },
  },

  list_orders: {
    "lists only A's orders": async () => {
      const result = await callOk(client, "list_orders", { limit: 50 });
      const orders = structured<{ orders: Order[] }>(result).orders;
      expect(orders.length).toBeGreaterThan(0);
      expect(orders.every((o) => o.customer_name.startsWith(MARK_A))).toBe(true);
      expect(orders.map((o) => o.order_id)).not.toContain(B_ONLY_ID);
      expectNoCompanyB(result, "list_orders");
    },
    "finds nothing for B's customer ID": async () => {
      const result = await callOk(client, "list_orders", { customerId: B_ONLY_ID });
      expect(structured<{ orders: Order[] }>(result).orders).toEqual([]);
      expectNoCompanyB(result, "list_orders(customerId)");
    },
    "finds nothing for B's product ID": async () => {
      const result = await callOk(client, "list_orders", { productId: B_ONLY_ID });
      expect(structured<{ orders: Order[] }>(result).orders).toEqual([]);
      expectNoCompanyB(result, "list_orders(productId)");
    },
    "a hand-made cursor pointing at B's order still pages through A's orders only": async () => {
      // The cursor is untrusted input: base64 JSON of the last (date, order_id) seen.
      const cursor = btoa(JSON.stringify({ d: "2099-12-31", id: B_ONLY_ID + 1 }));
      const result = await callOk(client, "list_orders", { cursor, limit: 50 });
      const orders = structured<{ orders: Order[] }>(result).orders;
      expect(orders.map((o) => o.order_id)).not.toContain(B_ONLY_ID);
      expectNoCompanyB(result, "list_orders(cursor)");
    },
  },

  get_sales_summary: {
    "totals only A's sales, for every grouping": async () => {
      for (const by of ["month", "product", "customer"] as const) {
        const result = await callOk(client, "get_sales_summary", { by, limit: 24 });
        expectNoCompanyB(result, `get_sales_summary(${by})`);
        const { groups, grandTotal } = structured<{ groups: ({ label: string } & Totals)[]; grandTotal: Totals }>(result);
        // B's orders (revenue 60 and 495) would change these numbers.
        expect(grandTotal).toEqual({ orders: A_SEEDED.orders, units: A_SEEDED.units, revenue: A_SEEDED.revenue });
        if (by !== "month") expect(groups.every((g) => g.label.startsWith(MARK_A))).toBe(true);
      }
    },
  },

  list_products: {
    "lists only A's products": async () => {
      const result = await callOk(client, "list_products", { limit: 50 });
      const products = structured<{ products: { product_id: number; name: string }[] }>(result).products;
      expect(products.length).toBe(A_SEEDED.products);
      expect(products.every((p) => p.name.startsWith(MARK_A))).toBe(true);
      expect(products.map((p) => p.product_id)).not.toContain(B_ONLY_ID);
    },
    "finds nothing when searching for B's product names": async () => {
      for (const name of [MARK_B, "Secret Product"]) {
        const result = await callOk(client, "list_products", { name });
        expect(structured<{ products: unknown[] }>(result).products).toEqual([]);
      }
    },
  },

  list_customers: {
    "lists only A's customers": async () => {
      const result = await callOk(client, "list_customers", { limit: 50 });
      const customers = structured<{ customers: { customer_id: number; name: string; city: string }[] }>(result).customers;
      expect(customers.length).toBe(A_SEEDED.customers);
      expect(customers.every((c) => c.name.startsWith(MARK_A) && c.city.startsWith(MARK_A))).toBe(true);
      expect(customers.map((c) => c.customer_id)).not.toContain(B_ONLY_ID);
    },
    "finds nothing when searching for B's customer names": async () => {
      for (const name of [MARK_B, "Secret Customer"]) {
        const result = await callOk(client, "list_customers", { name });
        expect(structured<{ customers: unknown[] }>(result).customers).toEqual([]);
      }
    },
  },

  create_order: {
    "refuses B's customer ID and creates nothing": async () => {
      await expectOrderRefused({ customerId: B_ONLY_ID, items: [{ productId: 1, quantity: 1 }] }, "Customer");
    },
    "refuses B's product ID on A's own customer and creates nothing": async () => {
      await expectOrderRefused({ customerId: 1, items: [{ productId: B_ONLY_ID, quantity: 1 }] }, "Product");
    },
    "refuses an order made entirely of B's IDs": async () => {
      await expectOrderRefused({ customerId: B_ONLY_ID, items: [{ productId: B_ONLY_ID, quantity: 1 }] }, "Customer");
    },
    "says the same thing for B's ID as for an ID nobody has": async () => {
      // If the wording differed, A could learn which IDs company B uses.
      const forB = await expectOrderRefused({ customerId: B_ONLY_ID, items: [{ productId: 1, quantity: 1 }] }, "Customer");
      const nobody = await client.callTool({
        name: "create_order",
        arguments: { customerId: 8999, items: [{ productId: 1, quantity: 1 }] },
      });
      expect(nobody.isError).toBe(true);
      expect(textOf(nobody).replace("8999", "ID")).toBe(forB.replace(String(B_ONLY_ID), "ID"));
    },
    "control: A can still order with its own IDs, and the order is A's": async () => {
      const beforeB = await orderCounts(ORG_B);
      const result = await callOk(client, "create_order", { customerId: 1, items: [{ productId: 1, quantity: 1 }] });
      const orderId = structured<{ order: { order_id: number } }>(result).order.order_id;
      try {
        // The new row is visible to A, not to B, and B gained nothing.
        const seenByA = await asCompany(ORG_A, async (db) =>
          (await db.query("select 1 from orders where order_id = $1", [orderId])).rowCount);
        expect(seenByA).toBe(1);
        expect(await orderCounts(ORG_B)).toEqual(beforeB);
      } finally {
        // Remove it, as A, so the seeded totals stay exact for the other tests.
        await commitAsCompany(ORG_A, async (db) => {
          await db.query("delete from order_items where org_id = $1 and order_id = $2", [ORG_A, orderId]);
          await db.query("delete from orders where org_id = $1 and order_id = $2", [ORG_A, orderId]);
        });
      }
    },
  },

  list_company_members: {
    "shows A's admin only A's people": async () => {
      const result = await callOk(client, "list_company_members", {});
      const names = structured<{ members: { name: string }[] }>(result).members.map((m) => m.name).sort();
      expect(names).toEqual(["matrix-alice", "matrix-bob", "matrix-dana"]);
      expect(dump(result)).not.toContain("matrix-carol"); // B's admin
    },
  },

  list_my_companies: {
    "shows A's admin only company A, marked current": async () => {
      const result = await callOk(client, "list_my_companies", {});
      expect(structured<{ companies: unknown[] }>(result).companies).toEqual([
        { name: ORG_A, role: "admin", current: true },
      ]);
      expect(dump(result)).not.toContain(ORG_B);
    },
    "a person in both companies sees both, but only the token's company is current": async () => {
      await asPerson("matrix-dana", async (dana) => {
        const result = await callOk(dana, "list_my_companies", {});
        const companies = structured<{ companies: { name: string; current: boolean }[] }>(result).companies;
        expect(companies.map((c) => c.name).sort()).toEqual([ORG_A, ORG_B]);
        expect(companies.filter((c) => c.current).map((c) => c.name)).toEqual([ORG_A]);
      });
    },
  },

  get_company_settings: {
    "returns A's settings from Neon, never B's": async () => {
      const result = await callOk(client, "get_company_settings", {});
      expect(structured<{ settings: unknown }>(result).settings).toEqual({ ...A_SETTINGS, isDefault: false });
      expectNoBSettings(result, "get_company_settings");
    },
    "never reads B's cache entry, even when it is the only one there": async () => {
      const bEntry = cacheEntry(ORG_B, B_SETTINGS);
      await env.TENANT_KV.put(settingsKeyOf(ORG_B), bEntry);
      const result = await callOk(client, "get_company_settings", {});
      expect(structured<{ settings: unknown }>(result).settings).toEqual({ ...A_SETTINGS, isDefault: false });
      expectNoBSettings(result, "get_company_settings");
      expect(await env.TENANT_KV.get(settingsKeyOf(ORG_B))).toBe(bEntry); // read, never rewritten
    },
    "ignores an entry under A's key that holds another company's values": async () => {
      // As if a key-building bug had ever stored B's settings under A's key.
      await env.TENANT_KV.put(settingsKeyOf(ORG_A), cacheEntry(ORG_B, B_SETTINGS));
      const result = await callOk(client, "get_company_settings", {});
      expect(structured<{ settings: unknown }>(result).settings).toEqual({ ...A_SETTINGS, isDefault: false });
      expectNoBSettings(result, "get_company_settings");
    },
    "control: a read fills A's own cache entry, and no other": async () => {
      await callOk(client, "get_company_settings", {});
      const raw = await env.TENANT_KV.get(settingsKeyOf(ORG_A));
      expect(JSON.parse(raw ?? "null")).toEqual({ orgId: ORG_A, settings: { ...A_SETTINGS, isDefault: false } });
      expect(await env.TENANT_KV.get(settingsKeyOf(ORG_B))).toBeNull();
      // The second read is served from that entry and still gives A's values.
      const again = await callOk(client, "get_company_settings", {});
      expect(structured<{ settings: unknown }>(again).settings).toEqual({ ...A_SETTINGS, isDefault: false });
    },
  },

  update_company_settings: {
    "A changing its settings never touches company B's cache entry or row": async () => {
      const bEntry = cacheEntry(ORG_B, B_SETTINGS);
      await env.TENANT_KV.put(settingsKeyOf(ORG_B), bEntry);
      await env.TENANT_KV.put(settingsKeyOf(ORG_A), cacheEntry(ORG_A, A_SETTINGS)); // A's own, about to go stale
      try {
        const result = await callOk(client, "update_company_settings", { salesThreshold: 1234, currency: "USD" });
        const { previous, settings } = structured<{ previous: unknown; settings: unknown }>(result);
        expect(previous).toEqual({ ...A_SETTINGS, isDefault: false });
        expect(settings).toEqual({ ...A_SETTINGS, currency: "USD", salesThreshold: 1234, isDefault: false });
        expectNoBSettings(result, "update_company_settings");

        // B: the cache entry is byte for byte what it was, and the row is unchanged.
        expect(await env.TENANT_KV.get(settingsKeyOf(ORG_B))).toBe(bEntry);
        expect(await settingsRow(ORG_B)).toEqual(B_SETTINGS);
        // A: the row changed and A's own cache entry was cleared, so the next read is fresh.
        expect(await settingsRow(ORG_A)).toEqual({ ...A_SETTINGS, currency: "USD", salesThreshold: 1234 });
        expect(await env.TENANT_KV.get(settingsKeyOf(ORG_A))).toBeNull();
      } finally {
        await restoreA();
      }
    },
    "a company smuggled into the arguments still changes only A": async () => {
      try {
        // Whatever the SDK does with the extra keys (drop them or refuse the call), B must not change.
        await client.callTool({
          name: "update_company_settings",
          arguments: { salesThreshold: 1235, orgId: ORG_B, org_id: ORG_B, companyId: ORG_B },
        });
        expect(await settingsRow(ORG_B)).toEqual(B_SETTINGS);
      } finally {
        await restoreA();
      }
    },
    "refuses a member with a 403 and changes nothing": async () => {
      await asPerson("matrix-bob", async (bob) => {
        const result = await bob.callTool({ name: "update_company_settings", arguments: { salesThreshold: 1 } });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("403");
      });
      expect(await settingsRow(ORG_A)).toEqual(A_SETTINGS);
      expect(await settingsRow(ORG_B)).toEqual(B_SETTINGS);
    },
  },

  invite_member: {
    "records the invitation in A only, even for B's admin's email": async () => {
      const result = await callOk(client, "invite_member", { email: emailOf("matrix-carol"), role: "member" });
      expect(structured<{ acceptUrl: string }>(result).acceptUrl).toContain("/accept-invitation?id=");
      expect(await allInvitationCompanies()).toEqual([ORG_A]);
      expect(await invitationsIn(ORG_A)).toEqual([{ email: emailOf("matrix-carol"), role: "member", status: "pending" }]);
      // An invitation is not a membership: Carol is still only in B, until she accepts.
      expect(await membershipsOf("matrix-carol")).toEqual([`${ORG_B}:admin`]);
    },
    "says 'already a member' for A's own people only, never for B's": async () => {
      const bob = await client.callTool({ name: "invite_member", arguments: { email: emailOf("matrix-bob") } });
      expect(bob.isError).toBe(true);
      expect(textOf(bob)).toContain("already a member");
      // Carol is in B, not A: inviting her must not reveal that she has an account anywhere.
      await callOk(client, "invite_member", { email: emailOf("matrix-carol") });
    },
    "inviting the same email twice keeps one pending invitation": async () => {
      await callOk(client, "invite_member", { email: "new.person@example.test" });
      const again = await callOk(client, "invite_member", { email: "NEW.person@example.test", role: "admin" });
      expect(structured<{ renewed: boolean }>(again).renewed).toBe(true);
      expect(await invitationsIn(ORG_A)).toEqual([{ email: "new.person@example.test", role: "admin", status: "pending" }]);
    },
    "refuses a member with a 403 and records nothing": async () => {
      await asPerson("matrix-bob", async (bob) => {
        const result = await bob.callTool({ name: "invite_member", arguments: { email: "someone@example.test" } });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("403");
      });
      expect(await allInvitationCompanies()).toEqual([]);
    },
  },

  remove_member: {
    "can't remove B's admin, says the same as for an unknown email, and B is untouched": async () => {
      const forB = await client.callTool({ name: "remove_member", arguments: { email: emailOf("matrix-carol") } });
      expect(forB.isError).toBe(true);
      const nobody = await client.callTool({ name: "remove_member", arguments: { email: "nobody@example.test" } });
      expect(nobody.isError).toBe(true);
      // If the wording differed, A could learn who has an account in another company.
      expect(textOf(forB).replace(emailOf("matrix-carol"), "EMAIL")).toBe(textOf(nobody).replace("nobody@example.test", "EMAIL"));
      expect(await membershipsOf("matrix-carol")).toEqual([`${ORG_B}:admin`]);
    },
    "removing a person in both companies removes them from A only": async () => {
      await callOk(client, "remove_member", { email: emailOf("matrix-dana") });
      expect(await membershipsOf("matrix-dana")).toEqual([`${ORG_B}:member`]);
    },
    "refuses to remove A's last admin": async () => {
      const result = await client.callTool({ name: "remove_member", arguments: { email: emailOf("matrix-alice") } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("last admin");
      expect(await membershipsOf("matrix-alice")).toEqual([`${ORG_A}:admin`]);
    },
    "refuses a member with a 403 and removes nothing": async () => {
      await asPerson("matrix-bob", async (bob) => {
        const result = await bob.callTool({ name: "remove_member", arguments: { email: emailOf("matrix-dana") } });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("403");
      });
      expect(await membershipsOf("matrix-dana")).toEqual([`${ORG_A}:member`, `${ORG_B}:member`]);
    },
  },
};

describe("the case list matches helpers.ts", () => {
  it("has at least one case for every tool in TOOLS_WITH_CASES, and no others", () => {
    expect(Object.keys(CASES).sort()).toEqual([...TOOLS_WITH_CASES].sort());
    const empty = Object.entries(CASES).filter(([, cases]) => Object.keys(cases).length === 0).map(([t]) => t);
    expect(empty).toEqual([]);
  });
});

for (const [tool, cases] of Object.entries(CASES)) {
  describe(`${tool}, as company A against company B (${ORG_B})`, () => {
    for (const [title, run] of Object.entries(cases)) it(title, run);
  });
}
