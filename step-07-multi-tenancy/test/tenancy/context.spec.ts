// The tenant context, end to end: the company comes only from the token, membership is re-checked
// on every request, and the tools then reach Neon (as stockroom_connector) for that company only.
//
// "A request" here is what index.ts does for every call to /mcp: resolveTenant from the token
// claims against D1, then a fresh server for that tenant. OAuth itself is skipped (the claims are
// given directly), and D1 is the local test simulator; Neon is real, via CONNECTOR_DATABASE_URL.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { resolveTenant, type TenantContext } from "../../src/tenant";
import {
  B_ONLY_ID, MARK_A, MARK_B, ORG_A, ORG_B, ORG_EMPTY,
  callOk, connectAsTenant, dump, expectNoCompanyB, requireSeeded, resetLocalAuth, structured, tenantFor,
  type MatrixUser,
} from "./helpers";

let client: Client | undefined;

beforeAll(requireSeeded);
beforeEach(resetLocalAuth);
afterEach(async () => {
  await client?.close();
  client = undefined;
});

// One request as index.ts handles it. Returns the refusal reason, or the customer names the
// user's company has (through the real list_customers tool).
async function request(user: MatrixUser, tokenOrgId: string): Promise<{ refused: string } | { names: string[] }> {
  const r = await resolveTenant(env, { sub: user, org_id: tokenOrgId }, "req-context-test");
  if (!r.ok) return { refused: r.reason };
  client = await connectAsTenant(r.tenant);
  const result = await callOk(client, "list_customers", { limit: 50 });
  await client.close();
  client = undefined;
  return { names: structured<{ customers: { name: string }[] }>(result).customers.map((c) => c.name) };
}

async function removeMember(user: MatrixUser, orgId: string) {
  await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(user, orgId).run();
}

describe("a company the user isn't in", () => {
  it("refuses A's admin holding a token that names company B", async () => {
    expect(await request("matrix-alice", ORG_B)).toEqual({ refused: "not_a_member" });
  });

  it("refuses a company that doesn't exist", async () => {
    expect(await request("matrix-alice", "test-matrix-c")).toEqual({ refused: "not_a_member" });
  });

  it("gives a person in both companies exactly the company their token names", async () => {
    const asA = await request("matrix-dana", ORG_A);
    const asB = await request("matrix-dana", ORG_B);
    if (!("names" in asA) || !("names" in asB)) throw new Error("dana should resolve in both companies");
    expect(asA.names.length).toBeGreaterThan(0);
    expect(asA.names.every((n) => n.startsWith(MARK_A))).toBe(true);
    expect(asB.names.length).toBeGreaterThan(0);
    expect(asB.names.every((n) => n.startsWith(MARK_B))).toBe(true);
  });

  it("ignores a company ID smuggled into tool arguments", async () => {
    client = await connectAsTenant(await tenantFor("matrix-alice", ORG_A));
    const smuggled = { orgId: ORG_B, org_id: ORG_B, companyId: ORG_B, tenant: ORG_B };
    const calls: [string, Record<string, unknown>][] = [
      ["list_customers", {}],
      ["list_products", {}],
      ["list_orders", { customerId: B_ONLY_ID }],
      ["get_sales_summary", { by: "customer" }],
      ["answer_business_question", { question: "best_customers" }],
    ];
    for (const [name, args] of calls) {
      // Whatever the SDK does with the extra keys (drop them or refuse the call), the answer
      // must never be company B's data.
      const result = await client.callTool({ name, arguments: { ...args, ...smuggled } });
      expectNoCompanyB(result, `${name} with a smuggled company`);
    }
  });

  it("a context for a company with no rows sees nothing, even if one were ever built", async () => {
    // resolveTenant would refuse this (no membership); built by hand to show the database fails closed.
    const ghost: TenantContext = { orgId: ORG_EMPTY, userId: "matrix-alice", role: "admin", tier: "shared", requestId: "r" };
    client = await connectAsTenant(ghost);
    for (const name of ["list_customers", "list_products", "list_orders"]) {
      const result = await callOk(client, name, {});
      expect(dump(result)).not.toContain(MARK_A);
      expect(dump(result)).not.toContain(MARK_B);
    }
  });
});

describe("access after removal", () => {
  it("refuses a removed member on their very next request, with the same token", async () => {
    const before = await request("matrix-bob", ORG_A);
    expect("names" in before && before.names.length > 0).toBe(true);

    await removeMember("matrix-bob", ORG_A);
    // Same claims as before: the token is still valid, the membership is not.
    expect(await request("matrix-bob", ORG_A)).toEqual({ refused: "not_a_member" });
  });

  it("removal from one company leaves the other company working, and never widens it", async () => {
    await removeMember("matrix-dana", ORG_A);
    expect(await request("matrix-dana", ORG_A)).toEqual({ refused: "not_a_member" });
    const asB = await request("matrix-dana", ORG_B);
    if (!("names" in asB)) throw new Error("dana should still resolve in company B");
    expect(asB.names.every((n) => n.startsWith(MARK_B))).toBe(true);
  });

  it("a demoted admin loses admin tools on the next request", async () => {
    client = await connectAsTenant(await tenantFor("matrix-alice", ORG_A));
    await callOk(client, "list_company_members", {});
    await client.close();

    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
      .bind("member", "matrix-alice", ORG_A).run();
    client = await connectAsTenant(await tenantFor("matrix-alice", ORG_A));
    const result = await client.callTool({ name: "list_company_members", arguments: {} });
    expect(result.isError).toBe(true);
    expect(dump(result)).toContain("403");
  });
});
