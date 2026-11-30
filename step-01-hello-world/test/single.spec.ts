import { exports } from "cloudflare:workers";
import { it, expect } from "vitest";

it("answers one greet call", async () => {
  const started = Date.now();
  const res = await exports.default.fetch(
    new Request("http://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "greet", arguments: { name: "Haji" } },
      }),
    }),
  );
  const text = await res.text();
  console.log("single call took", Date.now() - started, "ms");
  expect(res.status).toBe(200);
  expect(text).toContain("Hello, Haji!");
});
