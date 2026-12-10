import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  QUESTIONS, QUESTION_NAMES, COMPARISONS, COMPARISON_NAMES,
  runQuestion, describeSchema, compareDesigns, salesSummary,
} from "./sales";
import { decodeCursor, listOrders, createOrder, listProducts, listCustomers } from "./orders";
import type { Who } from "./tenant";

export type { Who };

// Who is calling? The user comes from the verified token; the company and role
// are looked up in D1 on every request, so removal or demotion takes effect at once.
export async function identify(env: Env, claims: { sub?: string }): Promise<Who | null> {
  const userId = claims.sub;
  if (!userId) return null;
  const m = await env.AUTH_DB.prepare(
    'SELECT "organizationId" AS orgId, "role" AS role FROM "member" WHERE "userId" = ? ORDER BY "createdAt" LIMIT 1',
  )
    .bind(userId)
    .first<{ orgId: string; role: string }>();
  if (!m) return null;
  return { userId, orgId: m.orgId, role: m.role };
}

const rowsSchema = z.array(z.record(z.string(), z.unknown()));
const isoDate = z.iso.date();
const id = z.number().int().positive().max(2147483647); // fits a Postgres int
const orderSchema = z.object({
  order_id: z.number(),
  order_date: z.string(),
  customer_id: z.number(),
  customer_name: z.string(),
  items: z.number(),
  total: z.number(),
});
const totalsSchema = z.object({ orders: z.number(), units: z.number(), revenue: z.number() });

// A mistake the model can fix by changing its arguments. Nothing was read or written.
function userError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// "Not in the future" for whom? Clocks run up to 14 hours ahead of UTC (UTC+14), so a user in
// Karachi (UTC+5) just after midnight is on a date that UTC has not reached yet. Allow any date that is today
// somewhere on Earth, and nothing later.
function latestAllowedDate(): string {
  return new Date(Date.now() + 14 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// Log the Postgres error code only. Messages and details can quote row values or parameters.
function failed(e: unknown) {
  const code = (e as { code?: unknown } | null)?.code;
  console.error("tool error, code:", typeof code === "string" ? code : "unknown");
  return {
    isError: true,
    content: [{ type: "text" as const, text: "The sales database could not answer right now. Try again in a moment." }],
  };
}

export function createServer(env: Env, who: Who) {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });

  server.registerTool(
    "describe_schema",
    {
      description:
        "Show the sales database design: its tables, columns and keys. Use this when the user asks how the data is organized, what tables exist, or how they relate.",
      inputSchema: z.object({}),
      outputSchema: z.object({ columns: rowsSchema, keys: rowsSchema }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const schema = await describeSchema(env, who);
        return { content: [{ type: "text", text: JSON.stringify(schema, null, 2) }], structuredContent: schema };
      } catch (e) {
        return failed(e);
      }
    },
  );

  const questionList = Object.entries(QUESTIONS)
    .map(([name, q]) => `${name} (${q.about})`)
    .join("; ");

  server.registerTool(
    "answer_business_question",
    {
      description: `Answer one business question about the signed-in company's sales. Pick the best match from these named questions: ${questionList}. Use this for questions about revenue, products, customers or orders.`,
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("The named question to answer"),
      }),
      outputSchema: z.object({ question: z.string(), rows: rowsSchema }),
      annotations: { readOnlyHint: true },
    },
    async ({ question }) => {
      try {
        const rows = await runQuestion(env, who, question);
        const text = rows.length === 0
          ? "No rows. This company may not have any sales data loaded yet."
          : JSON.stringify(rows, null, 2);
        return { content: [{ type: "text", text }], structuredContent: { question, rows } };
      } catch (e) {
        return failed(e);
      }
    },
  );

  const comparisonList = Object.entries(COMPARISONS)
    .map(([name, c]) => `${name} (${c.about})`)
    .join("; ");

  server.registerTool(
    "compare_designs",
    {
      description: `Ask the same question of the old flat spreadsheet and of the normalized tables, to show why normalization matters. Choose from: ${comparisonList}. Use this when the user asks why the old spreadsheet gave wrong or conflicting answers.`,
      inputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES).describe("The comparison to run"),
      }),
      outputSchema: z.object({ comparison: z.string(), flat: rowsSchema, normalized: rowsSchema }),
      annotations: { readOnlyHint: true },
    },
    async ({ comparison }) => {
      try {
        const result = await compareDesigns(env, who, comparison);
        const text = `Flat spreadsheet:\n${JSON.stringify(result.flat, null, 2)}\n\nNormalized tables:\n${JSON.stringify(result.normalized, null, 2)}`;
        return { content: [{ type: "text", text }], structuredContent: { comparison, ...result } };
      } catch (e) {
        return failed(e);
      }
    },
  );

  // ---------- list_orders ----------
  server.registerTool(
    "list_orders",
    {
      description:
        "List the signed-in company's orders, newest first, one page at a time. Each order shows its date, customer, number of lines and total. Filter by date range, customer or product. If the result has a nextCursor, pass it back as cursor (with the same filters) to get the next page. Use get_sales_summary instead for totals.",
      inputSchema: z.object({
        from: isoDate.optional().describe("Earliest order date to include, YYYY-MM-DD"),
        to: isoDate.optional().describe("Latest order date to include, YYYY-MM-DD"),
        customerId: id.optional().describe("Only orders from this customer ID"),
        productId: id.optional().describe("Only orders that contain this product ID"),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50"),
        cursor: z
          .string()
          .max(200)
          .regex(/^[A-Za-z0-9+/]+={0,2}$/, "cursor must be the nextCursor value from list_orders")
          .optional()
          .describe("The nextCursor from the previous page. Leave out for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(orderSchema),
        nextCursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ from, to, customerId, productId, limit, cursor }) => {
      if (from && to && from > to) return userError("from must be on or before to.");
      const after = cursor === undefined ? null : decodeCursor(cursor);
      if (cursor !== undefined && !after) {
        return userError("That cursor is not valid. Call list_orders again without a cursor to start from the first page.");
      }
      try {
        const result = await listOrders(env, who, {
          from: from ?? null, to: to ?? null,
          customerId: customerId ?? null, productId: productId ?? null,
          limit, after,
        });
        const lines = result.orders.map(
          (o) => `#${o.order_id} ${o.order_date} ${o.customer_name} (customer ${o.customer_id}): ${o.items} lines, total ${o.total}`,
        );
        const text = result.orders.length === 0
          ? "No orders match these filters."
          : `${result.orders.length} orders, newest first:\n${lines.join("\n")}\n` +
            (result.nextCursor ? "More orders exist: pass nextCursor as cursor for the next page." : "This is the last page.");
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (e) {
        return failed(e);
      }
    },
  );

  // ---------- get_sales_summary ----------
  server.registerTool(
    "get_sales_summary",
    {
      description:
        "Sales totals for the signed-in company, grouped by month, product or customer, with the number of orders, units and revenue per group, plus a grand total for the whole date range. Months are newest first; products and customers are highest revenue first. Use this for trends, rankings and totals instead of paging through list_orders.",
      inputSchema: z.object({
        by: z.enum(["month", "product", "customer"]).describe("How to group the totals"),
        from: isoDate.optional().describe("Earliest order date to include, YYYY-MM-DD"),
        to: isoDate.optional().describe("Latest order date to include, YYYY-MM-DD"),
        limit: z.number().int().min(1).max(24).default(12).describe("How many groups to return, 1 to 24"),
      }),
      outputSchema: z.object({
        by: z.enum(["month", "product", "customer"]),
        groups: z.array(totalsSchema.extend({ label: z.string() })),
        grandTotal: totalsSchema,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ by, from, to, limit }) => {
      if (from && to && from > to) return userError("from must be on or before to.");
      try {
        const { groups, grandTotal } = await salesSummary(env, who, { by, from: from ?? null, to: to ?? null, limit });
        const text = groups.length === 0
          ? "No sales in this range."
          : groups.map((g) => `${g.label}: ${g.orders} orders, ${g.units} units, revenue ${g.revenue}`).join("\n") +
            `\nGrand total (whole range): ${grandTotal.orders} orders, ${grandTotal.units} units, revenue ${grandTotal.revenue}`;
        return { content: [{ type: "text", text }], structuredContent: { by, groups, grandTotal } };
      } catch (e) {
        return failed(e);
      }
    },
  );

  // ---------- list_products ----------
  const nameFilter = z.string().trim().min(1).max(100);
  const lookupLimit = z.number().int().min(1).max(50).default(20);

  server.registerTool(
    "list_products",
    {
      description:
        "List the signed-in company's products with their product_id, name, category and current list price, sorted by name. Optionally filter by part of the product name (case-insensitive). Call this to find the product_id for each product the user names before calling create_order or filtering list_orders by product. Never guess a product_id.",
      inputSchema: z.object({
        name: nameFilter.optional().describe("Part of the product name to search for, for example 'widget'. Leave out to list all."),
        limit: lookupLimit.describe("How many products to return, 1 to 50"),
      }),
      outputSchema: z.object({
        products: z.array(
          z.object({ product_id: z.number(), name: z.string(), category: z.string(), list_price: z.number() }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name, limit }) => {
      try {
        const products = await listProducts(env, who, { name: name ?? null, limit });
        const text = products.length === 0
          ? "No products match. Try a shorter part of the name, or leave the name out."
          : products.map((p) => `product ${p.product_id}: ${p.name} (${p.category}), list price ${p.list_price}`).join("\n");
        return { content: [{ type: "text", text }], structuredContent: { products } };
      } catch (e) {
        return failed(e);
      }
    },
  );

  // ---------- list_customers ----------
  server.registerTool(
    "list_customers",
    {
      description:
        "List the signed-in company's customers with their customer_id, name and city, sorted by name. Optionally filter by part of the customer name (case-insensitive). Call this to find the customer_id before calling create_order or filtering list_orders by customer. If two customers share a name, ask the user which city they mean. Never guess a customer_id.",
      inputSchema: z.object({
        name: nameFilter.optional().describe("Part of the customer name to search for. Leave out to list all."),
        limit: lookupLimit.describe("How many customers to return, 1 to 50"),
      }),
      outputSchema: z.object({
        customers: z.array(z.object({ customer_id: z.number(), name: z.string(), city: z.string() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name, limit }) => {
      try {
        const customers = await listCustomers(env, who, { name: name ?? null, limit });
        const text = customers.length === 0
          ? "No customers match. Try a shorter part of the name, or leave the name out."
          : customers.map((c) => `customer ${c.customer_id}: ${c.name} (${c.city})`).join("\n");
        return { content: [{ type: "text", text }], structuredContent: { customers } };
      } catch (e) {
        return failed(e);
      }
    },
  );

  // ---------- create_order ----------
  server.registerTool(
    "create_order",
    {
      description:
        "Create one order for the signed-in company: a customer, an optional order date (default today, never in the future) and 1 to 20 lines of product and quantity. Each line's unit price is copied from the product's current list price. The order and all its lines are saved together or not at all. Get customerId from list_customers and each productId from list_products (search by name); never guess an ID. Confirm the customer, products and quantities with the user before calling this.",
      inputSchema: z.object({
        customerId: id.describe("The customer placing the order: a customer_id from list_customers"),
        orderDate: isoDate.optional().describe("Order date, YYYY-MM-DD. Leave out for today. Must not be in the future."),
        items: z
          .array(
            z.object({
              productId: id.describe("The product ordered: a product_id from list_products"),
              quantity: z.number().int().min(1).max(1000).describe("Units, 1 to 1000"),
            }),
          )
          .min(1)
          .max(20)
          .refine((items) => new Set(items.map((i) => i.productId)).size === items.length, {
            message: "Each productId may appear only once; add the quantities together instead.",
          })
          .describe("Order lines, 1 to 20, each product once"),
      }),
      outputSchema: z.object({
        order: z.object({
          order_id: z.number(),
          order_date: z.string(),
          customer_id: z.number(),
          items: z.array(z.object({ product_id: z.number(), quantity: z.number(), unit_price: z.number() })),
          total: z.number(),
        }),
      }),
      // Not read-only, but not destructive either: it only adds rows. Not idempotent:
      // calling it twice creates two orders.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customerId, orderDate, items }) => {
      if (orderDate && orderDate > latestAllowedDate()) {
        return userError("orderDate must not be in the future.");
      }
      try {
        const result = await createOrder(env, who, { customerId, orderDate: orderDate ?? null, items });
        if (!result.ok) {
          const what = result.what === "customer" ? `Customer ${result.ids[0]}` : `Product ${result.ids.join(", ")}`;
          return userError(`${what} ${result.reason}. Check the ID and try again. No order was created.`);
        }
        const o = result.order;
        const text =
          `Created order #${o.order_id} on ${o.order_date} for customer ${o.customer_id}: ` +
          o.items.map((l) => `${l.quantity} x product ${l.product_id} at ${l.unit_price}`).join("; ") +
          `. Total ${o.total}.`;
        return { content: [{ type: "text", text }], structuredContent: { order: o } };
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      description: "Admin only. List the people in your company with their roles. Members get a 403 error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      // Re-check the role in the database on every call.
      const current = await env.AUTH_DB.prepare(
        'SELECT "role" AS role FROM "member" WHERE "userId" = ? AND "organizationId" = ?',
      )
        .bind(who.userId, who.orgId)
        .first<{ role: string }>();
      if (current?.role !== "admin") {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "403: only company admins can list members." }],
        };
      }
      const rows = await env.AUTH_DB.prepare(
        'SELECT u."name" AS name, u."email" AS email, m."role" AS role FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ?',
      )
        .bind(who.orgId)
        .all<{ name: string; email: string; role: string }>();
      const members = rows.results;
      const text = members.map((m) => `${m.name} (${m.email}): ${m.role}`).join("\n");
      return { content: [{ type: "text", text }], structuredContent: { members } };
    },
  );

  return server;
}
