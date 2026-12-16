// The widgets as the server offers them (step 9), through the real MCP server and the official
// client. Needs no database: listing tools and reading ui:// resources touch no business data.
//
// What these tests prove:
// - each widget tool points (_meta.ui.resourceUri) at a ui:// resource the server really serves,
//   with the MCP Apps mime type, and the served HTML is exactly the built file;
// - the HTML is self-contained (no outside scripts or styles that the host's CSP would block);
// - no tenant data is baked into a widget: two different companies and users read byte-identical
//   HTML, so data can only reach a widget as a tool result the server checked as the user;
// - each widget stays under its size limit.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { WIDGETS } from "../src/widgets";
import type { TenantContext } from "../src/tenant";
import { connectAs } from "./mcp-client";

const bundles = (env as unknown as { TEST_WIDGET_BUNDLES: Record<string, string> }).TEST_WIDGET_BUNDLES;

// The tool each widget belongs to, and the file its HTML is built into.
const LINKS = [
  { tool: "list_orders", widget: WIDGETS.ordersTable, file: "dist/widgets/orders-table.html" },
  { tool: "get_sales_summary", widget: WIDGETS.salesChart, file: "dist/widgets/sales-chart.html" },
  { tool: "open_order_form", widget: WIDGETS.orderForm, file: "dist/widgets/order-form.html" },
];

// Measured on 2026-12-16: orders-table.html 878 KB, sales-chart.html 879 KB, order-form.html 885 KB
// (215 to 217 KB gzipped each). Our own code is a small part of each; the rest is zod (444 KB,
// about 250 KB of it zod's translations for 40+ languages, which the MCP SDK's use of zod keeps in
// the bundle), react-dom (205 KB) and @modelcontextprotocol/client (159 KB, which ext-apps builds
// on), repeated in every widget. A widget growing past 1 MB means something new and large
// came in: look at it before raising this.
const MAX_WIDGET_BYTES = 1024 * 1024;

// Two different companies, users, roles and tiers. Nothing here reaches a database: createServer
// only registers tools and resources, and these tests call neither a data tool nor the router.
const COMPANY_A: TenantContext = { orgId: "org-widgets-a", userId: "user-a", role: "admin", tier: "shared", requestId: "req-a" };
const COMPANY_D: TenantContext = { orgId: "org-widgets-d", userId: "user-d", role: "member", tier: "dedicated", requestId: "req-d" };

let clients: Client[] = [];
async function connect(tenant: TenantContext) {
  const client = await connectAs(tenant);
  clients.push(client);
  return client;
}
afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients = [];
});

async function readWidget(client: Client, uri: string) {
  const { contents } = await client.readResource({ uri });
  expect(contents).toHaveLength(1);
  const [content] = contents;
  expect(content.uri).toBe(uri);
  expect(content.mimeType).toBe(RESOURCE_MIME_TYPE);
  expect("text" in content).toBe(true);
  return String((content as { text: string }).text);
}

describe("widget tools point at ui:// resources the server serves", () => {
  it("each widget tool declares its widget in _meta.ui.resourceUri", async () => {
    const { tools } = await (await connect(COMPANY_A)).listTools();
    for (const { tool, widget } of LINKS) {
      const t = tools.find((x) => x.name === tool);
      expect(t, `${tool} is listed`).toBeDefined();
      expect((t?._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri).toBe(widget.uri);
    }
  });

  it("every resourceUri any tool declares is a resource in resources/list, with the MCP Apps mime type", async () => {
    const client = await connect(COMPANY_A);
    const { tools } = await client.listTools();
    const { resources } = await client.listResources();
    const declared = tools
      .map((t) => (t._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri)
      .filter((u): u is string => typeof u === "string");
    expect(declared.length).toBeGreaterThanOrEqual(LINKS.length); // never passes on an empty list
    for (const uri of declared) {
      const r = resources.find((x) => x.uri === uri);
      expect(r, `${uri} is listed`).toBeDefined();
      expect(r?.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(uri).toMatch(/^ui:\/\/stockroom\/[a-z-]+\.v\d+\.html$/);
    }
  });

  it("resources/read serves exactly the built file", async () => {
    const client = await connect(COMPANY_A);
    for (const { widget, file } of LINKS) {
      expect(bundles[file], `${file} was built`).toBeDefined();
      expect(await readWidget(client, widget.uri)).toBe(bundles[file]);
    }
  });

  it("open_order_form only reads (the form orders nothing until the user submits it)", async () => {
    const { tools } = await (await connect(COMPANY_A)).listTools();
    const t = tools.find((x) => x.name === "open_order_form");
    expect(t?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
  });

  it("create_order has no widget: the order form calls it through the host, as the signed-in user", async () => {
    const { tools } = await (await connect(COMPANY_A)).listTools();
    const t = tools.find((x) => x.name === "create_order");
    expect(t, "create_order is listed").toBeDefined();
    expect(t?._meta?.ui).toBeUndefined();
    expect(t?._meta?.["ui/resourceUri"]).toBeUndefined();
    expect(t?.annotations?.readOnlyHint).toBe(false);
  });

  it("no widget resource declares CSP domains, so the host blocks every outside origin", async () => {
    const client = await connect(COMPANY_A);
    const { resources } = await client.listResources();
    for (const { widget } of LINKS) {
      const listed = resources.find((x) => x.uri === widget.uri);
      expect((listed?._meta as { ui?: { csp?: unknown } } | undefined)?.ui?.csp).toBeUndefined();
      const { contents } = await client.readResource({ uri: widget.uri });
      expect((contents[0]._meta as { ui?: { csp?: unknown } } | undefined)?.ui?.csp).toBeUndefined();
    }
  });
});

describe("no tenant data in a widget", () => {
  it("two companies (and users, roles, tiers) read byte-identical HTML that names neither of them", async () => {
    const a = await connect(COMPANY_A);
    const d = await connect(COMPANY_D);
    for (const { widget } of LINKS) {
      const asA = await readWidget(a, widget.uri);
      const asD = await readWidget(d, widget.uri);
      expect(asA).toBe(asD);
      for (const t of [COMPANY_A, COMPANY_D]) {
        expect(asA).not.toContain(t.orgId);
        expect(asA).not.toContain(t.userId);
      }
    }
  });
});

describe("each built widget is one self-contained file", () => {
  it("loads no outside script, stylesheet, frame or base URL", () => {
    expect(Object.keys(bundles).length).toBeGreaterThanOrEqual(LINKS.length);
    for (const [file, html] of Object.entries(bundles)) {
      expect(html.startsWith("<!doctype html>"), file).toBe(true);
      expect(html, file).not.toMatch(/<script[^>]*\bsrc\s*=/i);
      expect(html, file).not.toMatch(/<link\b/i);
      expect(html, file).not.toMatch(/<iframe\b/i);
      expect(html, file).not.toMatch(/<base\b/i);
      // @import and url() are CSS loads, so they are checked in the inlined stylesheet. (In the
      // script, a URL is only a string or a URL object; any network call from JavaScript is
      // caught by the forbidden-API checks in architecture.spec.ts.)
      const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);
      expect(styles.length, `${file} has its stylesheet inlined`).toBe(1);
      for (const css of styles) {
        expect(css, file).not.toMatch(/@import\b/i);
        expect(css, file).not.toMatch(/url\(\s*["']?\s*(https?:)?\/\//i);
      }
      // One inline module script and no other script element. Inside it, text such as react-dom's
      // "<script><\/script>" string is harmless as long as nothing ends the tag early ("</script")
      // or switches the parser into its escaped mode ("<!--").
      const scripts = [...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)];
      expect(scripts.length, file).toBe(1);
      const body = scripts[0][1];
      expect(body, file).not.toMatch(/<\/script/i);
      expect(body, file).not.toContain("<!--");
      expect(html.replace(scripts[0][0], ""), file).not.toMatch(/<script\b|<\/script/i);
      expect(html, file).toMatch(/<div id="root"><\/div>/);
    }
  });

  it(`stays under ${MAX_WIDGET_BYTES / 1024} KB each`, () => {
    for (const [file, html] of Object.entries(bundles)) {
      expect(new TextEncoder().encode(html).byteLength, file).toBeLessThanOrEqual(MAX_WIDGET_BYTES);
    }
  });
});

// ---------- Round 3: descriptions that let the model pick the right widget ----------
//
// The model chooses a tool from its description alone. These rules check the routing phrases (not
// the whole text, so the wording can still be polished): each widget tool says what it shows and
// points to its neighbour for the other cases. They check what the descriptions say, not what a
// model does; the test prompts in Claude and ChatGPT are the real test of that.
const ROUTING: Record<string, RegExp[]> = {
  list_orders: [/\btable\b/i, /individual orders/i, /counts, totals, rankings or trends, use get_sales_summary/i],
  get_sales_summary: [/\bbar chart\b/i, /how many, how much/i, /use list_orders instead only when the user wants to see the individual orders/i],
  open_order_form: [
    /order form/i,
    /this tool orders nothing/i,
    /places the order themselves/i,
    /never call create_order for the same order/i,
    /\bcustomerSearch\b/,
    /\bproductSearch\b/,
    /at most 50/i,
  ],
  create_order: [/prefer open_order_form/i, /never for an order the user already placed in the form/i],
  answer_business_question: [/use get_sales_summary instead/i],
};

// Host-specific names: a description that needs one isn't portable between Claude and ChatGPT.
const HOST_NAMES = /\bclaude\b|\bchatgpt\b|\bopenai\b|window\.openai|\banthropic\b/i;

function routingOffenders(descriptions: Record<string, string | undefined>): string[] {
  const offenders: string[] = [];
  for (const [tool, rules] of Object.entries(ROUTING)) {
    const text = descriptions[tool];
    if (text === undefined) {
      offenders.push(`${tool}: not listed`);
      continue;
    }
    for (const rule of rules) if (!rule.test(text)) offenders.push(`${tool}: missing ${rule}`);
  }
  return offenders;
}

// Every description string in a JSON Schema (tool parameters), nested ones included.
function schemaDescriptions(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(schemaDescriptions);
  if (!node || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([k, v]) =>
    k === "description" && typeof v === "string" ? [v] : schemaDescriptions(v),
  );
}

describe("descriptions route the model to the table, the chart or the form", () => {
  it("each widget tool says what it shows and points to its neighbour for the other cases", async () => {
    const { tools } = await (await connect(COMPANY_A)).listTools();
    const descriptions = Object.fromEntries(tools.map((t) => [t.name, t.description]));
    expect(routingOffenders(descriptions)).toEqual([]);
  });

  it("no tool or parameter description names a host (portable between Claude and ChatGPT)", async () => {
    const { tools } = await (await connect(COMPANY_A)).listTools();
    const offenders: string[] = [];
    for (const t of tools) {
      for (const text of [t.description ?? "", ...schemaDescriptions(t.inputSchema)]) {
        if (HOST_NAMES.test(text)) offenders.push(`${t.name}: ${text.slice(0, 60)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("open_order_form's pre-fill parameters say IDs must come from the list tools, and search keeps them in the form", async () => {
    const { tools } = await (await connect(COMPANY_A)).listTools();
    const props = (tools.find((t) => t.name === "open_order_form")?.inputSchema as { properties?: Record<string, { description?: string }> })
      ?.properties ?? {};
    expect(props.customerSearch?.description).toMatch(/more than 50/);
    expect(props.productSearch?.description).toMatch(/more than 50/);
    expect(props.customerId?.description).toMatch(/list_customers.*dropped/);
    expect(props.items?.description).toMatch(/list_products.*dropped/);
  });

  it("the check itself bites: a missing phrase, a missing tool or a host name fails", async () => {
    const { tools } = await (await connect(COMPANY_A)).listTools();
    const real = Object.fromEntries(tools.map((t) => [t.name, t.description]));
    const without = (tool: string, phrase: RegExp) => ({ ...real, [tool]: real[tool]?.replace(phrase, "") });
    expect(routingOffenders(without("open_order_form", /this tool orders nothing/i))).toHaveLength(1);
    expect(routingOffenders(without("list_orders", /use get_sales_summary/i))).toHaveLength(1);
    expect(routingOffenders(without("create_order", /prefer open_order_form/i))).toHaveLength(1);
    expect(routingOffenders({ ...real, get_sales_summary: undefined })).toEqual(["get_sales_summary: not listed"]);
    for (const bad of ["Works best in Claude.", "Use window.openai.callTool", "ChatGPT shows a card"]) {
      expect(HOST_NAMES.test(bad), bad).toBe(true);
    }
  });
});
