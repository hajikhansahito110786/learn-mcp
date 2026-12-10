import { createAuth } from "./auth";
import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { loginHtml, consentHtml, selectCompanyHtml } from "./pages";
import { createServer } from "./tools";
import { resolveTenant, type TenantRefusal } from "./tenant";

function html(body: string) {
  return new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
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
    const auth = createAuth(env);
    if (url.pathname.startsWith("/api/auth")) return auth.handler(request);
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return oauthProviderAuthServerMetadata(auth)(request);
    if (url.pathname === "/.well-known/openid-configuration")
      return oauthProviderOpenIdConfigMetadata(auth)(request);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return protectedResource(env);
    if (url.pathname === "/login") return html(loginHtml);
    if (url.pathname === "/select-company") return html(selectCompanyHtml);
    if (url.pathname === "/consent") return html(consentHtml);
    if (url.pathname === "/mcp") {
      const guarded = requireMcpAuth(
        auth,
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
