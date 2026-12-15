import pg from "pg";
const sql = process.argv[2];
if (!sql) { console.error('usage: node scripts/q.mjs "select 1"'); process.exit(1); }
// Owner-only script. It connects as the Neon owner role (neondb_owner), which has BYPASSRLS, so
// the forced row-level security policies don't bind it and it needs no app.tenant_id. That is
// why only this script, never the Worker, may hold OWNER_DATABASE_URL. The Worker connects as
// stockroom_connector (NOBYPASSRLS) through Hyperdrive, and that role is the real boundary.
const url = process.env.OWNER_DATABASE_URL;
if (!url) { console.error("OWNER_DATABASE_URL is missing"); process.exit(1); }
const c = new pg.Client({ connectionString: url });
c.on("error", (e) => console.error("db error:", e.message));
await c.connect();
const r = await c.query(sql);
console.table(r.rows);
await c.end();
