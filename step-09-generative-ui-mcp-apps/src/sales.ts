import { forTenant, type TenantContext } from "./tenant";

type Row = Record<string, unknown>;

// Ten named questions. Each one is a fixed, reviewed, parameterized query.
// $1 is always the company (org_id), taken from the signed-in user, never from the model.
// Row-level security filters these rows too; the explicit org_id filter is a second guard,
// and the key for a correct plan on the (org_id, ...) primary keys.
export const QUESTIONS = {
  monthly_revenue: {
    about: "Revenue for each month",
    sql: `select to_char(date_trunc('month', o.order_date), 'YYYY-MM') as month, sum(oi.quantity * oi.unit_price) as revenue
          from order_items oi join orders o on o.org_id = oi.org_id and o.order_id = oi.order_id
          where oi.org_id = $1 group by 1 order by 1`,
  },
  top_products: {
    about: "The five products with the most revenue",
    sql: `select p.name, sum(oi.quantity) as units, sum(oi.quantity * oi.unit_price) as revenue
          from order_items oi join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
          where oi.org_id = $1 group by p.name order by revenue desc limit 5`,
  },
  best_customers: {
    about: "The five customers with the most revenue",
    sql: `select c.name, sum(oi.quantity * oi.unit_price) as revenue
          from order_items oi
          join orders o on o.org_id = oi.org_id and o.order_id = oi.order_id
          join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
          where oi.org_id = $1 group by c.name order by revenue desc limit 5`,
  },
  revenue_by_category: {
    about: "Revenue for each product category",
    sql: `select cat.name as category, sum(oi.quantity * oi.unit_price) as revenue
          from order_items oi
          join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
          join categories cat on cat.org_id = p.org_id and cat.category_id = p.category_id
          where oi.org_id = $1 group by cat.name order by revenue desc`,
  },
  orders_per_month: {
    about: "How many orders each month",
    sql: `select to_char(date_trunc('month', order_date), 'YYYY-MM') as month, count(*) as orders
          from orders where org_id = $1 group by 1 order by 1`,
  },
  average_order_value: {
    about: "Average value of one order, and the number of orders",
    sql: `select round(avg(t.total), 2) as average_order_value, count(*) as orders
          from (select order_id, sum(quantity * unit_price) as total from order_items where org_id = $1 group by order_id) t`,
  },
  customers_by_city: {
    about: "How many customers in each city",
    sql: `select city, count(*) as customers from customers where org_id = $1 group by city order by customers desc, city`,
  },
  slowest_products: {
    about: "The five products that sold the fewest units",
    sql: `select p.name, coalesce(sum(oi.quantity), 0) as units
          from products p left join order_items oi on oi.org_id = p.org_id and oi.product_id = p.product_id
          where p.org_id = $1 group by p.name order by units asc, p.name limit 5`,
  },
  last_order_per_customer: {
    about: "The date of each customer's most recent order, oldest first",
    sql: `select c.name, max(o.order_date) as last_order
          from customers c left join orders o on o.org_id = c.org_id and o.customer_id = c.customer_id
          where c.org_id = $1 group by c.name order by last_order asc nulls first`,
  },
  price_list: {
    about: "Every product with its category and list price",
    sql: `select p.name, cat.name as category, p.list_price
          from products p join categories cat on cat.org_id = p.org_id and cat.category_id = p.category_id
          where p.org_id = $1 order by cat.name, p.name`,
  },
} as const;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

export async function runQuestion(env: Env, tenant: TenantContext, name: QuestionName): Promise<Row[]> {
  return forTenant(env, tenant, async (db) => (await db.query(QUESTIONS[name].sql, [tenant.orgId])).rows as Row[]);
}

const TABLES = "('customers','categories','products','orders','order_items')";

// Reads only the catalog, but still goes through forTenant so every tool reaches Neon one way.
export async function describeSchema(env: Env, tenant: TenantContext) {
  return forTenant(env, tenant, async (db) => {
    const columns = await db.query(
      `select table_name, column_name, data_type, is_nullable from information_schema.columns
       where table_schema = 'public' and table_name in ${TABLES} order by table_name, ordinal_position`,
    );
    const keys = await db.query(
      `select tc.table_name, tc.constraint_type, string_agg(kcu.column_name, ', ' order by kcu.ordinal_position) as columns
       from information_schema.table_constraints tc
       join information_schema.key_column_usage kcu
         on kcu.constraint_name = tc.constraint_name and kcu.table_schema = tc.table_schema
       where tc.table_schema = 'public' and tc.constraint_type in ('PRIMARY KEY', 'FOREIGN KEY') and tc.table_name in ${TABLES}
       group by tc.table_name, tc.constraint_name, tc.constraint_type order by tc.table_name, tc.constraint_type`,
    );
    return { columns: columns.rows as Row[], keys: keys.rows as Row[] };
  });
}

// The same question asked of the flat spreadsheet and of the normalized tables.
// staging.flat_sales is shared sample data with no company in it. It is read-only here.
export const COMPARISONS = {
  distinct_customers: {
    about: "How many customers are there?",
    flat: "select count(distinct (customer_name, customer_city)) as customers from staging.flat_sales",
    normalized: "select count(*) as customers from customers where org_id = $1",
  },
  city_conflicts: {
    about: "Which customers have more than one city?",
    flat: "select customer_name, count(distinct customer_city) as cities from staging.flat_sales group by customer_name having count(distinct customer_city) > 1",
    normalized: "select name, count(distinct city) as cities from customers where org_id = $1 group by name having count(distinct city) > 1",
  },
} as const;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export async function compareDesigns(env: Env, tenant: TenantContext, name: ComparisonName) {
  return forTenant(env, tenant, async (db) => {
    const flat = await db.query(COMPARISONS[name].flat);
    const normalized = await db.query(COMPARISONS[name].normalized, [tenant.orgId]);
    return { flat: flat.rows as Row[], normalized: normalized.rows as Row[] };
  });
}

// get_sales_summary: totals grouped by month, product or customer.
// One fixed query per grouping, chosen by an enum, so no SQL is ever built from input.
// $1 company, $2 from date or null, $3 to date or null, $4 how many groups.
const SUMMARY_FILTER = `o.org_id = $1
  and ($2::date is null or o.order_date >= $2::date)
  and ($3::date is null or o.order_date <= $3::date)`;

const SUMMARY_SQL = {
  // Newest months first, so a limit keeps the most recent ones.
  month: `select to_char(date_trunc('month', o.order_date), 'YYYY-MM') as label,
            count(distinct o.order_id)::int as orders, sum(oi.quantity)::int as units,
            round(sum(oi.quantity * oi.unit_price), 2)::float8 as revenue
          from orders o join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
          where ${SUMMARY_FILTER}
          group by 1 order by 1 desc limit $4`,
  product: `select p.name as label,
              count(distinct o.order_id)::int as orders, sum(oi.quantity)::int as units,
              round(sum(oi.quantity * oi.unit_price), 2)::float8 as revenue
            from orders o
            join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
            join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
            where ${SUMMARY_FILTER}
            group by p.product_id, p.name order by revenue desc, p.name limit $4`,
  customer: `select c.name as label,
               count(distinct o.order_id)::int as orders, sum(oi.quantity)::int as units,
               round(sum(oi.quantity * oi.unit_price), 2)::float8 as revenue
             from orders o
             join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
             join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
             where ${SUMMARY_FILTER}
             group by c.customer_id, c.name order by revenue desc, c.name limit $4`,
} as const;

// The grand total covers every order in the range, not only the groups shown.
const GRAND_TOTAL_SQL = `select count(distinct o.order_id)::int as orders,
    coalesce(sum(oi.quantity), 0)::int as units,
    coalesce(round(sum(oi.quantity * oi.unit_price), 2), 0)::float8 as revenue
  from orders o join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
  where ${SUMMARY_FILTER}`;

export type SummaryBy = keyof typeof SUMMARY_SQL;
export type SummaryGroup = { label: string; orders: number; units: number; revenue: number };
export type SummaryTotals = { orders: number; units: number; revenue: number };

export async function salesSummary(
  env: Env,
  tenant: TenantContext,
  opts: { by: SummaryBy; from: string | null; to: string | null; limit: number },
): Promise<{ groups: SummaryGroup[]; grandTotal: SummaryTotals }> {
  return forTenant(env, tenant, async (db) => {
    const groups = await db.query<SummaryGroup>(SUMMARY_SQL[opts.by], [tenant.orgId, opts.from, opts.to, opts.limit]);
    const total = await db.query<SummaryTotals>(GRAND_TOTAL_SQL, [tenant.orgId, opts.from, opts.to]);
    return { groups: groups.rows, grandTotal: total.rows[0] };
  });
}
