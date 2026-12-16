import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  QUESTIONS, QUESTION_NAMES, COMPARISONS, COMPARISON_NAMES,
  runQuestion, describeSchema, compareDesigns, salesSummary,
} from "./sales";
import { decodeCursor, listOrders, createOrder, listProducts, listCustomers } from "./orders";
import { codeOf, isAdmin, tenantLog, type TenantContext } from "./tenant";
import { getSettings, updateSettings, settingsSchema, settingsValuesSchema, type Settings } from "./settings";
import { INVITABLE_ROLES, inviteMember, listMembers, listMyCompanies, removeMember } from "./company";
import { POLICY_RESULTS, addPolicyDocument, findProducts, searchPolicy } from "./policy";
import { POLICY_LIMITS } from "./passages.ts";
import { EmbeddingError } from "./vectors.ts";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import {
  FORM_LIST_LIMIT, SUMMARY_GROUPINGS, createOrderInputSchema, createOrderOutputSchema, idSchema as id, isoDate,
  latestAllowedDate, listOrdersOutputSchema, nameFilter, openOrderFormInputSchema, openOrderFormOutputSchema,
  salesSummaryOutputSchema,
} from "./schemas";
import { WIDGETS, registerWidgets } from "./widgets";

// The company, user and role come from the TenantContext that index.ts resolved for this
// request (resolveTenant in tenant.ts). No tool below takes a company or user ID as input;
// test/tenant.spec.ts fails if one ever does.

const rowsSchema = z.array(z.record(z.string(), z.unknown()));

// A mistake the model can fix by changing its arguments. Nothing was read or written.
function userError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// The refusal every admin-only tool gives a member. tenant.role was read from D1 on this
// request, so a demoted admin gets it on their very next call.
function forbidden(what: string) {
  return userError(`403: only company admins can ${what}. Ask an admin in your company.`);
}

const settingsText = (s: Settings) =>
  `Currency ${s.currency}, fiscal year starts in month ${s.fiscalYearStartMonth}, large-sale threshold ${s.salesThreshold}` +
  (s.isDefault ? " (defaults: this company has not saved settings yet)." : ".");

export function createServer(env: Env, tenant: TenantContext) {
  const server = new McpServer({ name: "learn-mcp-step-09", version: "1.0.0" });

  // The widgets' ui:// resources (step 9). The same HTML for every company: no data inside.
  registerWidgets(server);

  // Log the error code only, on a line that starts with the company (org:<orgId>). Messages and
  // details can quote row values, emails or parameters.
  function failed(e: unknown, store: "sales database" | "company directory" = "sales database") {
    tenantLog(tenant, "error", `tool error, code: ${codeOf(e)}`);
    return {
      isError: true,
      content: [{ type: "text" as const, text: `The ${store} could not answer right now. Try again in a moment.` }],
    };
  }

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
        const schema = await describeSchema(env, tenant);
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
      description: `Answer one business question about the signed-in company's sales. Pick the best match from these named questions: ${questionList}. Use this for the facts get_sales_summary can't chart: revenue by category, average order value, customers by city, slowest products, each customer's last order and the price list. For revenue, orders or units by month, product or customer, or rankings of products or customers, use get_sales_summary instead (it shows a chart).`,
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("The named question to answer"),
      }),
      outputSchema: z.object({ question: z.string(), rows: rowsSchema }),
      annotations: { readOnlyHint: true },
    },
    async ({ question }) => {
      try {
        const rows = await runQuestion(env, tenant, question);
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
        const result = await compareDesigns(env, tenant, comparison);
        const text = `Flat spreadsheet:\n${JSON.stringify(result.flat, null, 2)}\n\nNormalized tables:\n${JSON.stringify(result.normalized, null, 2)}`;
        return { content: [{ type: "text", text }], structuredContent: { comparison, ...result } };
      } catch (e) {
        return failed(e);
      }
    },
  );

  // ---------- list_orders ----------
  // An MCP Apps tool: _meta.ui.resourceUri tells the host which widget to show with the result.
  // The handler still returns only data (a text summary plus structuredContent), never HTML, so a
  // host without widgets shows the text and loses nothing.
  registerAppTool(
    server,
    "list_orders",
    {
      _meta: { ui: { resourceUri: WIDGETS.ordersTable.uri } },
      description:
        "Show the signed-in company's individual orders as an interactive table, newest first, one page at a time: each order's number, date, customer, number of lines and total. Use this when the user wants to see, browse or check specific orders, for example 'show my orders from last week' or 'did Acme's order go through?'. Filter by date range, customer or product (get the IDs from list_customers or list_products; never guess one). If the result has a nextCursor, pass it back as cursor with the same filters for the next page. For counts, totals, rankings or trends, use get_sales_summary instead, even for one customer or one month.",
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
      outputSchema: listOrdersOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ from, to, customerId, productId, limit, cursor }) => {
      if (from && to && from > to) return userError("from must be on or before to.");
      const after = cursor === undefined ? null : decodeCursor(cursor);
      if (cursor !== undefined && !after) {
        return userError("That cursor is not valid. Call list_orders again without a cursor to start from the first page.");
      }
      try {
        const result = await listOrders(env, tenant, {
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
  // Shown with the SalesChart widget. The handler is unchanged: data only, never HTML.
  registerAppTool(
    server,
    "get_sales_summary",
    {
      _meta: { ui: { resourceUri: WIDGETS.salesChart.uri } },
      description:
        "Sales totals for the signed-in company, shown as a bar chart: the number of orders, units and revenue per month, per product or per customer, plus a grand total for the whole date range. Use this whenever the user asks how many, how much, which is best or how sales changed, for example 'revenue by month this year', 'my top 5 products' or 'how many orders did Acme place last month' (by customer, with that month as from and to, and limit 24 so smaller customers are included). Months are newest first; products and customers are highest revenue first. Use list_orders instead only when the user wants to see the individual orders.",
      inputSchema: z.object({
        by: z.enum(SUMMARY_GROUPINGS).describe("How to group the totals"),
        from: isoDate.optional().describe("Earliest order date to include, YYYY-MM-DD"),
        to: isoDate.optional().describe("Latest order date to include, YYYY-MM-DD"),
        limit: z.number().int().min(1).max(24).default(12).describe("How many groups to return, 1 to 24"),
      }),
      outputSchema: salesSummaryOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ by, from, to, limit }) => {
      if (from && to && from > to) return userError("from must be on or before to.");
      try {
        const { groups, grandTotal } = await salesSummary(env, tenant, { by, from: from ?? null, to: to ?? null, limit });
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
        const products = await listProducts(env, tenant, { name: name ?? null, limit });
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
        const customers = await listCustomers(env, tenant, { name: name ?? null, limit });
        const text = customers.length === 0
          ? "No customers match. Try a shorter part of the name, or leave the name out."
          : customers.map((c) => `customer ${c.customer_id}: ${c.name} (${c.city})`).join("\n");
        return { content: [{ type: "text", text }], structuredContent: { customers } };
      } catch (e) {
        return failed(e);
      }
    },
  );

  // ---------- open_order_form ----------
  // Read-only: it only reads the company's customers and products and shows them in the
  // OrderForm widget. Nothing is ordered here. When the user presses "Place order", the widget
  // asks the host to call create_order; the host calls it over its own signed-in connection, so
  // the server checks that call as the user, exactly like a create_order from the model.
  registerAppTool(
    server,
    "open_order_form",
    {
      _meta: { ui: { resourceUri: WIDGETS.orderForm.uri } },
      description:
        "Open an interactive order form in which the user chooses a customer, products and quantities and places the order themselves. Use this whenever the user wants to place or start an order, for example 'order 5 widgets for Acme' or 'I need to place an order'. This tool orders nothing: only the user pressing Place order in the form creates the order, so never call create_order for the same order afterwards. The form lists at most 50 customers and 50 products. When the user names a customer, pass part of the name as customerSearch; when they name one product, pass part of its name as productSearch. Then the ones they mean are in the form even if the company has more than 50. Pre-fill customerId and items only with IDs from list_customers or list_products; the form drops any pre-filled ID that isn't in its list. If the host can't show the form, confirm the order with the user in the chat and use create_order.",
      inputSchema: openOrderFormInputSchema,
      outputSchema: openOrderFormOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ customerSearch, productSearch, customerId, items }) => {
      try {
        // One more than the form shows, to know whether there are more.
        const customers = await listCustomers(env, tenant, { name: customerSearch ?? null, limit: FORM_LIST_LIMIT + 1 });
        const products = await listProducts(env, tenant, { name: productSearch ?? null, limit: FORM_LIST_LIMIT + 1 });
        const result = {
          customers: customers.slice(0, FORM_LIST_LIMIT),
          products: products.slice(0, FORM_LIST_LIMIT),
          customersTruncated: customers.length > FORM_LIST_LIMIT,
          productsTruncated: products.length > FORM_LIST_LIMIT,
          // Only the IDs the caller sent, echoed back. The widget selects them only if they are in
          // the lists above, which hold this company's rows alone.
          prefill: { customerId: customerId ?? null, items: items ?? [] },
        };
        const more = (truncated: boolean, what: string) =>
          truncated ? ` (the first ${FORM_LIST_LIMIT}; search by name to narrow the ${what})` : "";
        const text =
          `Opened the order form with ${result.customers.length} customers${more(result.customersTruncated, "customers")} and ` +
          `${result.products.length} products${more(result.productsTruncated, "products")}. Nothing has been ordered yet. ` +
          "If the form is shown, the user places the order in it: don't call create_order for this order yourself. " +
          "If no form can be shown, confirm the order with the user and use create_order.\n" +
          result.customers.map((c) => `customer ${c.customer_id}: ${c.name} (${c.city})`).join("\n") +
          (result.customers.length ? "\n" : "") +
          result.products.map((p) => `product ${p.product_id}: ${p.name}, list price ${p.list_price}`).join("\n");
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (e) {
        return failed(e);
      }
    },
  );

  // ---------- create_order ----------
  // Not linked to a widget: the OrderForm calls it through the host, and the model can still call
  // it directly. Either way the input is checked here with the same schema.
  server.registerTool(
    "create_order",
    {
      description:
        "Create one order directly, without the order form. When the user asks to place an order, prefer open_order_form, so they choose and confirm it themselves. Use create_order only when the user has confirmed the exact customer, products and quantities in the chat, or the form can't be shown, and never for an order the user already placed in the form. Create one order for the signed-in company: a customer, an optional order date (default today, never in the future) and 1 to 20 lines of product and quantity. Each line's unit price is copied from the product's current list price. The order and all its lines are saved together or not at all. Get customerId from list_customers and each productId from list_products (search by name); never guess an ID. Confirm the customer, products and quantities with the user before calling this.",
      inputSchema: createOrderInputSchema,
      outputSchema: createOrderOutputSchema,
      // Not read-only, but not destructive either: it only adds rows. Not idempotent:
      // calling it twice creates two orders.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customerId, orderDate, items }) => {
      if (orderDate && orderDate > latestAllowedDate()) {
        return userError("orderDate must not be in the future.");
      }
      try {
        const result = await createOrder(env, tenant, { customerId, orderDate: orderDate ?? null, items });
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

  // ---------- Search by meaning (step 8) ----------
  // Every search embeds the text with the same model as the stored vectors, then looks only at
  // the signed-in company's rows (forTenant + row-level security). Below the threshold the tool
  // abstains: it returns nothing rather than the closest wrong rule.

  // The embeddings model didn't answer, or answered wrongly (src/embed.ts fails loudly). Not an
  // abstention: the policies were never searched, so the model must not say "not covered".
  function searchFailed(e: unknown) {
    if (!(e instanceof EmbeddingError)) return failed(e);
    tenantLog(tenant, "error", "tool error, code: embedding");
    return {
      isError: true,
      content: [{
        type: "text" as const,
        text: "Search by meaning is unavailable right now (the embeddings model didn't answer), so nothing was searched. Try again in a moment; don't tell the user the policies don't cover it.",
      }],
    };
  }

  const passageSchema = z.object({
    document: z.string(), title: z.string(), line: z.number(), content: z.string(), similarity: z.number(),
  });

  server.registerTool(
    "search_sales_policy",
    {
      description:
        `Search the signed-in company's own sales policies (discounts, returns, credit terms and any documents its admins added) by meaning, for a question in the user's own words. Returns up to ${POLICY_RESULTS} matching rules, each with its document, line and similarity. Answer ONLY from the rules returned, and cite the document and line of every rule you use, for example "(discounts, line 3)". If the result has abstained: true, the company's policies don't cover the question: say so plainly and suggest asking a manager; never answer it from general knowledge or from another company's practice.`,
      inputSchema: z.object({
        question: z.string().trim().min(3).max(500).describe("The user's policy question, in their own words"),
      }),
      outputSchema: z.object({
        abstained: z.boolean(),
        passages: z.array(passageSchema),
        threshold: z.number(),
        message: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      try {
        const r = await searchPolicy(env, tenant, question);
        const message = r.abstained
          ? "The company's policies don't cover this question: no rule is close enough. Tell the user the policies don't answer it and suggest they ask their manager. Don't answer from general knowledge."
          : "Answer only from these rules, and cite the document and line of each rule you use.";
        const text = r.abstained
          ? message
          : `${message}\n` + r.hits.map((h) => `[${h.document}, line ${h.line}] (similarity ${h.similarity}) ${h.content}`).join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: { abstained: r.abstained, passages: r.hits, threshold: r.threshold, message },
        };
      } catch (e) {
        return searchFailed(e);
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      description:
        "Find the signed-in company's products by meaning, from a description of what the user needs (for example 'something for making chai' or 'a staple for daal'), using each product's catalogue description. Returns the closest products with product_id, name, category, list price, description and similarity. Mention only products returned here. If abstained is true, the catalogue has nothing close enough: say so and don't suggest products it doesn't list. For an exact product name use list_products instead.",
      inputSchema: z.object({
        description: z.string().trim().min(3).max(300).describe("What the user is looking for, in their own words"),
        limit: z.number().int().min(1).max(10).default(5).describe("How many products to return at most, 1 to 10"),
      }),
      outputSchema: z.object({
        abstained: z.boolean(),
        products: z.array(z.object({
          product_id: z.number(), name: z.string(), category: z.string(), list_price: z.number(),
          description: z.string(), similarity: z.number(),
        })),
        threshold: z.number(),
        message: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ description, limit }) => {
      try {
        const r = await findProducts(env, tenant, description, limit);
        const message = r.abstained
          ? "No product in the company's catalogue is close enough to this description. Say so; don't suggest products the catalogue doesn't list."
          : "These are the company's closest products. Mention only these.";
        const text = r.abstained
          ? message
          : `${message}\n` + r.hits.map((p) => `product ${p.product_id}: ${p.name} (${p.category}), list price ${p.list_price}, similarity ${p.similarity}: ${p.description}`).join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: { abstained: r.abstained, products: r.hits, threshold: r.threshold, message },
        };
      } catch (e) {
        return searchFailed(e);
      }
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      description:
        `Admin only. Add a policy document to the signed-in company, or replace the company's existing document with the same documentId. Write the text as numbered rules, one per line ("1. ...", "2. ..."); an indented line continues the rule above, and other lines are ignored. Each rule becomes one searchable passage, cited by its line. Replacing removes the old version's rules for good, so if the document may already exist, confirm with the user before replacing it. At most ${POLICY_LIMITS.maxRules} rules, ${POLICY_LIMITS.maxRuleChars} characters per rule and ${POLICY_LIMITS.maxDocumentChars} characters in all. Members get a 403 error.`,
      inputSchema: z.object({
        documentId: z.string().regex(/^[a-z0-9-]{1,64}$/, "documentId must be 1-64 of lowercase a-z, 0-9 and -")
          .describe("Short name for the document, for example 'returns' or 'delivery-zones'. Reusing one replaces that document."),
        title: z.string().trim().min(1).max(POLICY_LIMITS.maxTitleChars).describe("The document's title, for example 'Returns'"),
        // A little over the limit, so a long document gets the clear message below, not a schema error.
        text: z.string().min(1).max(POLICY_LIMITS.maxDocumentChars + 1).describe("The document: numbered rules, one per line"),
      }),
      outputSchema: z.object({
        documentId: z.string(),
        title: z.string(),
        version: z.number(),
        passages: z.number(),
        replaced: z.boolean(),
        replacedPassages: z.number(),
      }),
      // Destructive: replacing a document deletes its previous rules. Idempotent: the same call
      // twice leaves the same rules (only the version number rises).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ documentId, title, text }) => {
      if (!isAdmin(tenant)) return forbidden("add or replace policy documents");
      try {
        const r = await addPolicyDocument(env, tenant, { documentId, title, text });
        if (!r.ok) return userError(`The document was not saved: ${r.reason}. Nothing was changed.`);
        const summary =
          `${r.replaced ? `Replaced "${r.documentId}" (it had ${r.replacedPassages} rules) with version ${r.version}` : `Added "${r.documentId}"`}: ` +
          `${r.passages.length} rules, now searchable with search_sales_policy (lines ${r.passages.map((p) => p.line).join(", ")}).`;
        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            documentId: r.documentId, title: r.title, version: r.version, passages: r.passages.length,
            replaced: r.replaced, replacedPassages: r.replacedPassages,
          },
        };
      } catch (e) {
        if (e instanceof EmbeddingError) {
          tenantLog(tenant, "error", "tool error, code: embedding");
          return userError("The document was not saved: the embeddings model didn't answer. Try again in a moment. Nothing was changed.");
        }
        return failed(e);
      }
    },
  );

  // ---------- Company: people and settings (phase 3) ----------
  // All of these act on the company in the tenant context. None takes a company or user ID: a
  // person is named by email, and only ever looked up among this company's members.

  server.registerTool(
    "list_company_members",
    {
      description: "Admin only. List the people in your company with their roles. Members get a 403 error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      if (!isAdmin(tenant)) return forbidden("list members");
      try {
        const members = await listMembers(env, tenant);
        const text = members.map((m) => `${m.name} (${m.email}): ${m.role}`).join("\n");
        return { content: [{ type: "text", text }], structuredContent: { members } };
      } catch (e) {
        return failed(e, "company directory");
      }
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      description:
        "List the companies the signed-in user belongs to, their role in each, and which one this connection works in (current: true). Every other tool works only in the current company. To work in a different company, the user must disconnect the connector and connect again, choosing that company; no tool can switch companies.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.string(), current: z.boolean() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const companies = await listMyCompanies(env, tenant);
        const text = companies
          .map((c) => `${c.name}: ${c.role}${c.current ? " (this connection works in this company)" : ""}`)
          .join("\n");
        return { content: [{ type: "text", text }], structuredContent: { companies } };
      } catch (e) {
        return failed(e, "company directory");
      }
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      description:
        "Get the signed-in company's settings: its currency (ISO code), the month its fiscal year starts (1 to 12) and its large-sale threshold. Use these to label amounts, to work out fiscal quarters and years, and to decide which sales count as large.",
      inputSchema: z.object({}),
      outputSchema: z.object({ settings: settingsSchema }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const { settings } = await getSettings(env, tenant);
        return { content: [{ type: "text", text: settingsText(settings) }], structuredContent: { settings } };
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      description:
        "Admin only. Change one or more of the signed-in company's settings: currency, fiscalYearStartMonth, salesThreshold. Fields left out keep their current values. Returns the previous and new values, so a change can be set back. Confirm the new values with the user before calling this. Members get a 403 error.",
      inputSchema: settingsValuesSchema.partial(),
      outputSchema: z.object({ previous: settingsSchema, settings: settingsSchema }),
      // It overwrites values, but only the company's own three settings, and the result carries
      // the old values so the change can be undone with one more call: not destructive.
      // Idempotent: the same call twice leaves the same settings.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (changes) => {
      if (!isAdmin(tenant)) return forbidden("change company settings");
      if (Object.values(changes).every((v) => v === undefined)) {
        return userError("Give at least one of currency, fiscalYearStartMonth or salesThreshold. Nothing was changed.");
      }
      try {
        const { previous, settings } = await updateSettings(env, tenant, changes);
        const text = `Saved. Now: ${settingsText(settings)}\nBefore: ${settingsText(previous)}`;
        return { content: [{ type: "text", text }], structuredContent: { previous, settings } };
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      description:
        "Admin only. Invite someone to the signed-in company by email, as a member or an admin. This server sends NO email: it returns an acceptance link, which the admin must pass on to the person themselves. The person signs in (or creates an account) with that exact email, verifies it, and opens the link to join. Inviting the same email again while an invitation is pending renews it. Members get a 403 error.",
      inputSchema: z.object({
        email: z.email().max(254).describe("The email address of the person to invite"),
        role: z.enum(INVITABLE_ROLES).default("member").describe("Their role once they accept: member or admin"),
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.enum(INVITABLE_ROLES),
        expiresAt: z.string(),
        acceptUrl: z.string(),
        renewed: z.boolean(),
      }),
      // Adds (or renews) one pending invitation and nothing else. Repeating it doesn't add another.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }) => {
      if (!isAdmin(tenant)) return forbidden("invite people");
      try {
        const r = await inviteMember(env, tenant, { email, role });
        if (!r.ok) return userError(`${email} is already a member of your company. Nothing was changed.`);
        const acceptUrl = `${env.BETTER_AUTH_URL}/accept-invitation?id=${encodeURIComponent(r.invitationId)}`;
        const text =
          `${r.reused ? "Renewed the pending invitation" : "Invited"} ${r.email} as ${r.role}, valid until ${r.expiresAt}. ` +
          `No email was sent: give them this link yourself: ${acceptUrl}\n` +
          "They must sign in with that exact email address, and the address must be verified, before the link works.";
        return {
          content: [{ type: "text", text }],
          structuredContent: { email: r.email, role: r.role, expiresAt: r.expiresAt, acceptUrl, renewed: r.reused },
        };
      } catch (e) {
        return failed(e, "company directory");
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      description:
        "Admin only. Remove a person from the signed-in company, by their email. Their account and any other companies they belong to are not affected; they lose access to this company on their next request. The company's last admin can't be removed. This can't be undone except by inviting them again, so confirm the exact person with the user before calling it. Members get a 403 error.",
      inputSchema: z.object({
        email: z.email().max(254).describe("The email address of the member to remove, as list_company_members shows it"),
      }),
      outputSchema: z.object({ removed: z.string() }),
      // Destructive: it deletes a membership. Idempotent: a second call removes nothing more.
      // NOTE: no confirmation step yet. The elicitation confirmation bound to company, user and
      // arguments arrives in step 16 (TENANCY.md, known limits).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }) => {
      if (!isAdmin(tenant)) return forbidden("remove people");
      try {
        const r = await removeMember(env, tenant, email);
        if (!r.ok) {
          return userError(
            r.reason === "last_admin"
              ? `${email} is the company's last admin and can't be removed. Make someone else an admin first.`
              : `No member of your company has the email ${email}. Check it with list_company_members. Nothing was changed.`,
          );
        }
        return {
          content: [{ type: "text", text: `Removed ${r.email} from your company.` }],
          structuredContent: { removed: r.email },
        };
      } catch (e) {
        return failed(e, "company directory");
      }
    },
  );

  return server;
}
