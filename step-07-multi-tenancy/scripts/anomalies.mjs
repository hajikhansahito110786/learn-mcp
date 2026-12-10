import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
c.on("error", (e) => console.error("db error:", e.message));
await c.connect();

console.log("INSERT ANOMALY: add a new product that nobody has ordered yet");
try {
  await c.query(
    "insert into staging.flat_sales (product_name, product_category, product_price, quantity) values ('Mustard Oil 1L','Grocery',780,0)",
  );
  console.log("  inserted (unexpected)");
} catch (e) {
  console.log("  FAILED:", e.message);
}

console.log("DELETE ANOMALY: remove every order line of Peshawar Stores");
await c.query("begin");
const d = await c.query("delete from staging.flat_sales where customer_name = 'Peshawar Stores'");
const left = await c.query("select count(*) n from staging.flat_sales where customer_name = 'Peshawar Stores'");
console.log("  lines deleted:", d.rowCount, "| rows left for this customer:", left.rows[0].n, "(customer and email are gone)");
await c.query("rollback");
const back = await c.query("select count(*) n from staging.flat_sales where customer_name = 'Peshawar Stores'");
console.log("  after rollback, rows are back:", back.rows[0].n);
await c.end();
