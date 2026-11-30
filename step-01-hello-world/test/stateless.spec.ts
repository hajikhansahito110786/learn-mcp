import { exports } from "cloudflare:workers";
import { describe, it, expect } from "vitest";

const headers = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

async function callGreet(id: number, name: string) {
  const res = await exports.default.fetch(
    new Request("http://example.com/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "greet", arguments: { name } },
      }),
    }),
  );
  return { status: res.status, text: await res.text() };
}

describe("stateless server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `user-${i + 1}`);
    const results = await Promise.all(
      names.map((name, i) => callGreet(i + 1, name)),
    );

    results.forEach((result, i) => {
      expect(result.status).toBe(200);
      expect(result.text).toContain(`Hello, ${names[i]}!`);
      expect(result.text).toContain(`"id":${i + 1}}`);
      for (const other of names) {
        if (other !== names[i]) {
          expect(result.text).not.toContain(`Hello, ${other}!`);
        }
      }
    });
  });
});
