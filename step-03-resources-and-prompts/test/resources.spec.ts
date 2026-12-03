import { exports } from "cloudflare:workers";
import { it, expect } from "vitest";

async function rpc(method: string, params: Record<string, unknown> = {}) {
  const res = await exports.default.fetch(
    new Request("http://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  return { status: res.status, text: await res.text() };
}

async function makeNote() {
  const { text } = await rpc("tools/call", {
    name: "create_note",
    arguments: { title: "Resource test", body: "Ali wants a price list on Friday" },
  });
  const match = text.match(/Saved note ([a-z0-9-]+):/);
  expect(match).not.toBeNull();
  return match![1];
}

it("lists the note:// template", async () => {
  const { status, text } = await rpc("resources/templates/list");
  expect(status).toBe(200);
  expect(text).toContain("note://{id}");
});

it("lists a saved note as a resource", async () => {
  const id = await makeNote();
  const { text } = await rpc("resources/list");
  expect(text).toContain(`note://${id}`);
});

it("reads one note as a resource", async () => {
  const id = await makeNote();
  const { status, text } = await rpc("resources/read", { uri: `note://${id}` });
  expect(status).toBe(200);
  expect(text).toContain("Ali wants a price list on Friday");
});

it("offers and returns the summarize_notes prompt", async () => {
  const list = await rpc("prompts/list");
  expect(list.text).toContain("summarize_notes");
  const get = await rpc("prompts/get", {
    name: "summarize_notes",
    arguments: { tag: "karachi" },
  });
  expect(get.text).toContain("list_notes");
  expect(get.text).toContain("karachi");
});
