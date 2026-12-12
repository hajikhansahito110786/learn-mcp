import { z } from "zod";
import { forTenant, type TenantContext } from "./tenant";

// ---------- Cursor ----------
// The cursor is the (order_date, order_id) of the last order on a page, as base64 JSON.
// It is opaque to the model, but it is still untrusted input: decode it and check it with Zod.
const cursorSchema = z.object({
  d: z.iso.date(),
  id: z.number().int().positive(),
});
type Cursor = z.infer<typeof cursorSchema>;

export function encodeCursor(c: Cursor): string {
  return btoa(JSON.stringify(c));
}

export function decodeCursor(raw: string): Cursor | null {
  try {
    const parsed = cursorSchema.safeParse(JSON.parse(atob(raw)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null; // not base64, or not JSON
  }
}

// ---------- list_orders ----------
export type OrderRow = {
  order_id: number;
  order_date: string;
  customer_id: number;
  customer_name: string;
  items: number;
  total: number;
};

export type ListOrdersFilters = {
  from: string | null;
  to: string | null;
  customerId: number | null;
  productId: number | null;
  limit: number;
  after: Cursor | null;
};

// Newest first. Keyset pagination: the next page starts strictly after the last
// (order_date, order_id) seen, so pages never skip or repeat a row when new orders arrive,
// and the database never counts past rows the way OFFSET does.
const LIST_ORDERS_SQL = `
  select o.order_id,
         to_char(o.order_date, 'YYYY-MM-DD') as order_date,
         o.customer_id,
         c.name as customer_name,
         count(oi.product_id)::int as items,
         coalesce(round(sum(oi.quantity * oi.unit_price), 2), 0)::float8 as total
  from orders o
  join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
  left join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
  where o.org_id = $1
    and ($2::date is null or o.order_date >= $2::date)
    and ($3::date is null or o.order_date <= $3::date)
    and ($4::int is null or o.customer_id = $4::int)
    and ($5::int is null or exists (
          select 1 from order_items x
          where x.org_id = o.org_id and x.order_id = o.order_id and x.product_id = $5::int))
    and ($6::date is null or (o.order_date, o.order_id) < ($6::date, $7::int))
  group by o.org_id, o.order_id, o.order_date, o.customer_id, c.name
  order by o.order_date desc, o.order_id desc
  limit $8`;

export async function listOrders(
  env: Env,
  tenant: TenantContext,
  f: ListOrdersFilters,
): Promise<{ orders: OrderRow[]; nextCursor: string | null }> {
  return forTenant(env, tenant, async (db) => {
    // Ask for one extra row: if it comes back, there is another page.
    const res = await db.query<OrderRow>(LIST_ORDERS_SQL, [
      tenant.orgId, f.from, f.to, f.customerId, f.productId,
      f.after?.d ?? null, f.after?.id ?? null, f.limit + 1,
    ]);
    const orders = res.rows.slice(0, f.limit);
    const last = orders[orders.length - 1];
    const nextCursor =
      res.rows.length > f.limit && last ? encodeCursor({ d: last.order_date, id: last.order_id }) : null;
    return { orders, nextCursor };
  });
}

// ---------- list_products and list_customers ----------
// Lookups so the model can find real IDs before create_order instead of guessing them.
// The name filter is a plain case-insensitive substring match with position(), not LIKE,
// so a '%' or '_' typed by the user is matched literally and never acts as a wildcard.
export type ProductRow = { product_id: number; name: string; category: string; list_price: number };
export type CustomerRow = { customer_id: number; name: string; city: string };

const LIST_PRODUCTS_SQL = `
  select p.product_id, p.name, cat.name as category, p.list_price::float8 as list_price
  from products p
  join categories cat on cat.org_id = p.org_id and cat.category_id = p.category_id
  where p.org_id = $1
    and ($2::text is null or position(lower($2::text) in lower(p.name)) > 0)
  order by p.name, p.product_id
  limit $3`;

const LIST_CUSTOMERS_SQL = `
  select c.customer_id, c.name, c.city
  from customers c
  where c.org_id = $1
    and ($2::text is null or position(lower($2::text) in lower(c.name)) > 0)
  order by c.name, c.customer_id
  limit $3`;

export async function listProducts(
  env: Env,
  tenant: TenantContext,
  opts: { name: string | null; limit: number },
): Promise<ProductRow[]> {
  return forTenant(env, tenant, async (db) =>
    (await db.query<ProductRow>(LIST_PRODUCTS_SQL, [tenant.orgId, opts.name, opts.limit])).rows,
  );
}

export async function listCustomers(
  env: Env,
  tenant: TenantContext,
  opts: { name: string | null; limit: number },
): Promise<CustomerRow[]> {
  return forTenant(env, tenant, async (db) =>
    (await db.query<CustomerRow>(LIST_CUSTOMERS_SQL, [tenant.orgId, opts.name, opts.limit])).rows,
  );
}

// ---------- create_order ----------
export type NewOrder = {
  customerId: number;
  orderDate: string | null; // null means today, in the database's clock
  items: { productId: number; quantity: number }[];
};

export type CreatedOrder = {
  order_id: number;
  order_date: string;
  customer_id: number;
  items: { product_id: number; quantity: number; unit_price: number }[];
  total: number;
};

// The same words whether the row does not exist or belongs to another company, so the
// answer never reveals that another company has a customer or product with that ID.
export const NOT_FOUND = "not found";

export type CreateOrderResult =
  | { ok: true; order: CreatedOrder }
  | { ok: false; reason: typeof NOT_FOUND; what: "customer" | "product"; ids: number[] };

export async function createOrder(env: Env, tenant: TenantContext, input: NewOrder): Promise<CreateOrderResult> {
  return forTenant(env, tenant, async (db) => {
    // Serialize order creation per company until COMMIT, so two calls can't both pick the
    // same next order_id. The two-key form namespaces the lock to this purpose.
    await db.query("select pg_advisory_xact_lock(hashtext('create_order'), hashtext($1))", [tenant.orgId]);

    const customer = await db.query(
      "select 1 from customers where org_id = $1 and customer_id = $2",
      [tenant.orgId, input.customerId],
    );
    if (customer.rowCount === 0) {
      return { ok: false, reason: NOT_FOUND, what: "customer", ids: [input.customerId] };
    }

    const wanted = input.items.map((i) => i.productId);
    const found = await db.query<{ product_id: number }>(
      "select product_id from products where org_id = $1 and product_id = any($2::int[])",
      [tenant.orgId, wanted],
    );
    const foundIds = new Set(found.rows.map((r) => r.product_id));
    const missing = wanted.filter((id) => !foundIds.has(id));
    if (missing.length > 0) {
      return { ok: false, reason: NOT_FOUND, what: "product", ids: missing };
    }

    const next = await db.query<{ next: number }>(
      "select coalesce(max(order_id), 0) + 1 as next from orders where org_id = $1",
      [tenant.orgId],
    );
    const orderId = next.rows[0].next;

    const order = await db.query<{ order_date: string }>(
      `insert into orders (org_id, order_id, customer_id, order_date)
       values ($1, $2, $3, coalesce($4::date, current_date))
       returning to_char(order_date, 'YYYY-MM-DD') as order_date`,
      [tenant.orgId, orderId, input.customerId, input.orderDate],
    );

    // unit_price is copied from the catalog's list_price inside this transaction: the price at
    // the time of sale, read by the database, never taken from the model.
    const lines = await db.query<{ product_id: number; quantity: number; unit_price: number }>(
      `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
       select $1::text, $2::int, i.product_id, i.quantity, p.list_price
       from unnest($3::int[], $4::int[]) as i(product_id, quantity)
       join products p on p.org_id = $1 and p.product_id = i.product_id
       returning product_id, quantity, unit_price::float8 as unit_price`,
      [tenant.orgId, orderId, wanted, input.items.map((i) => i.quantity)],
    );
    // Every product was checked above, so this only fails if something changed underneath.
    // Throwing rolls the whole order back: never an order header without all its lines.
    if (lines.rowCount !== input.items.length) {
      throw new Error("order lines did not match the request");
    }

    const total = Math.round(lines.rows.reduce((s, l) => s + l.quantity * l.unit_price, 0) * 100) / 100;
    return {
      ok: true,
      order: {
        order_id: orderId,
        order_date: order.rows[0].order_date,
        customer_id: input.customerId,
        items: lines.rows,
        total,
      },
    };
  });
}
