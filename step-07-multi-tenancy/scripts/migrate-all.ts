// Applies db/migrations/*.sql, in order, to EVERY tenant database: the shared one and each
// dedicated one. Owner-only script, run by hand:
//
//   npm run migrate          (the same as npm run migrate:all)
//
// with OWNER_DATABASE_URL and OWNER_DATABASE_URL_DEDICATED exported in your shell. It reads
// connection strings only from process.env and never prints one: it prints each database's
// label and name, and each migration's name with "applied" or "skip".
//
// Fail closed:
//   - every variable must be set before anything connects;
//   - the dedicated connection must report the database stockroom_dedicated, and no two
//     variables may point at the same database (the same string pasted twice would otherwise
//     "migrate" one database twice and leave the other behind);
//   - each migration runs in its own transaction; the first failure stops the whole run;
//   - at the end, every database must have exactly the same applied migrations, or it exits 1.
import { readdirSync, readFileSync } from "node:fs";
import type pg from "pg";
import {
  DEDICATED_DATABASE_NAME, TENANT_DATABASES, connect, currentDatabase, describeError, readUrl,
} from "./db-script.ts";

const MIGRATIONS_DIR = "db/migrations";

const missing = TENANT_DATABASES.filter((d) => readUrl(d.envVar) === null).map((d) => d.envVar);
if (missing.length > 0) {
  console.error(`Missing environment variable(s): ${missing.join(", ")}. Nothing was changed.`);
  process.exit(1);
}
const urls = TENANT_DATABASES.map((d) => readUrl(d.envVar) as string);

const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
if (files.length === 0) {
  console.error(`No migrations found in ${MIGRATIONS_DIR}. Run this from the step folder.`);
  process.exit(1);
}

type Open = { label: string; envVar: string; name: string; client: pg.Client };
const open: Open[] = [];

async function closeAll(): Promise<void> {
  for (const o of open) await o.client.end().catch(() => {});
}

try {
  // 1. Connect to every database and check it is the one we expect, before changing anything.
  for (const [i, d] of TENANT_DATABASES.entries()) {
    const client = await connect(urls[i]);
    const name = await currentDatabase(client);
    open.push({ label: d.label, envVar: d.envVar, name, client });
    if (d.expected !== null && name !== d.expected) {
      throw new Error(`${d.envVar} points at database "${name}", expected "${d.expected}"`);
    }
    if (d.expected === null && name === DEDICATED_DATABASE_NAME) {
      throw new Error(`${d.envVar} (the ${d.label} database) points at ${DEDICATED_DATABASE_NAME}`);
    }
  }
  const names = open.map((o) => o.name);
  if (new Set(names).size !== names.length) {
    throw new Error(`two variables point at the same database (${names.join(", ")}). Nothing was changed.`);
  }

  // 2. Apply pending migrations, database by database.
  for (const o of open) {
    console.log(`\n== ${o.label} database: ${o.name} (from ${o.envVar})`);
    await o.client.query(
      "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    const done = new Set(
      (await o.client.query<{ name: string }>("select name from schema_migrations")).rows.map((r) => r.name),
    );
    for (const f of files) {
      if (done.has(f)) {
        console.log(`  skip    ${f}`);
        continue;
      }
      const sql = readFileSync(`${MIGRATIONS_DIR}/${f}`, "utf8");
      try {
        await o.client.query("begin");
        await o.client.query(sql);
        await o.client.query("insert into schema_migrations(name) values ($1)", [f]);
        await o.client.query("commit");
        console.log(`  applied ${f}`);
      } catch (e) {
        await o.client.query("rollback").catch(() => {});
        throw new Error(`${o.label} database ${o.name}: ${f} failed (rolled back): ${describeError(e, urls)}`);
      }
    }
  }

  // 3. Drift check: every database must now have the same applied migrations.
  const applied = await Promise.all(
    open.map(async (o) =>
      (await o.client.query<{ name: string }>("select name from schema_migrations")).rows
        .map((r) => r.name)
        .sort() // sorted here, not in SQL, so the order matches files exactly whatever the collation
        .join(","),
    ),
  );
  if (applied.some((a) => a !== files.join(","))) {
    throw new Error("the databases' applied migrations differ from each other or from db/migrations");
  }
  console.log(`\nDone. ${open.length} databases, each with ${files.length} migrations applied.`);
} catch (e) {
  console.error(`\nFAILED: ${describeError(e, urls)}`);
  process.exitCode = 1;
} finally {
  await closeAll();
}
