// Seeds the two companies the cross-tenant suite (test/tenancy/) uses: test-matrix-a and
// test-matrix-b. Owner-only script: run it yourself with
//
//   npm run seed:tenancy
//
// with OWNER_DATABASE_URL exported in your shell (the script reads only process.env)
//
// What it writes. Each company gets a category, a product, a customer and an order with one
// line, all with ID 1, so a guess of "1" by company A always lands on A's own row. Company B also
// gets customer 9001, product 9001 and order 9001, which company A does not have: the tests
// guess those IDs as A and must find nothing. Every text value starts with MATRIX-A or MATRIX-B,
// so a test can spot the other company's data in any tool result. Each company also gets one
// company_settings row (migration 008, so run `npm run migrate` first): A is PKR, month 7,
// threshold 1000; B is EUR, month 4, threshold 9001. Step 8 (migration 009) adds each company's
// policy documents, passages and product descriptions from scripts/seed-policies.ts, embedded
// with the deterministic test embedder.
//
// Safe to run twice. For each company, in its own transaction, it deletes that company's rows
// and inserts them again, so the markers are always exactly as below (and an order left over by
// an interrupted test run is removed). It touches only these two hard-coded company IDs.
//
// app.tenant_id. The owner role (neondb_owner) has BYPASSRLS, so the policies don't bind it.
// The script still sets app.tenant_id to the company it is writing, per transaction, exactly as
// the Worker does: if the owner ever loses BYPASSRLS, or these statements are reused under the
// connector role, every row still passes the policies' WITH CHECK, and a typo that writes the
// wrong company would be refused instead of silently mixing companies.
import pg from "pg";
import { MATRIX_POLICIES, deletePolicies, insertPolicies } from "./seed-policies.ts";

const ORG_A = "test-matrix-a";
const ORG_B = "test-matrix-b";
const B_ONLY_ID = 9001;

// The marker rows. test/tenancy/helpers.ts holds the same values; if you change one, change both.
const COMPANIES = [
  {
    org: ORG_A,
    mark: "MATRIX-A",
    policies: MATRIX_POLICIES.A,
    categories: [{ id: 1, name: "MATRIX-A Tools" }],
    products: [{ id: 1, category: 1, name: "MATRIX-A Widget", price: "10.00" }],
    customers: [{ id: 1, name: "MATRIX-A Customer", email: "customer-1@matrix-a.test", city: "MATRIX-A City" }],
    orders: [{ id: 1, customer: 1, date: "2026-01-10", items: [{ product: 1, quantity: 2 }] }],
    // Settings can't carry the MATRIX text (a currency is three capitals), so B's are told apart
    // by their values: EUR, month 4 and the threshold 9001.
    settings: { currency: "PKR", month: 7, threshold: "1000.00" },
  },
  {
    org: ORG_B,
    mark: "MATRIX-B",
    policies: MATRIX_POLICIES.B,
    categories: [{ id: 1, name: "MATRIX-B Tools" }],
    products: [
      { id: 1, category: 1, name: "MATRIX-B Widget", price: "20.00" },
      { id: B_ONLY_ID, category: 1, name: "MATRIX-B Secret Product", price: "99.00" },
    ],
    customers: [
      { id: 1, name: "MATRIX-B Customer", email: "customer-1@matrix-b.test", city: "MATRIX-B City" },
      { id: B_ONLY_ID, name: "MATRIX-B Secret Customer", email: "secret@matrix-b.test", city: "MATRIX-B Secret City" },
    ],
    orders: [
      { id: 1, customer: 1, date: "2026-01-11", items: [{ product: 1, quantity: 3 }] },
      { id: B_ONLY_ID, customer: B_ONLY_ID, date: "2026-01-12", items: [{ product: B_ONLY_ID, quantity: 5 }] },
    ],
    settings: { currency: "EUR", month: 4, threshold: "9001.00" },
  },
];

const url = process.env.OWNER_DATABASE_URL;
if (!url) {
  console.error("OWNER_DATABASE_URL is missing. Export it in your shell, then run npm run seed:tenancy. Nothing was changed.");
  process.exit(1);
}

const c = new pg.Client({ connectionString: url });
c.on("error", (e) => console.error("db error:", e.message));
await c.connect();

async function seedCompany(company) {
  const { org } = company;
  await c.query("begin");
  try {
    // Local to this transaction (the `true`), so it ends at COMMIT and can't leak into the
    // next company's transaction.
    await c.query("select set_config('app.tenant_id', $1, true)", [org]);
    const check = await c.query("select current_setting('app.tenant_id', true) as t");
    if (check.rows[0].t !== org) throw new Error(`app.tenant_id is ${check.rows[0].t}, expected ${org}`);

    // Children first, because of the foreign keys. Every statement names the company.
    await deletePolicies(c, org);
    for (const table of ["company_settings", "order_items", "orders", "products", "categories", "customers"]) {
      await c.query(`delete from ${table} where org_id = $1`, [org]);
    }

    // Migration 008's table. Re-inserted every run, so a settings test interrupted before it
    // put A's values back is repaired by running this script again.
    const s = company.settings;
    await c.query(
      `insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
       values ($1, $2, $3, $4, 'seed-tenancy')`,
      [org, s.currency, s.month, s.threshold],
    );

    for (const k of company.categories) {
      await c.query("insert into categories (org_id, category_id, name) values ($1, $2, $3)", [org, k.id, k.name]);
    }
    for (const p of company.products) {
      await c.query(
        "insert into products (org_id, product_id, category_id, name, list_price) values ($1, $2, $3, $4, $5)",
        [org, p.id, p.category, p.name, p.price],
      );
    }
    for (const cu of company.customers) {
      await c.query(
        "insert into customers (org_id, customer_id, name, email, city) values ($1, $2, $3, $4, $5)",
        [org, cu.id, cu.name, cu.email, cu.city],
      );
    }
    for (const o of company.orders) {
      await c.query(
        "insert into orders (org_id, order_id, customer_id, order_date) values ($1, $2, $3, $4)",
        [org, o.id, o.customer, o.date],
      );
      for (const i of o.items) {
        // unit_price is the product's list price, as create_order does.
        await c.query(
          `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
           select $1, $2, $3, $4, list_price from products where org_id = $1 and product_id = $3`,
          [org, o.id, i.product, i.quantity],
        );
      }
    }
    await insertPolicies(c, org, company.policies, "seed-tenancy");
    await c.query("commit");
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  }
}

try {
  for (const company of COMPANIES) {
    await seedCompany(company);
    const r = await c.query(
      `select (select count(*) from customers where org_id = $1)::int as customers,
              (select count(*) from products where org_id = $1)::int as products,
              (select count(*) from orders where org_id = $1)::int as orders,
              (select count(*) from order_items where org_id = $1)::int as order_items,
              (select count(*) from company_settings where org_id = $1)::int as company_settings,
              (select count(*) from policy_documents where org_id = $1)::int as policy_documents,
              (select count(*) from policy_passages where org_id = $1)::int as policy_passages,
              (select count(*) from products where org_id = $1 and description_embedding is not null)::int as described_products`,
      [company.org],
    );
    console.log(company.org, r.rows[0]);
  }
  console.log(`Done. Only ${ORG_B} has customer, product and order ${B_ONLY_ID}.`);
} catch (e) {
  console.error("FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await c.end();
}
