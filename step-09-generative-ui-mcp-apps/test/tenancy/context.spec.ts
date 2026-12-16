// The tenant context, end to end: the company comes only from the token, membership is re-checked
// on every request, and the tools then reach Neon (as stockroom_connector) for that company only.
//
// "A request" here is what index.ts does for every call to /mcp: resolveTenant from the token
// claims against D1, then a fresh server for that tenant. OAuth itself is skipped (the claims are
// given directly), and D1 is the local test simulator; Neon is real: the shared database via
// CONNECTOR_DATABASE_URL, and company D's dedicated database via the HYPERDRIVE_DEDICATED binding.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { resolveTenant, type TenantContext } from "../../src/tenant";
import { latestAllowedDate } from "../../src/schemas";
import { buildCreateOrderArgs } from "../../widgets/logic/order-form";
import {
  B_ONLY_ID, MARK_A, MARK_B, MARK_D, ORG_A, ORG_B, ORG_D, ORG_EMPTY, asCompany,
  callOk, connectAsTenant, dump, expectNoCompanyB, expectNoneOf, requireSeeded, resetLocalAuth, structured, tenantFor,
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

  it("refuses a shared company's admin holding a token for the dedicated company, and the reverse", async () => {
    expect(await request("matrix-alice", ORG_D)).toEqual({ refused: "not_a_member" });
    expect(await request("matrix-erin", ORG_A)).toEqual({ refused: "not_a_member" });
  });

  it("gives a person in every company exactly the company their token names, in that company's database", async () => {
    // Dana is in A and B (shared database) and D (dedicated database).
    for (const [org, mark] of [[ORG_A, MARK_A], [ORG_B, MARK_B], [ORG_D, MARK_D]] as const) {
      const r = await request("matrix-dana", org);
      if (!("names" in r)) throw new Error(`dana should resolve in ${org}`);
      expect(r.names.length, org).toBeGreaterThan(0);
      expect(r.names.every((n) => n.startsWith(mark)), org).toBe(true);
    }
  });

  it("refuses a company whose tier row is missing: never routed to the shared database", async () => {
    await env.AUTH_DB.prepare('DELETE FROM "tenant" WHERE "org_id" = ?').bind(ORG_D).run();
    expect(await request("matrix-erin", ORG_D)).toEqual({ refused: "unknown_tier" });
    expect(await request("matrix-dana", ORG_D)).toEqual({ refused: "unknown_tier" });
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

  it("a context for a company with no rows sees nothing, on either tier, even if one were ever built", async () => {
    // resolveTenant would refuse these (no membership); built by hand to show each database fails closed.
    for (const tier of ["shared", "dedicated"] as const) {
      const ghost: TenantContext = { orgId: ORG_EMPTY, userId: "matrix-alice", role: "admin", tier, requestId: "r" };
      client = await connectAsTenant(ghost);
      for (const name of ["list_customers", "list_products", "list_orders"]) {
        const result = await callOk(client, name, {});
        expectNoneOf([MARK_A, MARK_B, MARK_D], result, `${name} as an empty ${tier} company`);
      }
      await client.close();
      client = undefined;
    }
  });

  it("a shared company's context built with the dedicated tier sees none of its own or anyone's rows", async () => {
    // Again impossible through resolveTenant (A's tier row says shared): it shows that A's rows are
    // not in the dedicated database at all, and RLS there shows A nothing of D's.
    const wrongTier: TenantContext = { orgId: ORG_A, userId: "matrix-alice", role: "admin", tier: "dedicated", requestId: "r" };
    client = await connectAsTenant(wrongTier);
    for (const name of ["list_customers", "list_products", "list_orders"]) {
      const result = await callOk(client, name, {});
      expectNoneOf([MARK_A, MARK_B, MARK_D], result, `${name} as A routed to the dedicated database`);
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

  it("refuses a removed member of the dedicated company on their very next request", async () => {
    const before = await request("matrix-frank", ORG_D);
    expect("names" in before && before.names.every((n) => n.startsWith(MARK_D))).toBe(true);
    await removeMember("matrix-frank", ORG_D);
    expect(await request("matrix-frank", ORG_D)).toEqual({ refused: "not_a_member" });
  });

  it("removal from the dedicated company leaves the shared ones working, and never widens them", async () => {
    await removeMember("matrix-dana", ORG_D);
    expect(await request("matrix-dana", ORG_D)).toEqual({ refused: "not_a_member" });
    const asA = await request("matrix-dana", ORG_A);
    if (!("names" in asA)) throw new Error("dana should still resolve in company A");
    expect(asA.names.every((n) => n.startsWith(MARK_A))).toBe(true);
  });

  it("removal from one company leaves the other company working, and never widens it", async () => {
    await removeMember("matrix-dana", ORG_A);
    expect(await request("matrix-dana", ORG_A)).toEqual({ refused: "not_a_member" });
    const asB = await request("matrix-dana", ORG_B);
    if (!("names" in asB)) throw new Error("dana should still resolve in company B");
    expect(asB.names.every((n) => n.startsWith(MARK_B))).toBe(true);
  });

  // The order form, end to end: the member opens it, is removed, then presses "Place order". The
  // widget's create_order reaches the server as a new request with the same token claims, so it
  // is refused by resolveTenant before any server or tool runs, and nothing is ordered anywhere.
  for (const [user, org, mark] of [["matrix-bob", ORG_A, MARK_A], ["matrix-frank", ORG_D, MARK_D]] as const) {
    it(`refuses ${user}'s order form submit after removal from ${org}, and no company gains an order`, async () => {
      const counts = () => Promise.all([ORG_A, ORG_B, ORG_D].map((o) =>
        asCompany(o, async (db) => (await db.query<{ n: number }>("select count(*)::int as n from orders")).rows[0].n)));

      // Before removal: the form opens with the company's own customers and products.
      const before = await resolveTenant(env, { sub: user, org_id: org }, "req-form-open");
      if (!before.ok) throw new Error(`${user} should resolve in ${org}`);
      client = await connectAsTenant(before.tenant);
      const form = structured<{ customers: { customer_id: number; name: string }[]; products: { product_id: number }[] }>(
        await callOk(client, "open_order_form", {}),
      );
      await client.close();
      client = undefined;
      expect(form.customers.length).toBeGreaterThan(0);
      expect(form.customers.every((c) => c.name.startsWith(mark))).toBe(true);

      // The arguments the widget would send for the first customer and product it showed.
      const built = buildCreateOrderArgs(
        { customerId: form.customers[0].customer_id, orderDate: "", lines: [{ key: 1, productId: form.products[0].product_id, quantity: "1" }] },
        latestAllowedDate(),
      );
      if (!built.ok) throw new Error(built.errors.join(" "));
      const ordersBefore = await counts();

      await removeMember(user, org);

      // The submit, as the next request with the same claims: refused before any tool runs.
      const after = await resolveTenant(env, { sub: user, org_id: org }, "req-form-submit");
      expect(after.ok).toBe(false);
      if (!after.ok) expect(after.reason).toBe("not_a_member");
      expect(await counts()).toEqual(ordersBefore);
    });
  }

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
