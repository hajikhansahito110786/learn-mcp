// Output schemas shared by a tool and its widget. The server validates its structuredContent with
// them, and the widget (widgets/, bundled for the browser) parses what the host hands it with the
// very same schema, so the two can never drift apart. This file imports only zod: nothing from
// the Worker, so it is safe to bundle into a widget.
import { z } from "zod";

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
