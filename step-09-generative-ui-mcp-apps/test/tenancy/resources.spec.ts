// Cross-tenant cases for the server's resources: the step 9 widgets (ui:// resources).
//
// A widget resource takes no identifiers, so the attack is different from a tool's: the risk is a
// widget's HTML carrying one company's data to another (for example, rows baked into the template
// or a cache keyed on the URI alone). So every matrix company, on both tiers and as an admin and a
// plain member, must read byte-identical HTML that contains no company's MATRIX text and none of
// the companies' or users' IDs. Data then reaches a widget only as a tool result, which the
// server checked as the signed-in user (tools.spec.ts).
//
// Listing and reading these resources touches no database: only the LOCAL test D1, to resolve
// the matrix users exactly as index.ts does for a real request.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import {
  MARK_A, MARK_B, MARK_D, ORG_A, ORG_B, ORG_D, RESOURCES_WITH_CASES,
  resetLocalAuth, tenantFor, type MatrixUser,
} from "./helpers";
import { connectAs } from "../mcp-client";

// Each matrix company through an admin and a member (A, D) or its admin (B).
const READERS: [user: MatrixUser, org: string][] = [
  ["matrix-alice", ORG_A],
  ["matrix-bob", ORG_A],
  ["matrix-carol", ORG_B],
  ["matrix-erin", ORG_D],
  ["matrix-frank", ORG_D],
];
const SECRETS = [MARK_A, MARK_B, MARK_D, ORG_A, ORG_B, ORG_D, ...READERS.map(([u]) => u)];

const clients: Client[] = [];

beforeAll(async () => {
  await resetLocalAuth();
  for (const [user, org] of READERS) clients.push(await connectAs(await tenantFor(user, org)));
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

async function textOf(client: Client, uri: string): Promise<string> {
  const { contents } = await client.readResource({ uri });
  return contents.map((c) => ("text" in c ? String(c.text) : "")).join("");
}

describe("widget resources carry no company's data", () => {
  it("covers every widget resource (never passes on an empty list)", () => {
    expect(RESOURCES_WITH_CASES.filter((u) => u.startsWith("ui://")).length).toBeGreaterThan(0);
  });

  for (const uri of RESOURCES_WITH_CASES.filter((u) => u.startsWith("ui://"))) {
    it(`${uri}: identical for every company, user and tier, and names none of them`, async () => {
      const texts = await Promise.all(clients.map((c) => textOf(c, uri)));
      expect(texts[0].length).toBeGreaterThan(0);
      for (const t of texts) expect(t).toBe(texts[0]);
      for (const secret of SECRETS) expect(texts[0]).not.toContain(secret);
    });
  }
});
