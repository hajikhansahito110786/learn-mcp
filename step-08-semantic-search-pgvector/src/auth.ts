import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";

// Fetches an app's description document (for example ChatGPT's client.json).
// It refuses redirects, because a redirect could send the server to a hostile address.
async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const res = await fetch(input, { ...init, redirect: "manual" });
  if ([301, 302, 303, 307, 308].includes(res.status)) {
    throw new Error("Refused a redirect while fetching client metadata");
  }
  return res;
}

// ---------- Choosing the company at connect time (book lesson 18.10) ----------
//
// A token speaks for ONE company for its whole life. The user chooses it while connecting:
// after sign-in and before consent, Better Auth's postLogin step sends anyone in more than one
// company to /select-company. That page sets the session's active company (the organization
// plugin's set-active, which checks membership) and resumes with /oauth2/continue. The chosen
// company becomes the consent's reference ID, and customAccessTokenClaims stamps it into every
// access token, including refreshed ones, as the org_id claim. To work in another company the
// user reconnects; no tool can change it.

async function companiesOf(db: D1Database, userId: string): Promise<string[]> {
  const rows = await db
    .prepare('SELECT "organizationId" AS orgId FROM "member" WHERE "userId" = ? ORDER BY "createdAt", "organizationId"')
    .bind(userId)
    .all<{ orgId: string }>();
  return rows.results.map((r) => r.orgId);
}

function activeCompanyOf(session: Record<string, unknown>): string | null {
  const active = session["activeOrganizationId"];
  return typeof active === "string" && active !== "" ? active : null;
}

// The company this connection will speak for, or null if none has been validly chosen.
// One company: no choice to make. Several: only the one picked on /select-company, and only if
// the user is still a member of it.
export async function chosenCompany(
  db: D1Database,
  userId: string,
  session: Record<string, unknown>,
): Promise<string | null> {
  const companies = await companiesOf(db, userId);
  if (companies.length === 1) return companies[0];
  const active = activeCompanyOf(session);
  return active !== null && companies.includes(active) ? active : null;
}

// Should the user see the company picker now?
// - one company (or none): no. With none, consentReferenceId refuses below.
// - several, on the way in: yes, every time they connect, because the choice belongs to this
//   connection. A company picked for an earlier connection is not reused silently.
// - several, coming back from the picker: only if no valid company was chosen. The client
//   decides to send the continue request, so it proves nothing by itself (the docs warn about
//   this): re-check membership. If this keeps returning true, the picker loops; on a deployed
//   server that usually means set-active didn't store the choice (see TENANCY.md).
export async function needsCompanyPicker(
  db: D1Database,
  userId: string,
  session: Record<string, unknown>,
  isContinuation: boolean,
): Promise<boolean> {
  const companies = await companiesOf(db, userId);
  if (companies.length <= 1) return false;
  if (!isContinuation) return true;
  return (await chosenCompany(db, userId, session)) === null;
}

// The organization plugin also serves its own endpoints for changing companies and their people.
// Left on, any signed-in browser session could call them directly and skip this server's rules:
// the last-admin guard on removal, the verified-email rule on invitations, and the tenant log
// lines. So membership changes go only through the MCP tools (src/company.ts) and the
// /accept-invitation page; these paths answer 404. The picker still uses organization/list and
// organization/set-active, which stay on. test/company.spec.ts checks every path below.
export const DISABLED_ORGANIZATION_PATHS = [
  "/organization/create",
  "/organization/update",
  "/organization/delete",
  "/organization/invite-member",
  "/organization/accept-invitation",
  "/organization/reject-invitation",
  "/organization/cancel-invitation",
  "/organization/get-invitation",
  "/organization/list-invitations",
  "/organization/list-user-invitations",
  "/organization/remove-member",
  "/organization/update-member-role",
  "/organization/leave",
  "/organization/create-role",
  "/organization/update-role",
  "/organization/delete-role",
] as const;

export function createAuth(env: Env) {
  return betterAuth({
    database: env.AUTH_DB,
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    emailAndPassword: { enabled: true },
    disabledPaths: [...DISABLED_ORGANIZATION_PATHS],
    databaseHooks: {
      user: {
        create: {
          // First sign-in: create a personal company and make the user its admin.
          after: async (user) => {
            const orgId = crypto.randomUUID();
            const now = new Date().toISOString();
            await env.AUTH_DB.batch([
              env.AUTH_DB.prepare(
                'INSERT INTO "organization" ("id","name","slug","createdAt") VALUES (?,?,?,?)',
              ).bind(orgId, `${user.name}'s company`, `personal-${orgId.slice(0, 8)}`, now),
              env.AUTH_DB.prepare(
                'INSERT INTO "member" ("id","organizationId","userId","role","createdAt") VALUES (?,?,?,?,?)',
              ).bind(crypto.randomUUID(), orgId, user.id, "admin", now),
              // Every company needs an explicit tier: the Worker refuses one without a tenant
              // row (fail closed). New companies start on the shared tier.
              env.AUTH_DB.prepare('INSERT INTO "tenant" ("org_id","tier") VALUES (?,?)').bind(orgId, "shared"),
            ]);
          },
        },
      },
    },
    plugins: [
      jwt(),
      // Belt and braces: its accept endpoint is disabled above, but if it is ever turned back on
      // it must still demand a verified email, as acceptInvitation in company.ts does.
      organization({ requireEmailVerificationOnInvitation: true }),
      mcp({
        resource: `${env.BETTER_AUTH_URL}/mcp`,
        loginPage: "/login",
        consentPage: "/consent",
        postLogin: {
          page: "/select-company",
          shouldRedirect: ({ user, session, isContinuation }) =>
            needsCompanyPicker(env.AUTH_DB, user.id, session, isContinuation),
          // Consent is stored per company, and this value travels with the authorization code
          // and the refresh token into customAccessTokenClaims. The docs say this function must
          // fail when there is no valid reference: no company, no token.
          consentReferenceId: async ({ user, session }) => {
            const orgId = await chosenCompany(env.AUTH_DB, user.id, session);
            if (!orgId) {
              throw new APIError("FORBIDDEN", {
                message: "Choose one of your companies before connecting.",
              });
            }
            return orgId;
          },
        },
        // The company goes into the access token as org_id. The token says which company the
        // user chose; it does not prove they are still a member. The server re-checks that in
        // D1 on every request (resolveTenant in tenant.ts).
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),
      cimd({ fetchClientMetadataResource }),
    ],
  });
}
