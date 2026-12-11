// The tenant router is the ONLY place that picks a database (TENANCY.md). Tools must not choose
// one themselves, so no file in src/ except tenant.ts may name a Hyperdrive binding or open a
// Postgres connection. A tool that did could skip the router (and its fail-closed checks) and
// reach the wrong company's database. Needs no database.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const sources = (env as unknown as { TEST_SOURCES: Record<string, string> }).TEST_SOURCES;

const ROUTER_FILE = "src/tenant.ts";
const FORBIDDEN: [what: string, pattern: RegExp][] = [
  ["names a Hyperdrive binding", /HYPERDRIVE/],
  ["opens a Postgres connection", /new\s+pg\.(Client|Pool)\b|new\s+(Client|Pool)\s*\(/],
  ["reads a connection string", /connectionString/],
];

describe("only the tenant router reaches a database", () => {
  it("reads the server's source files (never passes on an empty list)", () => {
    expect(Object.keys(sources)).toEqual(expect.arrayContaining([ROUTER_FILE, "src/tools.ts", "src/index.ts"]));
  });

  it("no file but src/tenant.ts names a binding, opens a connection or reads a connection string", () => {
    const offenders: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      if (file === ROUTER_FILE) continue;
      for (const [what, pattern] of FORBIDDEN) if (pattern.test(text)) offenders.push(`${file} ${what}`);
    }
    expect(offenders).toEqual([]);
  });

  it("the router itself maps both tiers", () => {
    expect(sources[ROUTER_FILE]).toMatch(/shared:\s*"HYPERDRIVE"/);
    expect(sources[ROUTER_FILE]).toMatch(/dedicated:\s*"HYPERDRIVE_DEDICATED"/);
  });

  it("the check itself bites", () => {
    const bad = 'const c = new pg.Client({ connectionString: env.HYPERDRIVE_DEDICATED.connectionString });';
    expect(FORBIDDEN.every(([, p]) => p.test(bad))).toBe(true);
  });
});
