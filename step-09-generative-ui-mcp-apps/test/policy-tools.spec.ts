// The step 8 tools' refusals and failure paths, through the real MCP server. Needs no database:
// every case here must stop BEFORE the tool reaches Neon (the test env's Hyperdrive strings reach
// nothing, so a case that got that far would fail with "the sales database could not answer").
// The cross-tenant cases that do reach Neon are in test/tenancy/tools.spec.ts.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import { connectAs, textOf } from "./mcp-client";
import { ORG_A, resetLocalAuth, tenantFor, type MatrixUser } from "./tenancy/helpers";

// The test env with the real embedder selected and a fake AI binding.
function envWithAi(run: () => Promise<unknown>): Env {
  return Object.create(env, { EMBEDDER: { value: "workers-ai" }, AI: { value: { run } } }) as Env;
}

let client: Client | undefined;
async function connect(user: MatrixUser, serverEnv: Env = env): Promise<Client> {
  client = await connectAs(await tenantFor(user, ORG_A), serverEnv);
  return client;
}

beforeEach(resetLocalAuth);
afterEach(async () => {
  await client?.close();
  client = undefined;
});

describe("the step 8 tools as the model sees them", () => {
  it("are listed with the right annotations, and tell the model to cite and to abstain", async () => {
    const { tools } = await (await connect("matrix-alice")).listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.search_sales_policy.annotations).toMatchObject({ readOnlyHint: true });
    expect(byName.find_products.annotations).toMatchObject({ readOnlyHint: true });
    expect(byName.add_policy_document.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.search_sales_policy.description).toMatch(/cite the document and line/);
    expect(byName.search_sales_policy.description).toMatch(/abstained: true/);
  });
});

describe("add_policy_document refuses before anything is embedded or written", () => {
  it("refuses a member with a 403", async () => {
    const c = await connect("matrix-bob");
    const r = await c.callTool({ name: "add_policy_document", arguments: { documentId: "returns", title: "Returns", text: "1. Rule." } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("403");
  });

  it("explains a document with no numbered rules, a repeated rule, and one that is too long", async () => {
    const c = await connect("matrix-alice");
    const cases: [string, RegExp][] = [
      ["Returns are accepted within a fortnight.", /no numbered rules/],
      ["1. One.\n1. Again.", /rule 1 appears twice/],
      // 20,001 characters: one over the limit, but within the schema, so the clear message shows.
      [`1. ${"x".repeat(19_998)}`, /longer than 20000 characters/],
    ];
    for (const [text, reason] of cases) {
      const r = await c.callTool({ name: "add_policy_document", arguments: { documentId: "returns", title: "Returns", text } });
      expect(r.isError, text.slice(0, 30)).toBe(true);
      expect(textOf(r)).toMatch(reason);
      expect(textOf(r)).toContain("Nothing was changed");
    }
  });

  it("refuses a bad documentId and an over-long text at the schema", async () => {
    const c = await connect("matrix-alice");
    for (const args of [
      { documentId: "Returns Policy", title: "Returns", text: "1. Rule." },
      { documentId: "org:other:returns", title: "Returns", text: "1. Rule." },
      { documentId: "returns", title: "Returns", text: `1. ${"x".repeat(20_010)}` },
    ]) {
      const r = await c.callTool({ name: "add_policy_document", arguments: args });
      expect(r.isError, JSON.stringify(args).slice(0, 60)).toBe(true);
    }
  });

  it("saves nothing when the embeddings model fails, and says so", async () => {
    const c = await connect("matrix-alice", envWithAi(async () => { throw new Error("model down"); }));
    const r = await c.callTool({ name: "add_policy_document", arguments: { documentId: "returns", title: "Returns", text: "1. Rule." } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/not saved: the embeddings model didn't answer/);
  });
});

describe("a failed embedding is an error, never an abstention", () => {
  const failures: [string, () => Promise<unknown>][] = [
    ["the model throws", async () => { throw new Error("model down"); }],
    ["the model returns 768 numbers", async () => ({ data: [new Array(768).fill(0.1)] })],
    ["the model returns no vectors", async () => ({ request_id: "queued" })],
  ];
  for (const [what, run] of failures) {
    it(`search_sales_policy and find_products, when ${what}`, async () => {
      const c = await connect("matrix-alice", envWithAi(run));
      for (const [name, args] of [
        ["search_sales_policy", { question: "Can I give a new customer 15% off?" }],
        ["find_products", { description: "something for making chai" }],
      ] as const) {
        const r = await c.callTool({ name, arguments: args });
        expect(r.isError, name).toBe(true);
        expect(r.structuredContent, name).toBeUndefined(); // no "abstained" result at all
        expect(textOf(r), name).toMatch(/unavailable right now/);
        expect(textOf(r), name).toMatch(/don't tell the user the policies don't cover it/);
      }
    });
  }
});
