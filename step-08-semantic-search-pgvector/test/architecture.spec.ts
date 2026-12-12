// The tenant router is the ONLY place that picks a database (TENANCY.md). Tools must not choose
// one themselves, so no file in src/ except tenant.ts may name a Hyperdrive binding or open a
// Postgres connection. A tool that did could skip the router (and its fail-closed checks) and
// reach the wrong company's database. Needs no database.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const sources = (env as unknown as { TEST_SOURCES: Record<string, string> }).TEST_SOURCES;
const wranglerConfig = (env as unknown as { TEST_WRANGLER_CONFIG: string }).TEST_WRANGLER_CONFIG;

const ROUTER_FILE = "src/tenant.ts";
const FORBIDDEN: [what: string, pattern: RegExp][] = [
  ["names a Hyperdrive binding", /HYPERDRIVE/],
  ["opens a Postgres connection", /new\s+pg\.(Client|Pool)\b|new\s+(Client|Pool)\s*\(/],
  ["reads a connection string", /connectionString/],
];

// Step 8: only the embedder calls the model, so passages and questions are always embedded by the
// same one (a vector from another model can't be compared, even at the same length).
const EMBED_FILE = "src/embed.ts";
// env.AI, env["AI"], or destructuring { AI } out of env.
const AI_PATTERN = /\.\s*AI\b|\[\s*["'`]AI["'`]\s*\]|\{\s*(?:[\w$]+\s*,\s*)*AI\s*[},:]/;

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
    expect(AI_PATTERN.test("const r = await env.AI.run(model, { text });")).toBe(true);
    expect(AI_PATTERN.test('const { AI } = env;')).toBe(true);
    expect(AI_PATTERN.test('const model = env["AI"];')).toBe(true);
    expect(AI_PATTERN.test("// embeddings from Workers AI (bge-m3)")).toBe(false);
    const bad = 'const c = new pg.Client({ connectionString: env.HYPERDRIVE_DEDICATED.connectionString });';
    expect(FORBIDDEN.every(([, p]) => p.test(bad))).toBe(true);
  });
});

describe("only the embedder reaches the model", () => {
  it("no file but src/embed.ts names the AI binding", () => {
    expect(Object.keys(sources)).toEqual(expect.arrayContaining([EMBED_FILE]));
    const offenders = Object.entries(sources)
      .filter(([file, text]) => file !== EMBED_FILE && AI_PATTERN.test(text))
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });

  it("the embedder uses bge-m3, and the columns' 1,024 dimensions", () => {
    expect(sources["src/vectors.ts"]).toMatch(/EMBEDDING_MODEL = "@cf\/baai\/bge-m3"/);
    expect(sources["src/vectors.ts"]).toMatch(/EMBEDDING_DIMENSIONS = 1024\b/);
    expect(sources[EMBED_FILE]).toMatch(/env\.AI\.run\(EMBEDDING_MODEL/);
  });

  it("the deployed Worker never selects the test embedder", () => {
    // EMBEDDER=test belongs to vitest.config.ts only. Set in wrangler.jsonc it would make every
    // search compare word hashes instead of meanings.
    expect(wranglerConfig).toMatch(/"name": "learn-mcp-step-08"/); // never passes on an empty file
    expect(wranglerConfig).not.toMatch(/"EMBEDDER"\s*:/);
  });
});
