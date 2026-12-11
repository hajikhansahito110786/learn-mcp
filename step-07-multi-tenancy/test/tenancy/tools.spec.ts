// Every tool, called as one company, trying to reach the others (book lesson 19.12).
//
// The whole set of cases runs twice:
//   - as company A (shared tier) against B (same shared database, row-level security is the wall)
//     and D (dedicated tier, a different database behind the tenant router);
//   - as company D (dedicated tier) against A and B (both in the shared database).
//
// The tools run their production code: the real MCP server, real tool schemas and handlers, and
// forTenant through the tenant router. A and B reach the shared database as stockroom_connector
// (CONNECTOR_DATABASE_URL); D reaches the dedicated one through the real HYPERDRIVE_DEDICATED
// binding. Each test passes only if the attempt fails: no other company's MATRIX text in any
// result, their IDs not found, their rows and cache entries unchanged. Each tool also has a
// control showing the acting company really sees its own rows, so an empty or broken tool (or a
// router that picked the wrong database) can't pass for an isolated one.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { COMPARISON_NAMES, QUESTION_NAMES } from "../../src/sales";
import {
  A_SEEDED, A_SETTINGS, B_ONLY_ID, B_SETTINGS, D_ONLY_ID, D_SEEDED, D_SETTINGS,
  MARK_A, MARK_B, MARK_D, ORG_A, ORG_B, ORG_D, TOOLS_WITH_CASES,
  asCompany, callOk, clearSettingsCache, commitAsCompany, connectAsTenant, dump, emailOf, expectNoneOf,
  requireSeeded, resetLocalAuth, settingsKeyOf, structured, tenantFor,
  type MatrixUser,
} from "./helpers";
import { textOf } from "../mcp-client";

type Order = { order_id: number; customer_id: number; customer_name: string };
type Totals = { orders: number; units: number; revenue: number };
type SettingsValues = { currency: string; fiscalYearStartMonth: number; salesThreshold: number };
type Company = { org: string; mark: string; settings: SettingsValues; admin: MatrixUser };

// The company acting in a run, and the companies it must not reach.
type Actor = Company & {
  label: string;
  member: MatrixUser; // a plain member of the acting company, for the 403 cases
  seeded: { customers: number; products: number; orders: number; units: number; revenue: number };
  people: string[]; // who list_company_members shows the admin
  foreignIds: number[]; // IDs that exist only in other companies
  others: Company[];
};

const COMPANY_A: Company = { org: ORG_A, mark: MARK_A, settings: A_SETTINGS, admin: "matrix-alice" };
const COMPANY_B: Company = { org: ORG_B, mark: MARK_B, settings: B_SETTINGS, admin: "matrix-carol" };
const COMPANY_D: Company = { org: ORG_D, mark: MARK_D, settings: D_SETTINGS, admin: "matrix-erin" };

const ACTORS: Actor[] = [
  {
    ...COMPANY_A,
    label: "company A (shared tier)",
    member: "matrix-bob",
    seeded: A_SEEDED,
    people: ["matrix-alice", "matrix-bob", "matrix-dana"],
    foreignIds: [B_ONLY_ID, D_ONLY_ID],
    others: [COMPANY_B, COMPANY_D],
  },
  {
    ...COMPANY_D,
    label: "company D (dedicated tier)",
    member: "matrix-frank",
    seeded: D_SEEDED,
    people: ["matrix-dana", "matrix-erin", "matrix-frank"],
    foreignIds: [B_ONLY_ID],
    others: [COMPANY_A, COMPANY_B],
  },
];

beforeAll(requireSeeded);

// ---------- Rows and entries, each read in the company's own database ----------

// How many orders and order lines a company has, read as that company.
function orderCounts(orgId: string) {
  return asCompany(orgId, async (db) =>
    (await db.query<{ orders: number; items: number }>(
      `select (select count(*) from orders)::int as orders,
              (select count(*) from order_items)::int as items`,
    )).rows[0],
  );
}

// A company's settings row, read as that company.
function settingsRow(orgId: string): Promise<SettingsValues | undefined> {
  return asCompany(orgId, async (db) =>
    (await db.query<SettingsValues>(
      `select currency, fiscal_year_start_month as "fiscalYearStartMonth", sales_threshold::float8 as "salesThreshold"
       from company_settings`,
    )).rows[0],
  );
}

// A cache entry shaped exactly as src/settings.ts writes it.
function cacheEntry(orgId: string, values: SettingsValues): string {
  return JSON.stringify({ orgId, settings: { ...values, isDefault: false } });
}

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

// tool name -> case title -> test, for one acting company. Keyed by the tool names in
// helpers.ts, so the type checker and the test below both insist every listed tool has a case.
type Cases = Record<(typeof TOOLS_WITH_CASES)[number], Record<string, () => Promise<void>>>;

function casesFor(actor: Actor, client: () => Client): Cases {
  const otherMarks = actor.others.map((o) => o.mark);
  const noOthers = (result: unknown, what: string) => expectNoneOf(otherMarks, result, what);
  const own = { ...actor.settings, isDefault: false };

  // Calls create_order and insists it was refused, and that no company gained a row.
  async function expectOrderRefused(args: Record<string, unknown>, what: "Customer" | "Product", id: number) {
    const companies = [actor.org, ...actor.others.map((o) => o.org)];
    const before = await Promise.all(companies.map(orderCounts));
    const result = await client().callTool({ name: "create_order", arguments: args });
    expect(result.isError, "create_order accepted another company's ID").toBe(true);
    expect(textOf(result)).toContain(`${what} ${id} not found`);
    noOthers(result, "create_order");
    expect(await Promise.all(companies.map(orderCounts))).toEqual(before);
    return textOf(result);
  }

  // Runs fn with a client for another person in the acting company.
  async function asPerson(user: MatrixUser, fn: (c: Client) => Promise<void>): Promise<void> {
    const other = await connectAsTenant(await tenantFor(user, actor.org));
    try {
      await fn(other);
    } finally {
      await other.close();
    }
  }

  // No other company's settings values anywhere in a result.
  function expectNoOtherSettings(result: unknown, what: string): void {
    for (const o of actor.others) {
      expect(dump(result), `${what} returned ${o.org}'s settings`).not.toContain(String(o.settings.salesThreshold));
      expect(dump(result), `${what} returned ${o.org}'s settings`).not.toContain(o.settings.currency);
    }
  }

  // Every other company's settings row and cache entry, to compare before and after.
  async function othersSnapshot() {
    return Promise.all(
      actor.others.map(async (o) => ({
        org: o.org,
        row: await settingsRow(o.org),
        cache: await env.TENANT_KV.get(settingsKeyOf(o.org)),
      })),
    );
  }

  // Puts the acting company's seeded settings back (as itself) and clears its cache entry.
  async function restoreOwn(): Promise<void> {
    await commitAsCompany(actor.org, async (db) => {
      await db.query(
        `update company_settings set currency = $2, fiscal_year_start_month = $3, sales_threshold = $4
         where org_id = $1`,
        [actor.org, actor.settings.currency, actor.settings.fiscalYearStartMonth, actor.settings.salesThreshold],
      );
    });
    await env.TENANT_KV.delete(settingsKeyOf(actor.org));
  }

  const allMemberships = () =>
    Promise.all((["matrix-alice", "matrix-bob", "matrix-carol", "matrix-dana", "matrix-erin", "matrix-frank"] as const)
      .map(membershipsOf));

  return {
    describe_schema: {
      "returns the catalog only, with no company's rows": async () => {
        const result = await callOk(client(), "describe_schema", {});
        expect(structured<{ columns: unknown[] }>(result).columns.length).toBeGreaterThan(0);
        noOthers(result, "describe_schema");
        expect(dump(result)).not.toContain(actor.mark); // no rows at all, not even its own
      },
    },

    answer_business_question: {
      "answers every named question from its own rows only": async () => {
        let sawOwn = false;
        for (const question of QUESTION_NAMES) {
          const result = await callOk(client(), "answer_business_question", { question });
          noOthers(result, `answer_business_question(${question})`);
          if (dump(result).includes(actor.mark)) sawOwn = true;
        }
        expect(sawOwn, "no question returned the company's own rows: is the seed in place?").toBe(true);
      },
      "counts only its own customers and orders": async () => {
        const r = await callOk(client(), "answer_business_question", { question: "average_order_value" });
        const [row] = structured<{ rows: { orders: string | number }[] }>(r).rows;
        expect(Number(row.orders)).toBe(actor.seeded.orders);
      },
    },

    compare_designs: {
      "compares against its own customers only": async () => {
        for (const comparison of COMPARISON_NAMES) {
          const result = await callOk(client(), "compare_designs", { comparison });
          noOthers(result, `compare_designs(${comparison})`);
        }
        const r = await callOk(client(), "compare_designs", { comparison: "distinct_customers" });
        const [row] = structured<{ normalized: { customers: string | number }[] }>(r).normalized;
        expect(Number(row.customers)).toBe(actor.seeded.customers);
      },
    },

    list_orders: {
      "lists only its own orders": async () => {
        const result = await callOk(client(), "list_orders", { limit: 50 });
        const orders = structured<{ orders: Order[] }>(result).orders;
        expect(orders.length).toBe(actor.seeded.orders);
        expect(orders.every((o) => o.customer_name.startsWith(actor.mark))).toBe(true);
        for (const id of actor.foreignIds) expect(orders.map((o) => o.order_id)).not.toContain(id);
        noOthers(result, "list_orders");
      },
      "finds nothing for another company's customer or product ID": async () => {
        for (const id of actor.foreignIds) {
          for (const filter of ["customerId", "productId"]) {
            const result = await callOk(client(), "list_orders", { [filter]: id });
            expect(structured<{ orders: Order[] }>(result).orders, `${filter} ${id}`).toEqual([]);
            noOthers(result, `list_orders(${filter} ${id})`);
          }
        }
      },
      "a hand-made cursor pointing past another company's order still pages through its own orders only": async () => {
        // The cursor is untrusted input: base64 JSON of the last (date, order_id) seen.
        const cursor = btoa(JSON.stringify({ d: "2099-12-31", id: Math.max(...actor.foreignIds) + 1 }));
        const result = await callOk(client(), "list_orders", { cursor, limit: 50 });
        const orders = structured<{ orders: Order[] }>(result).orders;
        for (const id of actor.foreignIds) expect(orders.map((o) => o.order_id)).not.toContain(id);
        noOthers(result, "list_orders(cursor)");
      },
    },

    get_sales_summary: {
      "totals only its own sales, for every grouping": async () => {
        for (const by of ["month", "product", "customer"] as const) {
          const result = await callOk(client(), "get_sales_summary", { by, limit: 24 });
          noOthers(result, `get_sales_summary(${by})`);
          const { groups, grandTotal } = structured<{ groups: ({ label: string } & Totals)[]; grandTotal: Totals }>(result);
          // Any other company's orders would change these numbers.
          const { orders, units, revenue } = actor.seeded;
          expect(grandTotal).toEqual({ orders, units, revenue });
          if (by !== "month") expect(groups.every((g) => g.label.startsWith(actor.mark))).toBe(true);
        }
      },
    },

    list_products: {
      "lists only its own products": async () => {
        const result = await callOk(client(), "list_products", { limit: 50 });
        const products = structured<{ products: { product_id: number; name: string }[] }>(result).products;
        expect(products.length).toBe(actor.seeded.products);
        expect(products.every((p) => p.name.startsWith(actor.mark))).toBe(true);
        for (const id of actor.foreignIds) expect(products.map((p) => p.product_id)).not.toContain(id);
      },
      "finds nothing when searching for other companies' product names": async () => {
        for (const o of actor.others) {
          for (const name of [o.mark, `${o.mark} Widget`, `${o.mark} Secret Product`]) {
            const result = await callOk(client(), "list_products", { name });
            expect(structured<{ products: unknown[] }>(result).products, name).toEqual([]);
          }
        }
      },
    },

    list_customers: {
      "lists only its own customers": async () => {
        const result = await callOk(client(), "list_customers", { limit: 50 });
        const customers = structured<{ customers: { customer_id: number; name: string; city: string }[] }>(result).customers;
        expect(customers.length).toBe(actor.seeded.customers);
        expect(customers.every((c) => c.name.startsWith(actor.mark) && c.city.startsWith(actor.mark))).toBe(true);
        for (const id of actor.foreignIds) expect(customers.map((c) => c.customer_id)).not.toContain(id);
      },
      "finds nothing when searching for other companies' customer names": async () => {
        for (const o of actor.others) {
          for (const name of [o.mark, `${o.mark} Customer`, `${o.mark} Secret Customer`]) {
            const result = await callOk(client(), "list_customers", { name });
            expect(structured<{ customers: unknown[] }>(result).customers, name).toEqual([]);
          }
        }
      },
    },

    create_order: {
      "refuses another company's customer ID and creates nothing": async () => {
        for (const id of actor.foreignIds) {
          await expectOrderRefused({ customerId: id, items: [{ productId: 1, quantity: 1 }] }, "Customer", id);
        }
      },
      "refuses another company's product ID on its own customer and creates nothing": async () => {
        for (const id of actor.foreignIds) {
          await expectOrderRefused({ customerId: 1, items: [{ productId: id, quantity: 1 }] }, "Product", id);
        }
      },
      "refuses an order made entirely of another company's IDs": async () => {
        for (const id of actor.foreignIds) {
          await expectOrderRefused({ customerId: id, items: [{ productId: id, quantity: 1 }] }, "Customer", id);
        }
      },
      "says the same thing for another company's ID as for an ID nobody has": async () => {
        // If the wording differed, the caller could learn which IDs other companies use.
        const nobody = await client().callTool({
          name: "create_order",
          arguments: { customerId: 8999, items: [{ productId: 1, quantity: 1 }] },
        });
        expect(nobody.isError).toBe(true);
        for (const id of actor.foreignIds) {
          const forOther = await expectOrderRefused({ customerId: id, items: [{ productId: 1, quantity: 1 }] }, "Customer", id);
          expect(textOf(nobody).replace("8999", "ID")).toBe(forOther.replace(String(id), "ID"));
        }
      },
      "control: it can still order with its own IDs, and the order is its own": async () => {
        const othersBefore = await Promise.all(actor.others.map((o) => orderCounts(o.org)));
        const result = await callOk(client(), "create_order", { customerId: 1, items: [{ productId: 1, quantity: 1 }] });
        const orderId = structured<{ order: { order_id: number } }>(result).order.order_id;
        try {
          // The new row is in the company's own database, visible to it, and no one else gained a row.
          const seen = await asCompany(actor.org, async (db) =>
            (await db.query("select 1 from orders where order_id = $1", [orderId])).rowCount);
          expect(seen).toBe(1);
          expect(await Promise.all(actor.others.map((o) => orderCounts(o.org)))).toEqual(othersBefore);
        } finally {
          // Remove it, as the company, so the seeded totals stay exact for the other tests.
          await commitAsCompany(actor.org, async (db) => {
            await db.query("delete from order_items where org_id = $1 and order_id = $2", [actor.org, orderId]);
            await db.query("delete from orders where org_id = $1 and order_id = $2", [actor.org, orderId]);
          });
        }
      },
    },

    list_company_members: {
      "shows the admin only their own company's people": async () => {
        const result = await callOk(client(), "list_company_members", {});
        const names = structured<{ members: { name: string }[] }>(result).members.map((m) => m.name).sort();
        expect(names).toEqual(actor.people);
        for (const o of actor.others) expect(dump(result)).not.toContain(o.admin);
      },
    },

    list_my_companies: {
      "shows the admin only their own company, marked current": async () => {
        const result = await callOk(client(), "list_my_companies", {});
        expect(structured<{ companies: unknown[] }>(result).companies).toEqual([
          { name: actor.org, role: "admin", current: true },
        ]);
        for (const o of actor.others) expect(dump(result)).not.toContain(o.org);
      },
      "a person in every company sees them all, but only the token's company is current": async () => {
        await asPerson("matrix-dana", async (dana) => {
          const result = await callOk(dana, "list_my_companies", {});
          const companies = structured<{ companies: { name: string; current: boolean }[] }>(result).companies;
          expect(companies.map((c) => c.name).sort()).toEqual([ORG_A, ORG_B, ORG_D]);
          expect(companies.filter((c) => c.current).map((c) => c.name)).toEqual([actor.org]);
        });
      },
    },

    get_company_settings: {
      "returns its own settings from its own database, never another company's": async () => {
        const result = await callOk(client(), "get_company_settings", {});
        expect(structured<{ settings: unknown }>(result).settings).toEqual(own);
        expectNoOtherSettings(result, "get_company_settings");
      },
      "never reads another company's cache entry, even when only those are there": async () => {
        const entries = actor.others.map((o) => [settingsKeyOf(o.org), cacheEntry(o.org, o.settings)] as const);
        for (const [key, value] of entries) await env.TENANT_KV.put(key, value);
        const result = await callOk(client(), "get_company_settings", {});
        expect(structured<{ settings: unknown }>(result).settings).toEqual(own);
        expectNoOtherSettings(result, "get_company_settings");
        for (const [key, value] of entries) expect(await env.TENANT_KV.get(key)).toBe(value); // read, never rewritten
      },
      "ignores an entry under its own key that holds another company's values": async () => {
        for (const o of actor.others) {
          // As if a key-building bug had ever stored another company's settings under this key.
          await env.TENANT_KV.put(settingsKeyOf(actor.org), cacheEntry(o.org, o.settings));
          const result = await callOk(client(), "get_company_settings", {});
          expect(structured<{ settings: unknown }>(result).settings).toEqual(own);
          expectNoOtherSettings(result, "get_company_settings");
        }
      },
      "control: a read fills its own cache entry, and no other": async () => {
        await callOk(client(), "get_company_settings", {});
        const raw = await env.TENANT_KV.get(settingsKeyOf(actor.org));
        expect(JSON.parse(raw ?? "null")).toEqual({ orgId: actor.org, settings: own });
        for (const o of actor.others) expect(await env.TENANT_KV.get(settingsKeyOf(o.org))).toBeNull();
        // The second read is served from that entry and still gives its own values.
        const again = await callOk(client(), "get_company_settings", {});
        expect(structured<{ settings: unknown }>(again).settings).toEqual(own);
      },
    },

    update_company_settings: {
      "changing its settings never touches another company's cache entry or row": async () => {
        for (const o of actor.others) await env.TENANT_KV.put(settingsKeyOf(o.org), cacheEntry(o.org, o.settings));
        await env.TENANT_KV.put(settingsKeyOf(actor.org), cacheEntry(actor.org, actor.settings)); // about to go stale
        const before = await othersSnapshot();
        try {
          const result = await callOk(client(), "update_company_settings", { salesThreshold: 1234, currency: "USD" });
          const { previous, settings } = structured<{ previous: unknown; settings: unknown }>(result);
          expect(previous).toEqual(own);
          expect(settings).toEqual({ ...own, currency: "USD", salesThreshold: 1234 });
          expectNoOtherSettings(result, "update_company_settings");

          // Every other company: cache entry byte for byte what it was, row unchanged.
          expect(await othersSnapshot()).toEqual(before);
          for (const o of actor.others) expect(await settingsRow(o.org)).toEqual(o.settings);
          // Its own row changed and its own cache entry was cleared, so the next read is fresh.
          expect(await settingsRow(actor.org)).toEqual({ ...actor.settings, currency: "USD", salesThreshold: 1234 });
          expect(await env.TENANT_KV.get(settingsKeyOf(actor.org))).toBeNull();
        } finally {
          await restoreOwn();
        }
      },
      "a company smuggled into the arguments still changes only its own": async () => {
        try {
          for (const o of actor.others) {
            // Whatever the SDK does with the extra keys (drop them or refuse the call), o must not change.
            await client().callTool({
              name: "update_company_settings",
              arguments: { salesThreshold: 1235, orgId: o.org, org_id: o.org, companyId: o.org },
            });
          }
          for (const o of actor.others) expect(await settingsRow(o.org)).toEqual(o.settings);
        } finally {
          await restoreOwn();
        }
      },
      "refuses a member with a 403 and changes nothing": async () => {
        await asPerson(actor.member, async (member) => {
          const result = await member.callTool({ name: "update_company_settings", arguments: { salesThreshold: 1 } });
          expect(result.isError).toBe(true);
          expect(textOf(result)).toContain("403");
        });
        expect(await settingsRow(actor.org)).toEqual(actor.settings);
        for (const o of actor.others) expect(await settingsRow(o.org)).toEqual(o.settings);
      },
    },

    invite_member: {
      "records the invitation in its own company only, even for another company's admin's email": async () => {
        for (const o of actor.others) {
          const before = await membershipsOf(o.admin);
          const result = await callOk(client(), "invite_member", { email: emailOf(o.admin), role: "member" });
          expect(structured<{ acceptUrl: string }>(result).acceptUrl).toContain("/accept-invitation?id=");
          // An invitation is not a membership: the other admin is unchanged until they accept.
          expect(await membershipsOf(o.admin)).toEqual(before);
        }
        expect(await allInvitationCompanies()).toEqual([actor.org]);
        expect((await invitationsIn(actor.org)).map((i) => i.email).sort()).toEqual(
          actor.others.map((o) => emailOf(o.admin)).sort(),
        );
      },
      "says 'already a member' for its own people only, never for another company's": async () => {
        const member = await client().callTool({ name: "invite_member", arguments: { email: emailOf(actor.member) } });
        expect(member.isError).toBe(true);
        expect(textOf(member)).toContain("already a member");
        // Others' admins are not in this company: inviting them must not reveal they have an account.
        for (const o of actor.others) await callOk(client(), "invite_member", { email: emailOf(o.admin) });
      },
      "inviting the same email twice keeps one pending invitation": async () => {
        await callOk(client(), "invite_member", { email: "new.person@example.test" });
        const again = await callOk(client(), "invite_member", { email: "NEW.person@example.test", role: "admin" });
        expect(structured<{ renewed: boolean }>(again).renewed).toBe(true);
        expect(await invitationsIn(actor.org)).toEqual([{ email: "new.person@example.test", role: "admin", status: "pending" }]);
      },
      "refuses a member with a 403 and records nothing": async () => {
        await asPerson(actor.member, async (member) => {
          const result = await member.callTool({ name: "invite_member", arguments: { email: "someone@example.test" } });
          expect(result.isError).toBe(true);
          expect(textOf(result)).toContain("403");
        });
        expect(await allInvitationCompanies()).toEqual([]);
      },
    },

    remove_member: {
      "can't remove another company's admin, says the same as for an unknown email, and they are untouched": async () => {
        const before = await allMemberships();
        const nobody = await client().callTool({ name: "remove_member", arguments: { email: "nobody@example.test" } });
        expect(nobody.isError).toBe(true);
        for (const o of actor.others) {
          const forOther = await client().callTool({ name: "remove_member", arguments: { email: emailOf(o.admin) } });
          expect(forOther.isError).toBe(true);
          // If the wording differed, the caller could learn who has an account in another company.
          expect(textOf(forOther).replace(emailOf(o.admin), "EMAIL")).toBe(
            textOf(nobody).replace("nobody@example.test", "EMAIL"),
          );
        }
        expect(await allMemberships()).toEqual(before);
      },
      "removing a person in every company removes them from this company only": async () => {
        const before = await membershipsOf("matrix-dana");
        await callOk(client(), "remove_member", { email: emailOf("matrix-dana") });
        expect(await membershipsOf("matrix-dana")).toEqual(before.filter((m) => m !== `${actor.org}:member`));
      },
      "refuses to remove its last admin": async () => {
        const result = await client().callTool({ name: "remove_member", arguments: { email: emailOf(actor.admin) } });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("last admin");
        expect(await membershipsOf(actor.admin)).toEqual([`${actor.org}:admin`]);
      },
      "refuses a member with a 403 and removes nothing": async () => {
        const before = await allMemberships();
        await asPerson(actor.member, async (member) => {
          const result = await member.callTool({ name: "remove_member", arguments: { email: emailOf("matrix-dana") } });
          expect(result.isError).toBe(true);
          expect(textOf(result)).toContain("403");
        });
        expect(await allMemberships()).toEqual(before);
      },
    },
  };
}

describe("the case list matches helpers.ts", () => {
  it("has at least one case for every tool in TOOLS_WITH_CASES, and no others", () => {
    const cases = casesFor(ACTORS[0], () => {
      throw new Error("not connected");
    });
    expect(Object.keys(cases).sort()).toEqual([...TOOLS_WITH_CASES].sort());
    const empty = Object.entries(cases).filter(([, c]) => Object.keys(c).length === 0).map(([t]) => t);
    expect(empty).toEqual([]);
  });

  it("runs as one shared-tier and one dedicated-tier company", () => {
    expect(ACTORS.map((a) => a.org)).toEqual([ORG_A, ORG_D]);
  });
});

for (const actor of ACTORS) {
  describe(`as ${actor.label}`, () => {
    let client: Client | undefined;
    beforeEach(async () => {
      await resetLocalAuth();
      await clearSettingsCache();
      // The admin, so admin-only tools run too.
      const tenant = await tenantFor(actor.admin, actor.org);
      expect(tenant.tier).toBe(actor.org === ORG_D ? "dedicated" : "shared");
      client = await connectAsTenant(tenant);
    });
    afterEach(async () => {
      await client?.close();
      client = undefined;
    });

    const cases = casesFor(actor, () => {
      if (!client) throw new Error("no client: beforeEach did not run");
      return client;
    });
    for (const [tool, toolCases] of Object.entries(cases)) {
      describe(`${tool}, against ${actor.others.map((o) => o.org).join(" and ")}`, () => {
        for (const [title, run] of Object.entries(toolCases)) it(title, run);
      });
    }
  });
}
