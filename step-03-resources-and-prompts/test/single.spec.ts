import { exports } from "cloudflare:workers";
import { it, expect } from "vitest";

async function callTool(name: string, args: Record<string, unknown>) {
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
        params: { name, arguments: args },
      }),
    }),
  );
  return { status: res.status, text: await res.text() };
}

it("creates a note", async () => {
  const { status, text } = await callTool("create_note", {
    title: "Karachi Foods call",
    body: "Ali wants a price list on Friday",
  });
  expect(status).toBe(200);
  expect(text).toContain("Saved note");
});

it("returns a recoverable error for an unknown note", async () => {
  const { status, text } = await callTool("get_note", { id: "nope1234" });
  expect(status).toBe(200);
  expect(text).toContain("No note with id");
  expect(text).toContain("list_notes");
});
