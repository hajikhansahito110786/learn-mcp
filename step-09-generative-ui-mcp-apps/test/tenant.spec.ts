// The tenant module: one context per request, from the verified token, re-checked in D1.
//
// These tests use only the LOCAL test D1 (migrations applied by apply-migrations.ts). They need
// no Neon database and no secrets, and they change nothing outside the test runtime.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import {
  isAdmin, newEnvelope, parseRole, resolveTenant, resolveTenantFor,
  tenantEnvelopeSchema, tenantKey, tenantObjectName,
  type TenantContext, type TenantResolution,
} from "../src/tenant";
import { connectAs, textOf } from "./mcp-client";

// Two companies. Alice is A's admin, Bob a member of A, Carol B's admin, and Dana a member of both.
const ORG_A = "org-test-a";
const ORG_B = "org-test-b";
const USERS = ["alice", "bob", "carol", "dana"];
const MEMBERS: [user: string, org: string, role: string][] = [
  ["alice", ORG_A, "admin"],
  ["bob", ORG_A, "member"],
  ["carol", ORG_B, "admin"],
  ["dana", ORG_A, "member"],
  ["dana", ORG_B, "member"],
];

async function resetAuthData() {
  const db = env.AUTH_DB;
  const now = new Date().toISOString();
  await db.batch([
    db.prepare('DELETE FROM "invitation"'),
    db.prepare('DELETE FROM "tenant"'),
    db.prepare('DELETE FROM "member"'),
    db.prepare('DELETE FROM "organization"'),
    db.prepare('DELETE FROM "user"'),
    ...USERS.map((u) =>
      db
        .prepare('INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt") VALUES (?,?,?,?,?,?)')
        .bind(u, u, `${u}@example.test`, 1, now, now),
    ),
    ...[ORG_A, ORG_B].map((o) =>
      db.prepare('INSERT INTO "organization" ("id","name","slug","createdAt") VALUES (?,?,?,?)').bind(o, o, o, now),
    ),
    ...MEMBERS.map(([u, o, role], i) =>
      db
        .prepare('INSERT INTO "member" ("id","organizationId","userId","role","createdAt") VALUES (?,?,?,?,?)')
        .bind(`m-${i}`, o, u, role, now),
    ),
    // Every company needs an explicit tier (migration 0003): both start shared.
    ...[ORG_A, ORG_B].map((o) =>
      db.prepare('INSERT INTO "tenant" ("org_id","tier") VALUES (?,?)').bind(o, "shared"),
    ),
  ]);
}

// Resolve and insist it worked; the error message says why if not.
async function resolveOk(sub: string, orgId: string): Promise<TenantContext> {
  const r = await resolveTenant(env, { sub, org_id: orgId }, "req-test");
  if (!r.ok) throw new Error(`expected ${sub} in ${orgId} to resolve, got ${r.reason}`);
  return r.tenant;
}

function refusal(r: TenantResolution): string | null {
  return r.ok ? null : r.reason;
}

// A context built by hand, for the pure helpers below.
function ctx(orgId: string, userId: string): TenantContext {
  return { orgId, userId, role: "member", tier: "shared", requestId: "req-test" };
}

beforeEach(resetAuthData);

describe("resolveTenant: the company comes only from the verified token", () => {
  it("resolves company, user, current role, tier and request ID", async () => {
    expect(await resolveOk("alice", ORG_A)).toEqual({
      orgId: ORG_A, userId: "alice", role: "admin", tier: "shared", requestId: "req-test",
    });
  });

  it("gives a person in two companies the company their token names, and only that one", async () => {
    expect((await resolveOk("dana", ORG_A)).orgId).toBe(ORG_A);
    expect((await resolveOk("dana", ORG_B)).orgId).toBe(ORG_B);
  });

  it("reads the dedicated tier from the tenant table", async () => {
    await env.AUTH_DB.prepare('UPDATE "tenant" SET "tier" = ? WHERE "org_id" = ?').bind("dedicated", ORG_B).run();
    expect((await resolveOk("carol", ORG_B)).tier).toBe("dedicated");
    expect((await resolveOk("dana", ORG_B)).tier).toBe("dedicated");
    expect((await resolveOk("alice", ORG_A)).tier).toBe("shared");
    expect((await resolveOk("dana", ORG_A)).tier).toBe("shared");
  });

  it("refuses a company with no tenant row (missing tier): never falls back to shared", async () => {
    await env.AUTH_DB.prepare('DELETE FROM "tenant" WHERE "org_id" = ?').bind(ORG_A).run();
    expect(refusal(await resolveTenant(env, { sub: "alice", org_id: ORG_A }))).toBe("unknown_tier");
    expect(refusal(await resolveTenant(env, { sub: "dana", org_id: ORG_A }))).toBe("unknown_tier");
    // The other company, which still has its row, is unaffected.
    expect((await resolveOk("dana", ORG_B)).tier).toBe("shared");
  });

  it("refuses a token with no company in it (for example, one issued in step 6)", async () => {
    expect(refusal(await resolveTenant(env, { sub: "alice" }))).toBe("no_company_in_token");
    expect(refusal(await resolveTenant(env, { sub: "alice", org_id: "" }))).toBe("no_company_in_token");
    expect(refusal(await resolveTenant(env, { sub: "alice", org_id: 42 }))).toBe("no_company_in_token");
    expect(refusal(await resolveTenant(env, { sub: "alice", org_id: "org:test-a" }))).toBe("no_company_in_token");
  });

  it("refuses a token with no user", async () => {
    expect(refusal(await resolveTenant(env, { org_id: ORG_A }))).toBe("no_user");
  });

  it("refuses a token that names a company the user doesn't belong to", async () => {
    expect(refusal(await resolveTenant(env, { sub: "alice", org_id: ORG_B }))).toBe("not_a_member");
    expect(refusal(await resolveTenant(env, { sub: "alice", org_id: "org-that-does-not-exist" }))).toBe("not_a_member");
  });

  it("refuses a removed member on their very next request", async () => {
    await resolveOk("bob", ORG_A);
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
      .bind("bob", ORG_A).run();
    // Same token claims as before: the token is still valid, the membership is not.
    expect(refusal(await resolveTenant(env, { sub: "bob", org_id: ORG_A }))).toBe("not_a_member");
  });

  it("gives a demoted admin their new role on the next request", async () => {
    expect(isAdmin(await resolveOk("alice", ORG_A))).toBe(true);
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
      .bind("member", "alice", ORG_A).run();
    const after = await resolveOk("alice", ORG_A);
    expect(after.role).toBe("member");
    expect(isAdmin(after)).toBe(false);
  });

  it("refuses a role it doesn't recognize instead of guessing", async () => {
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ?').bind("superuser", "bob").run();
    expect(refusal(await resolveTenant(env, { sub: "bob", org_id: ORG_A }))).toBe("unknown_role");
  });

  it("re-checks a background envelope against current membership (used from step 12)", async () => {
    const envelope = newEnvelope(await resolveOk("bob", ORG_A));
    expect((await resolveTenantFor(env, envelope)).ok).toBe(true);
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ?').bind("bob").run();
    expect(refusal(await resolveTenantFor(env, envelope))).toBe("not_a_member");
  });
});

describe("the tenant table accepts only valid rows", () => {
  // Each insert below is for a company with no row yet, so only the tier can make it fail.
  beforeEach(async () => {
    await env.AUTH_DB.prepare('DELETE FROM "tenant" WHERE "org_id" = ?').bind(ORG_A).run();
  });

  it("rejects an unknown tier, and the old name enterprise", async () => {
    for (const tier of ["gold", "enterprise", "", "Shared"]) {
      await expect(
        env.AUTH_DB.prepare('INSERT INTO "tenant" ("org_id","tier") VALUES (?,?)').bind(ORG_A, tier).run(),
        tier,
      ).rejects.toThrow();
    }
  });

  it("rejects a missing tier: there is no default", async () => {
    await expect(
      env.AUTH_DB.prepare('INSERT INTO "tenant" ("org_id") VALUES (?)').bind(ORG_A).run(),
    ).rejects.toThrow();
    await expect(
      env.AUTH_DB.prepare('INSERT INTO "tenant" ("org_id","tier") VALUES (?,?)').bind(ORG_A, null).run(),
    ).rejects.toThrow();
  });

  it("rejects a tier for a company that doesn't exist", async () => {
    await expect(
      env.AUTH_DB.prepare('INSERT INTO "tenant" ("org_id","tier") VALUES (?,?)').bind("org-nobody", "shared").run(),
    ).rejects.toThrow();
  });

  it("no longer has a db_binding column: the router picks the binding from the tier", async () => {
    const cols = await env.AUTH_DB.prepare('SELECT "name" FROM pragma_table_info(\'tenant\') ORDER BY "cid"').all<{ name: string }>();
    expect(cols.results.map((c) => c.name)).toEqual(["org_id", "tier", "createdAt"]);
  });

  it("accepts shared and dedicated", async () => {
    await env.AUTH_DB.prepare('INSERT INTO "tenant" ("org_id","tier") VALUES (?,?)').bind(ORG_A, "dedicated").run();
    expect((await resolveOk("alice", ORG_A)).tier).toBe("dedicated");
    await env.AUTH_DB.prepare('UPDATE "tenant" SET "tier" = ? WHERE "org_id" = ?').bind("shared", ORG_A).run();
    expect((await resolveOk("alice", ORG_A)).tier).toBe("shared");
  });
});

describe("tools use the tenant context, never tool input", () => {
  let client: Client | undefined;
  afterEach(async () => {
    await client?.close();
    client = undefined;
  });

  it("refuses an admin tool to a demoted admin", async () => {
    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
      .bind("member", "alice", ORG_A).run();
    client = await connectAs(await resolveOk("alice", ORG_A));
    const result = await client.callTool({ name: "list_company_members", arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("403");
  });

  it("shows an admin only their own company's members", async () => {
    client = await connectAs(await resolveOk("alice", ORG_A));
    const result = await client.callTool({ name: "list_company_members", arguments: {} });
    expect(result.isError).toBeFalsy();
    const members = (result.structuredContent as { members: { name: string }[] }).members;
    expect(members.map((m) => m.name).sort()).toEqual(["alice", "bob", "dana"]);
  });

  it("ignores a company ID smuggled into tool arguments", async () => {
    // The schema has no such field. Whatever the SDK does with the extra key (drop it or refuse
    // the call), the answer must never be company B's members.
    client = await connectAs(await resolveOk("alice", ORG_A));
    const result = await client.callTool({
      name: "list_company_members",
      arguments: { orgId: ORG_B, org_id: ORG_B, companyId: ORG_B },
    });
    expect(JSON.stringify(result)).not.toContain("carol");
  });

  it("has no tool whose input names a company or a user", async () => {
    client = await connectAs(await resolveOk("alice", ORG_A));
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0); // never pass on an empty list

    // A person is named by email where a tool needs one (invite_member, remove_member), and is
    // looked up only among the caller's company. No input may carry a company or user identity:
    // an ID, a slug, a name or a key. "email" is allowed; "userEmail", "memberId", "orgSlug",
    // "companyName", "inviterId" and the like are not.
    const FORBIDDEN =
      /^(org|orgs|organization|organisation|organizations|company|companies|tenant|tenants|workspace|team|user|users|member|members|owner|account|person|people|inviter|invitee)[_-]?(id|ids|slug|name|key|email)?$/i;
    const offenders: string[] = [];
    for (const tool of tools) {
      for (const name of propertyNames(tool.inputSchema)) {
        if (FORBIDDEN.test(name)) offenders.push(`${tool.name}.${name}`);
      }
    }
    expect(offenders).toEqual([]);
    // The check itself must bite: these names would be refused if a tool ever used them.
    for (const bad of ["orgId", "org_id", "companyId", "userId", "memberId", "orgSlug", "companyName", "inviterId", "userEmail"]) {
      expect(FORBIDDEN.test(bad), bad).toBe(true);
    }
    expect(FORBIDDEN.test("email")).toBe(false);
  });
});

describe("tenant-scoped names", () => {
  it("builds KV keys that start with the company", () => {
    expect(tenantKey(ctx(ORG_A, "alice"), "settings")).toBe(`org:${ORG_A}:settings`);
    expect(tenantKey(ctx(ORG_A, "alice"), "cache", "summary.month")).toBe(`org:${ORG_A}:cache:summary.month`);
    expect(tenantKey(ctx(ORG_A, "alice"), "settings")).not.toBe(tenantKey(ctx(ORG_B, "carol"), "settings"));
  });

  it("refuses key parts that could break out of the company's prefix", () => {
    const t = ctx(ORG_A, "alice");
    expect(() => tenantKey(t)).toThrow();
    expect(() => tenantKey(t, "")).toThrow();
    expect(() => tenantKey(t, "a:b")).toThrow();
    expect(() => tenantKey(t, `../org:${ORG_B}`)).toThrow();
    expect(() => tenantKey(t, "has space")).toThrow();
    expect(() => tenantKey(t, "x".repeat(65))).toThrow();
    expect(() => tenantKey(ctx("bad:org", "alice"), "settings")).toThrow();
  });

  it("names Durable Objects by company and user, or by company alone", () => {
    expect(tenantObjectName(ctx(ORG_A, "alice"))).toBe(`org:${ORG_A}:user:alice`);
    expect(tenantObjectName(ctx(ORG_A, "alice"), "company")).toBe(`org:${ORG_A}`);
    expect(tenantObjectName(ctx(ORG_A, "alice"))).not.toBe(tenantObjectName(ctx(ORG_B, "alice")));
    expect(() => tenantObjectName(ctx(ORG_A, "bad:user"))).toThrow();
  });

  it("builds an envelope of exactly company, user and request, and validates one", () => {
    const envelope = newEnvelope(ctx(ORG_A, "alice"));
    expect(envelope).toEqual({ orgId: ORG_A, userId: "alice", requestId: "req-test" });
    expect(tenantEnvelopeSchema.parse(envelope)).toEqual(envelope);
    expect(tenantEnvelopeSchema.safeParse({ orgId: ORG_A, requestId: "r" }).success).toBe(false);
    expect(tenantEnvelopeSchema.safeParse({ ...envelope, orgId: "a:b" }).success).toBe(false);
  });
});

describe("roles", () => {
  it("keeps the strongest known role and refuses unknown ones", () => {
    expect(parseRole("member")).toBe("member");
    expect(parseRole("admin")).toBe("admin");
    expect(parseRole("owner")).toBe("owner");
    expect(parseRole("member,admin")).toBe("admin");
    expect(parseRole("superuser")).toBeNull();
    expect(parseRole(null)).toBeNull();
  });

  it("lets owners and admins, not members, run admin tools", () => {
    expect(isAdmin({ ...ctx(ORG_A, "a"), role: "owner" })).toBe(true);
    expect(isAdmin({ ...ctx(ORG_A, "a"), role: "admin" })).toBe(true);
    expect(isAdmin({ ...ctx(ORG_A, "a"), role: "member" })).toBe(false);
  });
});

// Every property name anywhere in a JSON Schema: nested objects, arrays, anyOf and $defs.
function propertyNames(schema: unknown): string[] {
  const names: string[] = [];
  const visit = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
        names.push(...Object.keys(value));
      }
      visit(value);
    }
  };
  visit(schema);
  return names;
}
