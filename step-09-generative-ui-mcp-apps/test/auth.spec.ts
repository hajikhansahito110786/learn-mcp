import { exports } from "cloudflare:workers";
import { it, expect } from "vitest";

const call = (path: string, init?: RequestInit) =>
  exports.default.fetch(new Request(`http://example.com${path}`, init));

it("rejects /mcp without a token and says where to sign in", async () => {
  const res = await call("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  expect(res.status).toBe(401);
  expect(res.headers.get("www-authenticate")).toBeTruthy();
});

it("serves protected-resource metadata", async () => {
  const res = await call("/.well-known/oauth-protected-resource");
  expect(res.status).toBe(200);
  const body = (await res.json()) as { resource: string };
  expect(body.resource).toContain("/mcp");
});

it("serves the login and consent pages", async () => {
  expect((await call("/login")).status).toBe(200);
  expect((await call("/consent")).status).toBe(200);
});

it("returns 404 for unknown paths", async () => {
  expect((await call("/nope")).status).toBe(404);
});
