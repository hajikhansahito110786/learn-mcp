import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";

const url = process.env.OWNER_DATABASE_URL;
if (!url) { console.error("OWNER_DATABASE_URL is missing"); process.exit(1); }

const client = new pg.Client({ connectionString: url });
client.on("error", (e) => console.error("db error:", e.message));
await client.connect();

await client.query(
  "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
);
const done = new Set((await client.query("select name from schema_migrations")).rows.map((r) => r.name));
const files = readdirSync("db/migrations").filter((f) => f.endsWith(".sql")).sort();

for (const f of files) {
  if (done.has(f)) { console.log("skip   ", f); continue; }
  const sql = readFileSync(`db/migrations/${f}`, "utf8");
  try {
    await client.query("begin");
    await client.query(sql);
    await client.query("insert into schema_migrations(name) values ($1)", [f]);
    await client.query("commit");
    console.log("applied", f);
  } catch (e) {
    await client.query("rollback");
    console.error("FAILED ", f, e.message);
    process.exitCode = 1;
    break;
  }
}
await client.end();
