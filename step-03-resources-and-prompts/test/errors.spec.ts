import { exports } from "cloudflare:workers";
import { it, expect } from "vitest";

async function call(name: string, args: Record<string, unknown>) {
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

it("shows what the model sees for bad input", async () => {
  const empty = await call("create_note", { title: "", body: "x" });
  console.log("EMPTY TITLE:", empty.text);
  const missing = await call("get_note", {});
  console.log("MISSING ID:", missing.text);
  const gone = await call("delete_note", { id: "nope1234" });
  console.log("DELETE UNKNOWN:", gone.text);
  expect(empty.status).toBe(200);
});
