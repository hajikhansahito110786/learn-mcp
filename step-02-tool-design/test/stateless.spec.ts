import { exports } from "cloudflare:workers";
import { describe, it, expect } from "vitest";

const headers = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

async function callCreateNote(id: number, title: string) {
  const res = await exports.default.fetch(
    new Request("http://example.com/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: "create_note",
          arguments: { title, body: `Body for ${title}` },
        },
      }),
    }),
  );
  return { status: res.status, text: await res.text() };
}

describe("stateless server", () => {
  it("answers 20 concurrent create_note calls, each with its own title", async () => {
    const titles = Array.from(
      { length: 20 },
      (_, i) => `title-${String(i + 1).padStart(2, "0")}`,
    );
    const results = await Promise.all(
      titles.map((title, i) => callCreateNote(i + 1, title)),
    );

    results.forEach((result, i) => {
      expect(result.status).toBe(200);
      expect(result.text).toContain(`Saved note`);
      expect(result.text).toContain(titles[i]);
      expect(result.text).toContain(`"id":${i + 1}}`);
      for (const other of titles) {
        if (other !== titles[i]) {
          expect(result.text).not.toContain(other);
        }
      }
    });
  });
});
