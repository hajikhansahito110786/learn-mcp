// A DELIBERATELY BAD tool, for comparison only. Never imported by the server.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadTool(server: McpServer, env: Env) {
  server.registerTool(
    "do_it",
    {
      // No description, a vague name, and a schema that accepts anything.
      inputSchema: z.object({
        a: z.any(),
        b: z.any().optional(),
      }),
    },
    async ({ a, b }) => {
      // Does three different jobs depending on guesses about the input.
      if (b === undefined) {
        const found = await env.NOTES.get(String(a));
        return { content: [{ type: "text", text: String(found) }] };
      }
      await env.NOTES.put(String(a), String(b));
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
