// Invitations and the company's people, outside the MCP tools: accepting an invitation (the
// rules in src/company.ts and the POST /accept-invitation route in src/index.ts), and the
// organization plugin's own endpoints, which are switched off so nobody can skip those rules.
//
// LOCAL test D1 only (migrations applied by apply-migrations.ts): no Neon, no secrets needed
// beyond what the rest of the suite already loads, and nothing changes outside the test runtime.
// The tools themselves (invite_member, remove_member, ...) are tested as company A against
// company B in test/tenancy/tools.spec.ts.
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation } from "../src/company";
import { DISABLED_ORGANIZATION_PATHS } from "../src/auth";

const ORG_A = "org-inv-a";
const ORG_B = "org-inv-b";
const DAY = 24 * 60 * 60 * 1000;

type Person = { id: string; email: string; emailVerified: boolean };
const NEWBIE: Person = { id: "inv-newbie", email: "newbie@example.test", emailVerified: true };
const UNVERIFIED: Person = { id: "inv-unverified", email: "unverified@example.test", emailVerified: false };
const STRANGER: Person = { id: "inv-stranger", email: "stranger@example.test", emailVerified: true };

async function reset() {
  const db = env.AUTH_DB;
  const now = new Date().toISOString();
  await db.batch([
    db.prepare('DELETE FROM "invitation"'),
    db.prepare('DELETE FROM "tenant"'),
    db.prepare('DELETE FROM "member"'),
    db.prepare('DELETE FROM "organization"'),
    db.prepare('DELETE FROM "user"'),
    ...[{ id: "inv-admin", email: "admin@example.test", emailVerified: true }, NEWBIE, UNVERIFIED, STRANGER].map((p) =>
      db.prepare('INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt") VALUES (?,?,?,?,?,?)')
        .bind(p.id, p.id, p.email, p.emailVerified ? 1 : 0, now, now),
    ),
    ...[ORG_A, ORG_B].map((o) =>
      db.prepare('INSERT INTO "organization" ("id","name","slug","createdAt") VALUES (?,?,?,?)').bind(o, `${o} name`, o, now),
    ),
    db.prepare('INSERT INTO "member" ("id","organizationId","userId","role","createdAt") VALUES (?,?,?,?,?)')
      .bind("inv-m-admin", ORG_A, "inv-admin", "admin", now),
  ]);
}

// An invitation row as invite_member writes it.
async function invite(id: string, orgId: string, email: string, opts: { role?: string; expiresInMs?: number; status?: string } = {}) {
  const now = Date.now();
  await env.AUTH_DB.prepare(
    `INSERT INTO "invitation" ("id","organizationId","email","role","status","expiresAt","createdAt","inviterId")
     VALUES (?,?,?,?,?,?,?,?)`,
  ).bind(
    id, orgId, email, opts.role ?? "member", opts.status ?? "pending",
    new Date(now + (opts.expiresInMs ?? 7 * DAY)).toISOString(), new Date(now).toISOString(), "inv-admin",
  ).run();
}

async function membershipsOf(userId: string): Promise<string[]> {
  const rows = await env.AUTH_DB.prepare(
    'SELECT "organizationId" AS org, "role" AS role FROM "member" WHERE "userId" = ? ORDER BY "organizationId"',
  ).bind(userId).all<{ org: string; role: string }>();
  return rows.results.map((r) => `${r.org}:${r.role}`);
}

async function statusOf(invitationId: string): Promise<string | null> {
  const row = await env.AUTH_DB.prepare('SELECT "status" AS status FROM "invitation" WHERE "id" = ?')
    .bind(invitationId).first<{ status: string }>();
  return row?.status ?? null;
}

beforeEach(reset);

describe("accepting an invitation: email must match and be verified", () => {
  it("adds a verified invitee to the inviting company only, with the invited role", async () => {
    await invite("inv-1", ORG_A, NEWBIE.email, { role: "admin" });
    expect(await acceptInvitation(env, NEWBIE, "inv-1")).toEqual({
      ok: true, company: `${ORG_A} name`, role: "admin", alreadyMember: false,
    });
    expect(await membershipsOf(NEWBIE.id)).toEqual([`${ORG_A}:admin`]);
    expect(await statusOf("inv-1")).toBe("accepted");
  });

  it("matches the email without regard to capitals", async () => {
    await invite("inv-1", ORG_A, "NewBie@Example.test");
    expect((await acceptInvitation(env, NEWBIE, "inv-1")).ok).toBe(true);
  });

  it("refuses an unverified email, even when it matches, and adds nobody", async () => {
    await invite("inv-1", ORG_A, UNVERIFIED.email);
    expect(await acceptInvitation(env, UNVERIFIED, "inv-1")).toEqual({ ok: false, reason: "email_not_verified" });
    expect(await membershipsOf(UNVERIFIED.id)).toEqual([]);
    expect(await statusOf("inv-1")).toBe("pending");
  });

  it("refuses someone else's invitation with the same answer as an unknown one", async () => {
    await invite("inv-1", ORG_A, NEWBIE.email);
    expect(await acceptInvitation(env, STRANGER, "inv-1")).toEqual({ ok: false, reason: "not_found" });
    expect(await acceptInvitation(env, STRANGER, "no-such-invitation")).toEqual({ ok: false, reason: "not_found" });
    expect(await membershipsOf(STRANGER.id)).toEqual([]);
    expect(await statusOf("inv-1")).toBe("pending");
  });

  it("refuses an expired invitation", async () => {
    await invite("inv-1", ORG_A, NEWBIE.email, { expiresInMs: -1000 });
    expect(await acceptInvitation(env, NEWBIE, "inv-1")).toEqual({ ok: false, reason: "expired" });
    expect(await membershipsOf(NEWBIE.id)).toEqual([]);
  });

  it("accepting twice adds one membership and reports the second as already done", async () => {
    await invite("inv-1", ORG_A, NEWBIE.email);
    await acceptInvitation(env, NEWBIE, "inv-1");
    expect(await acceptInvitation(env, NEWBIE, "inv-1")).toMatchObject({ ok: true, alreadyMember: true });
    expect(await membershipsOf(NEWBIE.id)).toEqual([`${ORG_A}:member`]);
  });

  it("refuses a cancelled invitation", async () => {
    await invite("inv-1", ORG_A, NEWBIE.email, { status: "canceled" });
    expect(await acceptInvitation(env, NEWBIE, "inv-1")).toEqual({ ok: false, reason: "not_pending" });
    expect(await membershipsOf(NEWBIE.id)).toEqual([]);
  });
});

describe("POST /accept-invitation", () => {
  const base = env.BETTER_AUTH_URL;
  const origin = new URL(base).origin;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    exports.default.fetch(
      new Request(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin, ...headers },
        body: JSON.stringify(body),
      }),
    );

  it("serves the page", async () => {
    const res = await exports.default.fetch(new Request(`${base}/accept-invitation?id=x`));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Accept invitation");
  });

  it("refuses a request from another site", async () => {
    const res = await post("/accept-invitation", { id: "inv-1" }, { Origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });

  it("asks a visitor who isn't signed in to sign in", async () => {
    const res = await post("/accept-invitation", { id: "inv-1" });
    expect(res.status).toBe(401);
  });

  it("end to end: refused until the signed-in person's email is verified, then joins", async () => {
    // Sign up through Better Auth, as the page's sign-in form does; keep the session cookie.
    const email = "joiner@example.test";
    const signUp = await post("/api/auth/sign-up/email", { name: "Joiner", email, password: "a-long-test-password" });
    expect(signUp.status, await signUp.clone().text()).toBe(200);
    const cookie = signUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    expect(cookie).not.toBe("");
    const userId = (await env.AUTH_DB.prepare('SELECT "id" AS id FROM "user" WHERE "email" = ?').bind(email)
      .first<{ id: string }>())!.id;

    // Sign-up made a personal company, and gave it an explicit shared tier (migration 0003: a
    // company with no tenant row is refused, so every new company must get one).
    const personal = await env.AUTH_DB.prepare(
      `SELECT t."tier" AS tier FROM "member" m LEFT JOIN "tenant" t ON t."org_id" = m."organizationId"
        WHERE m."userId" = ?`,
    ).bind(userId).all<{ tier: string | null }>();
    expect(personal.results).toEqual([{ tier: "shared" }]);

    await invite("inv-e2e", ORG_A, email);
    const before = await post("/accept-invitation", { id: "inv-e2e" }, { Cookie: cookie });
    expect(before.status).toBe(409);
    expect(((await before.json()) as { message: string }).message).toContain("verified");
    expect(await membershipsOf(userId)).not.toContain(`${ORG_A}:member`);

    // Stand-in for clicking a verification link (this server sends no email; TENANCY.md).
    await env.AUTH_DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?').bind(userId).run();
    const after = await post("/accept-invitation", { id: "inv-e2e" }, { Cookie: cookie });
    expect(after.status).toBe(200);
    expect(await membershipsOf(userId)).toContain(`${ORG_A}:member`);
  });
});

describe("the organization plugin's own membership endpoints are off", () => {
  it("answers 404 on every disabled path, so the tools' rules can't be skipped", async () => {
    const open: string[] = [];
    for (const path of DISABLED_ORGANIZATION_PATHS) {
      const res = await exports.default.fetch(
        new Request(`${env.BETTER_AUTH_URL}/api/auth${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: new URL(env.BETTER_AUTH_URL).origin },
          body: "{}",
        }),
      );
      if (res.status !== 404) open.push(`${path}: ${res.status}`);
    }
    expect(open).toEqual([]);
  });

  it("covers the endpoints that change people or companies", () => {
    for (const path of ["/organization/invite-member", "/organization/accept-invitation", "/organization/remove-member", "/organization/update-member-role"]) {
      expect(DISABLED_ORGANIZATION_PATHS).toContain(path);
    }
  });

  it("control: the company picker's endpoints stay on", async () => {
    // Without a session they refuse, but they exist (not 404).
    const res = await exports.default.fetch(new Request(`${env.BETTER_AUTH_URL}/api/auth/organization/list`));
    expect(res.status).not.toBe(404);
  });
});
