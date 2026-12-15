// Runs before every test file: applies migrations/*.sql to the local test D1. Already-applied
// migrations are skipped, so running it once per file is safe.
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

const migrations = (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS;
await applyD1Migrations(env.AUTH_DB, migrations);
