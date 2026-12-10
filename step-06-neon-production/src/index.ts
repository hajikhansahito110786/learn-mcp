import { createAuth } from "./auth";
import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { loginHtml, consentHtml } from "./pages";
import { createServer, identify } from "./tools";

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
    if (url.pathname === "/consent") return html(consentHtml);
    if (url.pathname === "/mcp") {
      const guarded = requireMcpAuth(
        auth,
        async (req, claims) => {
          const who = await identify(env, claims);
          if (!who) return new Response("No company membership for this user.", { status: 403 });
          return createMcpHandler(() => createServer(env, who))(req, env, ctx);
        },
        { resource: `${env.BETTER_AUTH_URL}/mcp` },
      );
      return guarded(request);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
