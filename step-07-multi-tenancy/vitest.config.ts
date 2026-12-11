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

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations, TEST_SOURCES: sources } },
      }),
    ],
    test: {
      testTimeout: 30000,
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
