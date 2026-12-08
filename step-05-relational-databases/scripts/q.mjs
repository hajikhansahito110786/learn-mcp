import pg from "pg";
const sql = process.argv[2];
if (!sql) { console.error('usage: node scripts/q.mjs "select 1"'); process.exit(1); }
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
c.on("error", (e) => console.error("db error:", e.message));
await c.connect();
const r = await c.query(sql);
console.table(r.rows);
await c.end();
