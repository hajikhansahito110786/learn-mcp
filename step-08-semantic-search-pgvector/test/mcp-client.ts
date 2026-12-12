// Connects the official MCP client to the real server, in-process, as a given tenant.
//
// It skips OAuth on purpose: the tests build the TenantContext themselves (usually with
// resolveTenant against the local test D1) and hand it to createServer, exactly as index.ts does
// after the token is verified. Everything after that point (tool schemas, handlers, refusals) is
// the production code. The client speaks protocol revision 2026-07-28, as Claude and ChatGPT do.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { createServer } from "../src/tools";
import type { TenantContext } from "../src/tenant";

// serverEnv defaults to the test runtime's env. The cross-tenant suite (test/tenancy/) passes one
// whose HYPERDRIVE points at CONNECTOR_DATABASE_URL, so the tools reach Neon as the connector role.
export async function connectAs(tenant: TenantContext, serverEnv: Env = env): Promise<Client> {
  const handler = createMcpHandler(() => createServer(serverEnv, tenant));
  const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
    fetch: (input, init) => {
      // An in-process Request never goes over the network, so nothing adds the Host header a real
      // client always sends. The agents handler checks Host on localhost URLs (DNS-rebinding
      // protection) and returns 403 "Missing Host header" without it, so set it as a client would.
      const request = new Request(input, init);
      request.headers.set("Host", new URL(request.url).host);
      return handler.fetch(request);
    },
  });
  const client = new Client(
    { name: "learn-mcp-step-08-tests", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(transport);
  return client;
}

// The text of a tool result, for asserting on refusals.
export function textOf(result: { content?: unknown }): string {
  const content = Array.isArray(result.content) ? result.content : [];
  return content
    .map((c: unknown) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : ""))
    .join("\n");
}
