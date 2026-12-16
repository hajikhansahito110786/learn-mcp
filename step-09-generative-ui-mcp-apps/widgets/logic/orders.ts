// What the OrdersTable widget does with list_orders results, as pure functions so the tests can
// check them without a browser.
import { listOrdersOutputSchema, type ListOrdersOutput } from "../../src/schemas";
import { textOfResult, type ToolResultLike } from "./result";

// The table never grows past this many rows, however often the user clicks "Load more": a widget
// has to stay small, and a long list is better narrowed with a date range in chat.
export const MAX_TABLE_ROWS = 200;

export type OrdersView =
  | { kind: "orders"; data: ListOrdersOutput }
  | { kind: "error"; message: string };

// Reads a list_orders result with the tool's own output schema (src/schemas.ts). Anything else
// (an error result, a different shape) becomes an error view with a message to show, never a crash.
export function readOrdersResult(result: ToolResultLike): OrdersView {
  if (result.isError) {
    return { kind: "error", message: textOfResult(result) || "The orders could not be loaded." };
  }
  const parsed = listOrdersOutputSchema.safeParse(result.structuredContent);
  if (!parsed.success) return { kind: "error", message: "The orders came back in an unexpected shape." };
  return { kind: "orders", data: parsed.data };
}

// The filters list_orders accepts besides cursor. Only these are copied from the model's call
// into a "Load more" call, so the next page uses the same filters and nothing else.
const FILTER_KEYS = ["from", "to", "customerId", "productId", "limit"] as const;

// The arguments for the next page: the original filters plus the cursor. Never a company or user
// ID: the server takes those from the signed-in user's token, not from arguments.
export function nextPageArgs(input: Record<string, unknown> | undefined, cursor: string): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const key of FILTER_KEYS) if (input && input[key] !== undefined) args[key] = input[key];
  args.cursor = cursor;
  return args;
}

// Adds a new page under the rows already shown. An order already in the table is not repeated
// (a new order between two pages can shift them), and the table stops at MAX_TABLE_ROWS.
export function appendPage(shown: ListOrdersOutput, page: ListOrdersOutput): ListOrdersOutput {
  const seen = new Set(shown.orders.map((o) => o.order_id));
  const orders = [...shown.orders, ...page.orders.filter((o) => !seen.has(o.order_id))].slice(0, MAX_TABLE_ROWS);
  return { orders, nextCursor: orders.length >= MAX_TABLE_ROWS ? null : page.nextCursor };
}

// Whether to offer "Load more", and if not, why.
export function moreState(data: ListOrdersOutput): "more" | "end" | "cap" {
  if (data.orders.length >= MAX_TABLE_ROWS) return "cap";
  return data.nextCursor ? "more" : "end";
}
