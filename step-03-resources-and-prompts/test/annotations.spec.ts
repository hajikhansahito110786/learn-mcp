import { exports } from "cloudflare:workers";
import { it, expect } from "vitest";

const headers = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

async function rpc(method: string, params: Record<string, unknown> = {}) {
  const res = await exports.default.fetch(
    new Request("http://example.com/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  return res.text();
}

it("lists four tools with the right hints", async () => {
  const text = await rpc("tools/list");
  for (const name of ["list_notes", "get_note", "create_note", "delete_note"]) {
    expect(text).toContain(`"name":"${name}"`);
  }
  expect(text).toContain('"readOnlyHint":true');
  expect(text).toContain('"destructiveHint":true');
  expect(text).toContain('"outputSchema"');
});

it("returns structured content from create_note", async () => {
  const text = await rpc("tools/call", {
    name: "create_note",
    arguments: { title: "Shape test", body: "Checking structuredContent" },
  });
  expect(text).toContain("structuredContent");
  expect(text).toContain('"title":"Shape test"');
});
