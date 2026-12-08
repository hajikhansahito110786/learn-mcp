import { betterAuth } from "better-auth";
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

export function createAuth(env: Env) {
  return betterAuth({
    database: env.AUTH_DB,
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    emailAndPassword: { enabled: true },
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
            ]);
          },
        },
      },
    },
    plugins: [
      jwt(),
      organization(),
      mcp({
        resource: `${env.BETTER_AUTH_URL}/mcp`,
        loginPage: "/login",
        consentPage: "/consent",
      }),
      cimd({ fetchClientMetadataResource }),
    ],
  });
}
