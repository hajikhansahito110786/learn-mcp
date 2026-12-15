import { isAdmin, parseRole, tenantLog, type TenantContext } from "./tenant";

// ---------- Members and invitations, in D1 (step 7, phase 3) ----------
//
// D1 has no row-level security, so the WHERE clause in each query below is the ONLY thing that
// keeps companies apart here (the planted-bug check in TENANCY.md section 8 removes one to prove
// the tests notice). Every query that reads or changes a company's people is scoped to
// tenant.orgId, the company from the verified token; nothing here takes a company or user ID
// from tool input. People are named by email, and an email is only ever looked up among the
// caller's own company's members.
//
// The one exception is acceptInvitation: the person accepting has no tenant context for that
// company yet (that is what accepting gives them). It is scoped instead to the signed-in user's
// session and the invitation itself: the invitation must be addressed to their email, and that
// email must be verified.

export const INVITABLE_ROLES = ["member", "admin"] as const;
export type InvitableRole = (typeof INVITABLE_ROLES)[number];

// How long an invitation link stays valid.
const INVITATION_DAYS = 7;

// True in SQL when a member's role text includes admin or owner. Better Auth stores several
// roles joined by commas ("member,admin"), so match whole comma-separated words.
const IS_ADMIN_SQL = (col: string) =>
  `((',' || replace(${col}, ' ', '') || ',') like '%,admin,%' or (',' || replace(${col}, ' ', '') || ',') like '%,owner,%')`;

function requireAdmin(tenant: TenantContext): void {
  // The tools check first and answer 403; this is the second guard, in case a later caller forgets.
  if (!isAdmin(tenant)) throw new Error("admin-only company operation called by a non-admin");
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

// ---------- Reading ----------

export type MyCompany = { name: string; role: string; current: boolean };

// The companies the signed-in person belongs to, and which one this connection speaks for.
// Scoped to tenant.userId: a person sees only their own memberships, never anyone else's.
// No IDs are returned, because no tool accepts one: to work in another company, reconnect.
export async function listMyCompanies(env: Env, tenant: TenantContext): Promise<MyCompany[]> {
  const rows = await env.AUTH_DB.prepare(
    `SELECT o."id" AS id, o."name" AS name, m."role" AS role
       FROM "member" m
       JOIN "organization" o ON o."id" = m."organizationId"
      WHERE m."userId" = ?
      ORDER BY o."name"`,
  )
    .bind(tenant.userId)
    .all<{ id: string; name: string; role: string }>();
  return rows.results.map((r) => ({
    name: r.name,
    role: parseRole(r.role) ?? "unknown",
    current: r.id === tenant.orgId,
  }));
}

export type Member = { name: string; email: string; role: string };

// Admin only. The people in the caller's company.
export async function listMembers(env: Env, tenant: TenantContext): Promise<Member[]> {
  requireAdmin(tenant);
  const rows = await env.AUTH_DB.prepare(
    'SELECT u."name" AS name, u."email" AS email, m."role" AS role FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ?',
  )
    .bind(tenant.orgId)
    .all<Member>();
  return rows.results;
}

// ---------- Inviting ----------

export type InviteResult =
  | { ok: true; invitationId: string; email: string; role: InvitableRole; expiresAt: string; reused: boolean }
  | { ok: false; reason: "already_a_member" };

// Admin only. Records a pending invitation to the caller's company. The server sends NO email:
// the admin passes the acceptance link on themselves (TENANCY.md, known limits). Inviting the
// same email again while an invitation is pending reuses it with the new role and a fresh
// expiry, so repeating the call never piles up invitations.
export async function inviteMember(
  env: Env,
  tenant: TenantContext,
  input: { email: string; role: InvitableRole },
): Promise<InviteResult> {
  requireAdmin(tenant);
  const email = normalizeEmail(input.email);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + INVITATION_DAYS * 24 * 60 * 60 * 1000).toISOString();

  // Only this company's members are checked, so the answer says nothing about whether the
  // address has an account, or belongs to another company.
  const member = await env.AUTH_DB.prepare(
    `SELECT 1 AS found FROM "member" m JOIN "user" u ON u."id" = m."userId"
      WHERE m."organizationId" = ? AND lower(u."email") = ?`,
  )
    .bind(tenant.orgId, email)
    .first();
  if (member) return { ok: false, reason: "already_a_member" };

  const pending = await env.AUTH_DB.prepare(
    `SELECT "id" AS id FROM "invitation"
      WHERE "organizationId" = ? AND lower("email") = ? AND "status" = 'pending' AND "expiresAt" > ?
      ORDER BY "createdAt" DESC LIMIT 1`,
  )
    .bind(tenant.orgId, email, nowIso)
    .first<{ id: string }>();

  if (pending) {
    await env.AUTH_DB.prepare(
      `UPDATE "invitation" SET "role" = ?, "expiresAt" = ?, "inviterId" = ?
        WHERE "id" = ? AND "organizationId" = ?`,
    )
      .bind(input.role, expiresAt, tenant.userId, pending.id, tenant.orgId)
      .run();
    tenantLog(tenant, "info", "invitation renewed");
    return { ok: true, invitationId: pending.id, email, role: input.role, expiresAt, reused: true };
  }

  const id = crypto.randomUUID();
  await env.AUTH_DB.prepare(
    `INSERT INTO "invitation" ("id","organizationId","email","role","status","expiresAt","createdAt","inviterId")
     VALUES (?,?,?,?,'pending',?,?,?)`,
  )
    .bind(id, tenant.orgId, email, input.role, expiresAt, nowIso, tenant.userId)
    .run();
  tenantLog(tenant, "info", "invitation created");
  return { ok: true, invitationId: id, email, role: input.role, expiresAt, reused: false };
}

// ---------- Removing ----------

export type RemoveResult =
  | { ok: true; email: string }
  | { ok: false; reason: "not_found" | "last_admin" };

// Admin only. Removes one person from the caller's company (their account and any other
// companies they belong to are untouched). Refuses to remove the company's last admin or owner,
// in ONE statement, so two admins removing each other at the same moment can't both succeed.
// The person's open connections stop working on their next request, because every request
// re-checks membership (resolveTenant).
export async function removeMember(env: Env, tenant: TenantContext, rawEmail: string): Promise<RemoveResult> {
  requireAdmin(tenant);
  const email = normalizeEmail(rawEmail);

  const target = await env.AUTH_DB.prepare(
    `SELECT m."id" AS id, m."userId" AS userId FROM "member" m JOIN "user" u ON u."id" = m."userId"
      WHERE m."organizationId" = ? AND lower(u."email") = ?
      LIMIT 1`,
  )
    .bind(tenant.orgId, email)
    .first<{ id: string; userId: string }>();
  // Same answer for "no such account" and "a member of some other company": no leak either way.
  if (!target) return { ok: false, reason: "not_found" };

  const deleted = await env.AUTH_DB.prepare(
    `DELETE FROM "member"
      WHERE "id" = ? AND "organizationId" = ?
        AND (NOT ${IS_ADMIN_SQL('"role"')}
             OR EXISTS (SELECT 1 FROM "member" other
                         WHERE other."organizationId" = ? AND other."id" <> ?
                           AND ${IS_ADMIN_SQL('other."role"')}))`,
  )
    .bind(target.id, tenant.orgId, tenant.orgId, target.id)
    .run();

  if ((deleted.meta.changes ?? 0) === 0) {
    // The row existed a moment ago, so the guard refused it: this is the last admin. (If it
    // vanished in between, a second call answers not_found.)
    return { ok: false, reason: "last_admin" };
  }
  tenantLog(tenant, "info", "member removed");
  return { ok: true, email };
}

// ---------- Accepting (the invitation page) ----------

export type AcceptResult =
  | { ok: true; company: string; role: InvitableRole; alreadyMember: boolean }
  | { ok: false; reason: "not_found" | "email_not_verified" | "expired" | "not_pending" };

// The signed-in person accepts an invitation. Their email must be VERIFIED and must equal the
// invited address: otherwise anyone who signed up with an invited address, without owning it,
// could take the invitation. A wrong email gets the same answer as an unknown invitation, so the
// page never confirms that someone else's invitation exists.
export async function acceptInvitation(
  env: Env,
  user: { id: string; email: string; emailVerified: boolean },
  invitationId: string,
): Promise<AcceptResult> {
  const invitation = await env.AUTH_DB.prepare(
    `SELECT i."organizationId" AS orgId, i."email" AS email, i."role" AS role, i."status" AS status,
            i."expiresAt" AS expiresAt, o."name" AS company
       FROM "invitation" i JOIN "organization" o ON o."id" = i."organizationId"
      WHERE i."id" = ?`,
  )
    .bind(invitationId)
    .first<{ orgId: string; email: string; role: string | null; status: string; expiresAt: string; company: string }>();

  const email = normalizeEmail(user.email);
  if (!invitation || normalizeEmail(invitation.email) !== email) return { ok: false, reason: "not_found" };
  if (!user.emailVerified) return { ok: false, reason: "email_not_verified" };

  const role: InvitableRole = invitation.role === "admin" ? "admin" : "member";
  const already = await env.AUTH_DB.prepare(
    'SELECT 1 AS found FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
  )
    .bind(invitation.orgId, user.id)
    .first();

  if (invitation.status !== "pending") {
    // Accepting twice is harmless: report it as done if they are in.
    return already && invitation.status === "accepted"
      ? { ok: true, company: invitation.company, role, alreadyMember: true }
      : { ok: false, reason: "not_pending" };
  }
  const nowIso = new Date().toISOString();
  if (invitation.expiresAt <= nowIso) return { ok: false, reason: "expired" };

  // One batch is one transaction. Both statements repeat the checks above, so an invitation
  // accepted, renewed or expired in the meantime can't add a member.
  const guard = `"id" = ? AND "status" = 'pending' AND "expiresAt" > ? AND lower("email") = ?`;
  const [inserted, updated] = await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      `INSERT INTO "member" ("id","organizationId","userId","role","createdAt")
       SELECT ?, "organizationId", ?, ?, ? FROM "invitation"
        WHERE ${guard}
          AND NOT EXISTS (SELECT 1 FROM "member" WHERE "organizationId" = "invitation"."organizationId" AND "userId" = ?)`,
    ).bind(crypto.randomUUID(), user.id, role, nowIso, invitationId, nowIso, email, user.id),
    env.AUTH_DB.prepare(`UPDATE "invitation" SET "status" = 'accepted' WHERE ${guard}`)
      .bind(invitationId, nowIso, email),
  ]);
  if ((updated.meta.changes ?? 0) === 0) return { ok: false, reason: "not_pending" };
  console.info(`org:${invitation.orgId} invitation accepted`);
  return { ok: true, company: invitation.company, role, alreadyMember: (inserted.meta.changes ?? 0) === 0 };
}
