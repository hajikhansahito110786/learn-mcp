// Seeds the dedicated-tier test company, test-matrix-d, into the DEDICATED database only
// (stockroom_dedicated). Owner-only script, run by hand:
//
//   npm run seed:dedicated
//
// with OWNER_DATABASE_URL_DEDICATED exported in your shell. It reads the connection string only
// from process.env, never prints it, and refuses to write unless the connection reports the
// database stockroom_dedicated: company D's rows must never land in the shared database.
//
// What it writes. Like the shared companies (scripts/seed-tenancy.mjs), every text value starts
// with MATRIX-D, and company D has IDs 1 and 9002. ID 9002 exists ONLY in company D, so a shared
// company guessing 9002 must find nothing; company B's 9001 is not here, so D guessing 9001 must
// find nothing. Settings: GBP, month 10, threshold 9002. Step 8 (migration 009) adds D's policy
// documents, passages and product descriptions from scripts/seed-policies.ts (test embedder).
// test/tenancy/helpers.ts holds the same values; if you change one, change both.
//
// Safe to run twice: in one transaction it deletes company D's rows and inserts them again.
// app.tenant_id is set to company D for the transaction, exactly as the Worker does, so if the
// owner ever loses BYPASSRLS every row still passes the policies' WITH CHECK.
import {
  DEDICATED_DATABASE_NAME, connect, currentDatabase, describeError, readUrl,
} from "./db-script.ts";
import { MATRIX_POLICIES, deletePolicies, insertPolicies } from "./seed-policies.ts";

const ENV_VAR = "OWNER_DATABASE_URL_DEDICATED";
const ORG_D = "test-matrix-d";
const D_ONLY_ID = 9002;

const company = {
  categories: [{ id: 1, name: "MATRIX-D Tools" }],
  products: [
    { id: 1, category: 1, name: "MATRIX-D Widget", price: "30.00" },
    { id: D_ONLY_ID, category: 1, name: "MATRIX-D Secret Product", price: "40.00" },
  ],
  customers: [
    { id: 1, name: "MATRIX-D Customer", email: "customer-1@matrix-d.test", city: "MATRIX-D City" },
    { id: D_ONLY_ID, name: "MATRIX-D Secret Customer", email: "secret@matrix-d.test", city: "MATRIX-D Secret City" },
  ],
  orders: [
    { id: 1, customer: 1, date: "2026-01-13", items: [{ product: 1, quantity: 4 }] },
    { id: D_ONLY_ID, customer: D_ONLY_ID, date: "2026-01-14", items: [{ product: D_ONLY_ID, quantity: 1 }] },
  ],
  settings: { currency: "GBP", month: 10, threshold: "9002.00" },
};

const url = readUrl(ENV_VAR);
if (url === null) {
  console.error(`${ENV_VAR} is missing. Export it in your shell, then run npm run seed:dedicated. Nothing was changed.`);
  process.exit(1);
}

const c = await connect(url);
try {
  const name = await currentDatabase(c);
  if (name !== DEDICATED_DATABASE_NAME) {
    throw new Error(`${ENV_VAR} points at database "${name}", expected "${DEDICATED_DATABASE_NAME}". Nothing was changed.`);
  }

  await c.query("begin");
  try {
    await c.query("select set_config('app.tenant_id', $1, true)", [ORG_D]);

    // Children first, because of the foreign keys. Every statement names the company.
    await deletePolicies(c, ORG_D);
    for (const table of ["company_settings", "order_items", "orders", "products", "categories", "customers"]) {
      await c.query(`delete from ${table} where org_id = $1`, [ORG_D]);
    }
    const s = company.settings;
    await c.query(
      `insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
       values ($1, $2, $3, $4, 'seed-dedicated')`,
      [ORG_D, s.currency, s.month, s.threshold],
    );
    for (const k of company.categories) {
      await c.query("insert into categories (org_id, category_id, name) values ($1, $2, $3)", [ORG_D, k.id, k.name]);
    }
    for (const p of company.products) {
      await c.query(
        "insert into products (org_id, product_id, category_id, name, list_price) values ($1, $2, $3, $4, $5)",
        [ORG_D, p.id, p.category, p.name, p.price],
      );
    }
    for (const cu of company.customers) {
      await c.query(
        "insert into customers (org_id, customer_id, name, email, city) values ($1, $2, $3, $4, $5)",
        [ORG_D, cu.id, cu.name, cu.email, cu.city],
      );
    }
    for (const o of company.orders) {
      await c.query(
        "insert into orders (org_id, order_id, customer_id, order_date) values ($1, $2, $3, $4)",
        [ORG_D, o.id, o.customer, o.date],
      );
      for (const i of o.items) {
        await c.query(
          `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
           select $1, $2, $3, $4, list_price from products where org_id = $1 and product_id = $3`,
          [ORG_D, o.id, i.product, i.quantity],
        );
      }
    }
    await insertPolicies(c, ORG_D, MATRIX_POLICIES.D, "seed-dedicated");
    await c.query("commit");
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  }

  const r = await c.query(
    `select (select count(*) from customers where org_id = $1)::int as customers,
            (select count(*) from products where org_id = $1)::int as products,
            (select count(*) from orders where org_id = $1)::int as orders,
            (select count(*) from order_items where org_id = $1)::int as order_items,
            (select count(*) from company_settings where org_id = $1)::int as company_settings,
            (select count(*) from policy_documents where org_id = $1)::int as policy_documents,
            (select count(*) from policy_passages where org_id = $1)::int as policy_passages,
            (select count(*) from products where org_id = $1 and description_embedding is not null)::int as described_products`,
    [ORG_D],
  );
  console.log(`${ORG_D} in ${name}:`, r.rows[0]);
  console.log(`Done. Only ${ORG_D} has customer, product and order ${D_ONLY_ID}.`);
} catch (e) {
  console.error(`FAILED: ${describeError(e, [url])}`);
  process.exitCode = 1;
} finally {
  await c.end().catch(() => {});
}
