import pg from "pg";
import { z } from "zod";

// ---------- The tenant context ----------
//
// One TenantContext is resolved per request, from the verified token, before any tool runs
// (book lesson 18.10). Every tool, resource and prompt handler receives it; none of them ever
// takes a company or user ID from its input.
//
// - orgId: the company the token speaks for, chosen by the user when they connected.
// - userId: the signed-in person (the token's `sub`).
// - role: their CURRENT role in that company, read from D1 on this request.
// - tier: "shared" (shared tables with row-level security) or "dedicated" (the enterprise
//   customer's own database). Tools never look at it; only the tenant router (databaseFor) does.
// - requestId: a fresh ID for this request, carried into logs and background work.
export type Role = "owner" | "admin" | "member";
export type Tier = "shared" | "dedicated";

export type TenantContext = Readonly<{
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  requestId: string;
}>;

// Why a request was refused. Each reason maps to a clear message in index.ts.
export type TenantRefusal =
  | "no_user"              // the token has no subject
  | "no_company_in_token"  // the token carries no org_id (for example, issued before step 7)
  | "not_a_member"         // the user is not (or no longer) a member of that company
  | "unknown_role"         // the membership row holds a role this server doesn't know
  | "unknown_tier";        // the tenant row holds a tier this server doesn't know

export type TenantResolution =
  | { ok: true; tenant: TenantContext }
  | { ok: false; reason: TenantRefusal };

// IDs from the token or D1 must be short, non-empty and free of ':' so that names built from
// them (org:<orgId>:...) can't be confused with each other.
const idSchema = z.string().min(1).max(128).regex(/^[^:\s]+$/);

// Better Auth stores a member's roles as text, several joined by commas (for example
// "member,admin"). Keep the strongest one we know; anything unknown is refused, not guessed.
export function parseRole(raw: unknown): Role | null {
  if (typeof raw !== "string") return null;
  const roles = raw.split(",").map((r) => r.trim());
  if (roles.includes("owner")) return "owner";
  if (roles.includes("admin")) return "admin";
  if (roles.includes("member")) return "member";
  return null;
}

// The tier from the company's tenant row. Fail closed: a missing row (null/undefined), the old
// name "enterprise", or anything else is refused, never guessed. Falling back to "shared" would
// send a dedicated company's queries to the shared database, where its data is not, and where
// a mistake could write its rows among everyone else's.
export function parseTier(raw: unknown): Tier | null {
  if (raw === "shared" || raw === "dedicated") return raw;
  return null;
}

// Owners and admins may run admin tools. The role was read from D1 on this request, so a
// demoted admin loses admin tools on their next call, not when their token expires.
export function isAdmin(tenant: TenantContext): boolean {
  return tenant.role === "owner" || tenant.role === "admin";
}

// Resolves the tenant for a known user and company: checks the membership and reads the current
// role and tier in ONE D1 query. Used for every MCP request (through resolveTenant) and, from
// step 12, by background work that re-checks a TenantEnvelope before acting.
export async function resolveTenantFor(
  env: Env,
  who: { userId: string; orgId: string; requestId: string },
): Promise<TenantResolution> {
  const userId = idSchema.safeParse(who.userId);
  if (!userId.success) return { ok: false, reason: "no_user" };
  const orgId = idSchema.safeParse(who.orgId);
  if (!orgId.success) return { ok: false, reason: "no_company_in_token" };

  const row = await env.AUTH_DB.prepare(
    `SELECT m."role" AS role, t."tier" AS tier
       FROM "member" m
       LEFT JOIN "tenant" t ON t."org_id" = m."organizationId"
      WHERE m."userId" = ? AND m."organizationId" = ?
      LIMIT 1`,
  )
    .bind(userId.data, orgId.data)
    .first<{ role: unknown; tier: unknown }>();
  if (!row) return { ok: false, reason: "not_a_member" };

  const role = parseRole(row.role);
  if (!role) return { ok: false, reason: "unknown_role" };
  const tier = parseTier(row.tier);
  if (!tier) return { ok: false, reason: "unknown_tier" };

  return {
    ok: true,
    tenant: Object.freeze({ orgId: orgId.data, userId: userId.data, role, tier, requestId: who.requestId }),
  };
}

// Resolves the tenant from verified access-token claims. The company comes ONLY from the
// token's org_id claim, which Better Auth stamped when the user picked a company at connect
// time (see auth.ts). It is never taken from tool input, and no tool can change it.
export async function resolveTenant(
  env: Env,
  claims: { sub?: unknown; org_id?: unknown },
  requestId: string = crypto.randomUUID(),
): Promise<TenantResolution> {
  if (typeof claims.sub !== "string" || claims.sub === "") return { ok: false, reason: "no_user" };
  if (typeof claims.org_id !== "string" || claims.org_id === "") {
    return { ok: false, reason: "no_company_in_token" };
  }
  return resolveTenantFor(env, { userId: claims.sub, orgId: claims.org_id, requestId });
}

// ---------- Tenant-scoped names (book lesson 18.12) ----------

// Each part of a name is a short, plain word: no ':' (which separates parts), no spaces.
const keyPart = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/, "key parts must be 1-64 of A-Z a-z 0-9 _ . -");

// A Workers KV key for this company, for example tenantKey(t, "settings") gives
// "org:<orgId>:settings". Every KV key, cache entry and log field the server writes is built
// with this, so two companies can never share an entry.
export function tenantKey(tenant: TenantContext, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company");
  const checked = parts.map((p) => keyPart.parse(p));
  return `org:${idSchema.parse(tenant.orgId)}:${checked.join(":")}`;
}

// A Durable Object name (step 11 on). Per-user state is named by company AND user; company-wide
// state (a company's rate limit, for example) by company alone. Never from tool input.
export function tenantObjectName(tenant: TenantContext, scope: "user" | "company" = "user"): string {
  const org = idSchema.parse(tenant.orgId);
  return scope === "company" ? `org:${org}` : `org:${org}:user:${idSchema.parse(tenant.userId)}`;
}

// ---------- The tenant envelope (book lesson 18.12) ----------
//
// Carried by every queue message, Workflow run, task and event from step 12 on. The handler
// treats it as untrusted input: it parses it with this schema and then re-checks the user's
// CURRENT membership with resolveTenantFor before each consequential action.
export const tenantEnvelopeSchema = z.object({
  orgId: idSchema,
  userId: idSchema,
  requestId: z.string().min(1).max(128),
});
export type TenantEnvelope = z.infer<typeof tenantEnvelopeSchema>;

export function newEnvelope(tenant: TenantContext): TenantEnvelope {
  return { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId };
}

// ---------- Logs, per company ----------

// Every log line written while serving a company starts with "org:<orgId> req:<requestId>", so
// one company's lines can be found (or handed over, or deleted) without reading anyone else's.
// Log codes and counts only: never emails, names, settings values or query parameters.
export function tenantLog(tenant: TenantContext, level: "info" | "warn" | "error", message: string): void {
  const prefix = `org:${tenant.orgId} req:${tenant.requestId}`;
  console[level](`${prefix} ${message}`);
}

// ---------- The one way tools reach Neon (book lesson 19.9) ----------

// Log only the Postgres error code (for example 23505 or 57P01), never the message or detail:
// those can quote row values or query parameters.
export function codeOf(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

// ---------- The tenant router ----------
//
// The ONE place that turns a tier into a database. Each tier has a fixed Hyperdrive binding:
// shared-tier companies use the shared database (row-level security keeps them apart), and
// dedicated-tier companies use their own database. Both connect as stockroom_connector
// (NOBYPASSRLS), and both have forced row-level security (defence in depth).
//
// Fail closed: an unknown tier, or a missing or empty binding, throws before any connection is
// opened. There is no fallback to the shared database. test/architecture.spec.ts fails if any
// other file in src/ names a Hyperdrive binding or opens a pg connection.
export const DATABASE_BY_TIER = {
  shared: "HYPERDRIVE",
  dedicated: "HYPERDRIVE_DEDICATED",
} as const satisfies Record<Tier, keyof Env>;

export type DatabaseBinding = (typeof DATABASE_BY_TIER)[Tier];

export function databaseFor(
  env: Env,
  tenant: TenantContext,
): { binding: DatabaseBinding; connectionString: string } {
  // Object.hasOwn, not `in`: a tier such as "toString" must not find something on the prototype.
  if (typeof tenant.tier !== "string" || !Object.hasOwn(DATABASE_BY_TIER, tenant.tier)) {
    throw new Error("tenant router: unknown tier, refusing to pick a database");
  }
  const binding = DATABASE_BY_TIER[tenant.tier];
  const connectionString = (env[binding] as Hyperdrive | undefined)?.connectionString;
  if (typeof connectionString !== "string" || connectionString === "") {
    throw new Error(`tenant router: binding ${binding} is missing, refusing to fall back`);
  }
  return { binding, connectionString };
}

// It asks the tenant router for this company's database, opens a connection through that
// Hyperdrive config as the connector role (stockroom_connector, NOBYPASSRLS), starts a
// transaction and sets app.tenant_id to the company from the verified token. The `true` in
// set_config makes the setting local to this transaction, so it ends at COMMIT or ROLLBACK and
// can never leak to the next request on the same pooled connection. Row-level security then
// filters every query in fn to this company's rows.
//
// Tools call forTenant the same way whatever the tier, so they never see it.
export async function forTenant<T>(
  env: Env,
  tenant: TenantContext,
  fn: (db: pg.Client) => Promise<T>,
): Promise<T> {
  // Fail closed: an empty company would match no rows anyway, but refuse it before connecting.
  if (!tenant.orgId) throw new Error("forTenant called without a company");

  // Throws for an unknown tier or a missing binding, before anything is opened.
  const { binding, connectionString } = databaseFor(env, tenant);
  // The binding name, never the connection string: this is how you confirm, in the logs, which
  // database a company's queries reached.
  tenantLog(tenant, "info", `db route: ${tenant.tier} (${binding})`);

  const client = new pg.Client({ connectionString });
  // A dropped socket emits "error" on the client. Without a listener it would crash the request.
  client.on("error", (e) => tenantLog(tenant, "error", `db connection error, code: ${codeOf(e)}`));

  try {
    await client.connect();
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.orgId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (e) {
      // If the connection is already gone, ROLLBACK fails too; the original error matters more.
      await client.query("ROLLBACK").catch((re: unknown) =>
        tenantLog(tenant, "error", `db rollback failed, code: ${codeOf(re)}`),
      );
      throw e;
    }
  } finally {
    // Always close the connection, and never let a closed socket become an unhandled rejection.
    try {
      await client.end();
    } catch (e) {
      tenantLog(tenant, "error", `db close failed, code: ${codeOf(e)}`);
    }
  }
}
