// Schemas shared by a tool and its widget. The server validates its input and structuredContent
// with them, and the widget (widgets/, bundled for the browser) parses what the host hands it,
// and builds what it sends, with the very same schema, so the two can never drift apart. This
// file imports only zod: nothing from the Worker, so it is safe to bundle into a widget.
import { z } from "zod";

// ---------- Building blocks ----------
export const isoDate = z.iso.date();
export const idSchema = z.number().int().positive().max(2147483647); // fits a Postgres int
export const nameFilter = z.string().trim().min(1).max(100);

// ---------- list_orders ----------
export const orderSchema = z.object({
  order_id: z.number(),
  order_date: z.string(),
  customer_id: z.number(),
  customer_name: z.string(),
  items: z.number(),
  total: z.number(),
});

export const listOrdersOutputSchema = z.object({
  orders: z.array(orderSchema),
  nextCursor: z.string().nullable(),
});

export type Order = z.infer<typeof orderSchema>;
export type ListOrdersOutput = z.infer<typeof listOrdersOutputSchema>;

// ---------- get_sales_summary ----------
export const SUMMARY_GROUPINGS = ["month", "product", "customer"] as const;
export const totalsSchema = z.object({ orders: z.number(), units: z.number(), revenue: z.number() });

export const salesSummaryOutputSchema = z.object({
  by: z.enum(SUMMARY_GROUPINGS),
  groups: z.array(totalsSchema.extend({ label: z.string() })),
  grandTotal: totalsSchema,
});

export type SalesSummaryOutput = z.infer<typeof salesSummaryOutputSchema>;

// ---------- create_order ----------
export const MAX_ORDER_LINES = 20;
export const MAX_QUANTITY = 1000;

export const orderLineSchema = z.object({
  productId: idSchema.describe("The product ordered: a product_id from list_products"),
  quantity: z.number().int().min(1).max(MAX_QUANTITY).describe("Units, 1 to 1000"),
});

// The order form (widgets/logic/order-form.ts) validates what it is about to send with this same
// schema. The server checks it again on every call: the widget's check is only for a clear message.
export const createOrderInputSchema = z.object({
  customerId: idSchema.describe("The customer placing the order: a customer_id from list_customers"),
  orderDate: isoDate.optional().describe("Order date, YYYY-MM-DD. Leave out for today. Must not be in the future."),
  items: z
    .array(orderLineSchema)
    .min(1)
    .max(MAX_ORDER_LINES)
    .refine((items) => new Set(items.map((i) => i.productId)).size === items.length, {
      message: "Each productId may appear only once; add the quantities together instead.",
    })
    .describe("Order lines, 1 to 20, each product once"),
});

export const createOrderOutputSchema = z.object({
  order: z.object({
    order_id: z.number(),
    order_date: z.string(),
    customer_id: z.number(),
    items: z.array(z.object({ product_id: z.number(), quantity: z.number(), unit_price: z.number() })),
    total: z.number(),
  }),
});

export type CreateOrderInput = z.infer<typeof createOrderInputSchema>;
export type CreatedOrder = z.infer<typeof createOrderOutputSchema>["order"];

// "Not in the future" for whom? Clocks run up to 14 hours ahead of UTC (UTC+14), so a user in
// Karachi (UTC+5) just after midnight is on a date that UTC has not reached yet. Allow any date that is today
// somewhere on Earth, and nothing later.
export function latestAllowedDate(): string {
  return new Date(Date.now() + 14 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// ---------- open_order_form ----------
// The form shows at most this many customers and products; the tool asks for one more to know
// whether there were more.
export const FORM_LIST_LIMIT = 50;

export const formCustomerSchema = z.object({ customer_id: z.number(), name: z.string(), city: z.string() });
export const formProductSchema = z.object({
  product_id: z.number(), name: z.string(), category: z.string(), list_price: z.number(),
});

export const openOrderFormInputSchema = z.object({
  customerSearch: nameFilter.optional()
    .describe("Part of the customer's name the user gave, so that customer is in the form even if the company has more than 50. Leave out to show all (up to 50)."),
  productSearch: nameFilter.optional()
    .describe("Part of a product's name, when the order is for one product, so it is in the form even if the company has more than 50. Leave out to show all (up to 50)."),
  customerId: idSchema.optional()
    .describe("Pre-select this customer. Only a customer_id from list_customers; an ID not in the form's list is dropped. Leave out to let the user choose."),
  items: z.array(orderLineSchema).max(MAX_ORDER_LINES).optional()
    .describe("Pre-fill these order lines. Only product IDs from list_products; an ID not in the form's list is dropped. Leave out to start empty."),
});

export const openOrderFormOutputSchema = z.object({
  customers: z.array(formCustomerSchema),
  products: z.array(formProductSchema),
  customersTruncated: z.boolean(),
  productsTruncated: z.boolean(),
  prefill: z.object({
    customerId: z.number().nullable(),
    items: z.array(z.object({ productId: z.number(), quantity: z.number() })),
  }),
});

export type FormCustomer = z.infer<typeof formCustomerSchema>;
export type FormProduct = z.infer<typeof formProductSchema>;
export type OpenOrderFormOutput = z.infer<typeof openOrderFormOutputSchema>;
