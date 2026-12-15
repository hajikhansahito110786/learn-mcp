// Coverage: every tool, resource and prompt the real server lists must have a cross-tenant case.
//
// It asks the server itself (tools/list, resources/list, resources/templates/list, prompts/list),
// so a new entry is caught the moment it is registered, and compares that with the lists in
// helpers.ts. tools.spec.ts in turn fails if a listed tool has no case. Needs no Neon database.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import {
  ORG_A, PROMPTS_WITH_CASES, RESOURCES_WITH_CASES, TOOLS_WITH_CASES,
  resetLocalAuth, tenantFor,
} from "./helpers";
import { connectAs } from "../mcp-client";

let client: Client;

beforeAll(async () => {
  await resetLocalAuth();
  // Listing touches no database, so the plain test env is enough here.
  client = await connectAs(await tenantFor("matrix-alice", ORG_A));
});

afterAll(async () => {
  await client?.close();
});

// Follows nextCursor so a long list can't hide an entry on page two.
async function allPages<T>(page: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const r = await page(cursor);
    out.push(...r.items);
    if (!r.nextCursor) return out;
    cursor = r.nextCursor;
  }
  throw new Error("more than 100 pages: is the server returning the same cursor?");
}

function missingAndStale(listed: string[], covered: readonly string[]) {
  return {
    withoutACase: listed.filter((n) => !covered.includes(n)).sort(),
    caseForSomethingGone: covered.filter((n) => !listed.includes(n)).sort(),
  };
}

describe("every entry the server lists has a cross-tenant case", () => {
  it("tools", async () => {
    const tools = await allPages(async (cursor) => {
      const r = await client.listTools(cursor ? { cursor } : undefined);
      return { items: r.tools.map((t) => t.name), nextCursor: r.nextCursor };
    });
    expect(tools.length, "the server listed no tools: wrong server?").toBeGreaterThan(0);
    // Add the tool to TOOLS_WITH_CASES in helpers.ts and its cases to tools.spec.ts.
    expect(missingAndStale(tools, TOOLS_WITH_CASES)).toEqual({ withoutACase: [], caseForSomethingGone: [] });
  });

  it("resources and resource templates", async () => {
    // A server with no resources doesn't declare the capability and may refuse the list call,
    // so an undeclared capability counts as an empty list. Declared means it must list cleanly.
    const declared = client.getServerCapabilities()?.resources !== undefined;
    const uris: string[] = [];
    if (declared) {
      uris.push(
        ...(await allPages(async (cursor) => {
          const r = await client.listResources(cursor ? { cursor } : undefined);
          return { items: r.resources.map((x) => x.uri), nextCursor: r.nextCursor };
        })),
        ...(await allPages(async (cursor) => {
          const r = await client.listResourceTemplates(cursor ? { cursor } : undefined);
          return { items: r.resourceTemplates.map((x) => x.uriTemplate), nextCursor: r.nextCursor };
        })),
      );
    }
    // Add the URI (or template) to RESOURCES_WITH_CASES in helpers.ts and a cross-tenant case
    // that reads it as company A with company B's identifiers.
    expect(missingAndStale(uris, RESOURCES_WITH_CASES)).toEqual({ withoutACase: [], caseForSomethingGone: [] });
  });

  it("prompts", async () => {
    const declared = client.getServerCapabilities()?.prompts !== undefined;
    const names = declared
      ? await allPages(async (cursor) => {
          const r = await client.listPrompts(cursor ? { cursor } : undefined);
          return { items: r.prompts.map((p) => p.name), nextCursor: r.nextCursor };
        })
      : [];
    // Add the name to PROMPTS_WITH_CASES in helpers.ts and a cross-tenant case for it.
    expect(missingAndStale(names, PROMPTS_WITH_CASES)).toEqual({ withoutACase: [], caseForSomethingGone: [] });
  });
});
