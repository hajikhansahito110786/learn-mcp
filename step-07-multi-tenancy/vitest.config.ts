import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  // Read the D1 migrations here, in Node.js, and hand them to the tests as a binding. The setup
  // file applies them to the LOCAL test D1 (a simulator: no Cloudflare account, no secrets).
  const migrations = await readD1Migrations(fileURLToPath(new URL("./migrations", import.meta.url)));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
      }),
    ],
    test: {
      testTimeout: 30000,
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
