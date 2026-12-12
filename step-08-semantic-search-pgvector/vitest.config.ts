import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // Read the D1 migrations here, in Node.js, and hand them to the tests as a binding. The setup
  // file applies them to the LOCAL test D1 (a simulator: no Cloudflare account, no secrets).
  const migrations = await readD1Migrations(fileURLToPath(new URL("./migrations", import.meta.url)));

  // The server's source files, as text, for test/architecture.spec.ts (the tests run inside the
  // Workers runtime, which can't read the project folder itself).
  const srcDir = fileURLToPath(new URL("./src", import.meta.url));
  const sources: Record<string, string> = {};
  for (const f of readdirSync(srcDir).filter((n) => n.endsWith(".ts")).sort()) {
    sources[`src/${f}`] = readFileSync(`${srcDir}/${f}`, "utf8");
  }
  // The sample policies (policies/<company>/<document>.md) and the retrieval question set, as
  // text, for test/passages.spec.ts and test/retrieval.spec.ts.
  const policiesDir = fileURLToPath(new URL("./policies", import.meta.url));
  const policies: Record<string, string> = {};
  for (const company of readdirSync(policiesDir).sort()) {
    for (const f of readdirSync(`${policiesDir}/${company}`).filter((n) => n.endsWith(".md")).sort()) {
      policies[`${company}/${f}`] = readFileSync(`${policiesDir}/${company}/${f}`, "utf8");
    }
  }

  const evals = {
    questions: JSON.parse(readFileSync(fileURLToPath(new URL("./evals/retrieval.json", import.meta.url)), "utf8")),
    baseline: JSON.parse(readFileSync(fileURLToPath(new URL("./evals/baseline.json", import.meta.url)), "utf8")),
  };

  // The Worker's config, as text, so a test can check EMBEDDER is never set for the deployed Worker.
  const wranglerConfig = readFileSync(fileURLToPath(new URL("./wrangler.jsonc", import.meta.url)), "utf8");

  // The connector connection strings for the database tests, read from the shell (process.env),
  // never from a file. wrangler.jsonc declares `secrets.required`, so Wrangler loads only those
  // names from .dev.vars and would drop these test-only ones. A variable that isn't set is left
  // out, so its tests FAIL with "is missing" rather than skip. Only the connector role is passed:
  // no test needs the owner's connection string.
  const DATABASE_TEST_VARIABLES = ["CONNECTOR_DATABASE_URL", "CONNECTOR_DATABASE_URL_DEDICATED"] as const;
  const databaseBindings: Record<string, string> = {};
  for (const name of DATABASE_TEST_VARIABLES) {
    const value = process.env[name];
    if (value) databaseBindings[name] = value;
  }

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // No remote bindings: the AI binding is never reached from a test, so tests and CI need
        // no network and no Cloudflare login. Embeddings come from the deterministic test
        // embedder instead (EMBEDDER=test, read by src/embed.ts).
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            TEST_SOURCES: sources,
            TEST_WRANGLER_CONFIG: wranglerConfig,
            TEST_POLICIES: policies,
            TEST_EVALS: evals,
            EMBEDDER: "test",
            ...databaseBindings,
          },
        },
      }),
    ],
    test: {
      testTimeout: 30000,
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
