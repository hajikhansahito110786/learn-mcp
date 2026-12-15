import { createAuth } from "./auth";
import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { loginHtml, consentHtml, selectCompanyHtml, acceptInvitationHtml } from "./pages";
import { createServer } from "./tools";
import { resolveTenant, type TenantRefusal } from "./tenant";
import { acceptInvitation, type AcceptResult } from "./company";

function html(body: string) {
  return new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

// ---------- POST /accept-invitation (the invitation page calls this) ----------

const acceptBodySchema = z.object({ id: z.string().min(1).max(64) });

const ACCEPT_MESSAGES: Record<Exclude<AcceptResult, { ok: true }>["reason"], string> = {
  not_found:
    "This invitation was not found, or it was sent to a different email address. Sign in with the invited address, or ask your admin for a new link.",
  email_not_verified:
    "Your email address isn't verified yet, so the invitation can't be accepted. Verify it, then open the link again.",
  expired: "This invitation has expired. Ask your admin to invite you again.",
  not_pending: "This invitation has already been used or cancelled. Ask your admin for a new one.",
};

// auth is a getter, so the same-origin, content-type and body checks run before Better Auth is
// built, exactly as before; only a request that passes them reaches getSession.
async function handleAcceptInvitation(request: Request, env: Env, auth: () => ReturnType<typeof createAuth>) {
  const json = (status: number, message: string) => Response.json({ message }, { status });
  // Same-origin only: a page on another site can't make a signed-in browser accept for them.
  if (request.headers.get("Origin") !== new URL(request.url).origin) return json(403, "Cross-site request refused.");
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) return json(415, "Send JSON.");

  const body = acceptBodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, "This link has no valid invitation in it. Ask your admin for the full link.");

  const session = await auth().api.getSession({ headers: request.headers });
  if (!session) return json(401, "Sign in with the email address the invitation was sent to.");

  const { id, email, emailVerified } = session.user;
  const r = await acceptInvitation(env, { id, email, emailVerified }, body.data.id);
  if (!r.ok) return json(r.reason === "not_found" ? 404 : 409, ACCEPT_MESSAGES[r.reason]);
  return json(
    200,
    r.alreadyMember
      ? `You are already in ${r.company}.`
      : `You joined ${r.company} as ${r.role}. To use it in Claude or ChatGPT, disconnect the Stockroom connector, connect again and choose ${r.company}.`,
  );
}

function protectedResource(env: Env) {
  return Response.json({
    resource: `${env.BETTER_AUTH_URL}/mcp`,
    authorization_servers: [env.BETTER_AUTH_URL],
    bearer_methods_supported: ["header"],
  });
}

// What the user should do next for each refusal. None of these reveal whether another company
// exists; they only talk about the caller's own connection.
const REFUSALS: Record<TenantRefusal, string> = {
  no_user: "This token has no user. Disconnect and connect again.",
  no_company_in_token:
    "This connection has no company. It was probably made before companies were chosen at sign-in. Disconnect the connector, connect again and pick your company.",
  not_a_member:
    "You are not a member of the company this connection is for (you may have been removed). Disconnect, connect again and pick a company you belong to.",
  unknown_role: "Your role in this company is not one this server recognizes. Ask a company admin to check it.",
  unknown_tier: "This company's setup is incomplete. Ask Stockroom support to check it.",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Build Better Auth only on the routes that use it. Creating it starts its setup at once;
    // on a static page that work would be abandoned when the response is sent. The Workers test
    // runtime then leaves Better Auth stuck for every later request.
    let authInstance: ReturnType<typeof createAuth> | undefined;
    const auth = () => (authInstance ??= createAuth(env));
    if (url.pathname.startsWith("/api/auth")) return auth().handler(request);
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return oauthProviderAuthServerMetadata(auth())(request);
    if (url.pathname === "/.well-known/openid-configuration")
      return oauthProviderOpenIdConfigMetadata(auth())(request);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return protectedResource(env);
    if (url.pathname === "/login") return html(loginHtml);
    if (url.pathname === "/select-company") return html(selectCompanyHtml);
    if (url.pathname === "/consent") return html(consentHtml);
    if (url.pathname === "/accept-invitation") {
      if (request.method === "POST") return handleAcceptInvitation(request, env, auth);
      // GET only serves the page: no Better Auth needed.
      return html(acceptInvitationHtml);
    }
    if (url.pathname === "/mcp") {
      const guarded = requireMcpAuth(
        auth(),
        async (req, claims) => {
          // Once per request: company from the token, membership, role and tier from D1.
          const resolved = await resolveTenant(env, claims);
          if (!resolved.ok) {
            return new Response(REFUSALS[resolved.reason], {
              status: 403,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            });
          }
          return createMcpHandler(() => createServer(env, resolved.tenant))(req, env, ctx);
        },
        { resource: `${env.BETTER_AUTH_URL}/mcp` },
      );
      return guarded(request);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
