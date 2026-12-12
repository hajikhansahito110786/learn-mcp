import pg from "pg";

const org = process.argv[2];
if (!org || !/^[0-9a-f-]{36}$/.test(org)) {
  console.error("usage: node scripts/seed.mjs <company-id>");
  process.exit(1);
}

// Owner-only script. It connects as the Neon owner role (neondb_owner), which has BYPASSRLS, so
// the forced row-level security policies don't bind it and it needs no app.tenant_id. That is
// why only this script, never the Worker, may hold OWNER_DATABASE_URL. The Worker connects as
// stockroom_connector (NOBYPASSRLS) through Hyperdrive, and that role is the real boundary.
const url = process.env.OWNER_DATABASE_URL;
if (!url) { console.error("OWNER_DATABASE_URL is missing"); process.exit(1); }
const c = new pg.Client({ connectionString: url });
c.on("error", (e) => console.error("db error:", e.message));
await c.connect();

// Copy the demo company's rows into the given company. Safe to run twice.
try {
  await c.query("begin");
  await c.query(`insert into customers (org_id, customer_id, name, email, city)
    select $1, customer_id, name, email, city from customers where org_id = 'demo' on conflict do nothing`, [org]);
  await c.query(`insert into categories (org_id, category_id, name)
    select $1, category_id, name from categories where org_id = 'demo' on conflict do nothing`, [org]);
  // description since step 8 (migration 009). Embeddings are not copied: npm run embed makes them.
  await c.query(`insert into products (org_id, product_id, category_id, name, list_price, description)
    select $1, product_id, category_id, name, list_price, description from products where org_id = 'demo' on conflict do nothing`, [org]);
  await c.query(`insert into orders (org_id, order_id, customer_id, order_date)
    select $1, order_id, customer_id, order_date from orders where org_id = 'demo' on conflict do nothing`, [org]);
  await c.query(`insert into order_items (org_id, order_id, product_id, quantity, unit_price)
    select $1, order_id, product_id, quantity, unit_price from order_items where org_id = 'demo' on conflict do nothing`, [org]);
  await c.query("commit");
} catch (e) {
  await c.query("rollback");
  console.error("FAILED:", e.message);
  process.exitCode = 1;
}

const r = await c.query(
  "select (select count(*) from customers where org_id = $1) as customers, (select count(*) from orders where org_id = $1) as orders, (select count(*) from order_items where org_id = $1) as items",
  [org],
);
console.log(r.rows[0]);
await c.end();
