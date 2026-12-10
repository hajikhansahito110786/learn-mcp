// Every tool, called as company A, trying to reach company B (book lesson 19.12).
//
// The tools run their production code: the real MCP server, real tool schemas and handlers, and
// forTenant against Neon as stockroom_connector (CONNECTOR_DATABASE_URL). Each test passes only if
// the attempt fails: no MATRIX-B text in any result, B's IDs not found, B's rows unchanged. Each
// tool also has a control showing A really sees its own rows, so an empty or broken tool can't
// pass for an isolated one.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import { COMPARISON_NAMES, QUESTION_NAMES } from "../../src/sales";
import {
  A_SEEDED, B_ONLY_ID, MARK_A, MARK_B, ORG_A, ORG_B, TOOLS_WITH_CASES,
  asCompany, callOk, commitAsCompany, connectAsTenant, dump, expectNoCompanyB,
  requireSeeded, resetLocalAuth, structured, tenantFor,
} from "./helpers";
import { textOf } from "../mcp-client";

type Order = { order_id: number; customer_id: number; customer_name: string };
type Totals = { orders: number; units: number; revenue: number };

let client: Client;

beforeAll(requireSeeded);
beforeEach(async () => {
  await resetLocalAuth();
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
