// What the OrderForm widget does, as pure functions so the tests can check them without a browser:
// reading open_order_form's result, building create_order's arguments, reading create_order's
// result, and the texts the widget shows or sends.
//
// Security: the form only offers the customers and products open_order_form returned, but it is
// NOT the check. buildCreateOrderArgs does not look IDs up in those lists on purpose: the server
// re-checks every create_order call as the signed-in user, and the cross-tenant tests send it
// exactly what this function builds, with other companies' IDs, to prove the server refuses them.
import {
  MAX_ORDER_LINES, MAX_QUANTITY, createOrderInputSchema, createOrderOutputSchema, openOrderFormOutputSchema,
  type CreateOrderInput, type CreatedOrder, type OpenOrderFormOutput,
} from "../../src/schemas";
import { formatAmount, textOfResult, type ToolResultLike } from "./result";

export type FormView =
  | { kind: "form"; data: OpenOrderFormOutput }
  | { kind: "error"; message: string };

export function readFormResult(result: ToolResultLike): FormView {
  if (result.isError) {
    return { kind: "error", message: textOfResult(result) || "The order form could not be loaded." };
  }
  const parsed = openOrderFormOutputSchema.safeParse(result.structuredContent);
  if (!parsed.success) return { kind: "error", message: "The order form came back in an unexpected shape." };
  return { kind: "form", data: parsed.data };
}

// ---------- The form's state ----------

// quantity is the text in the box, so a half-typed value is kept as the user typed it.
export type FormLine = { key: number; productId: number | null; quantity: string };
export type FormState = { customerId: number | null; orderDate: string; lines: FormLine[] };

let nextKey = 1;
export function newLine(productId: number | null = null, quantity = "1"): FormLine {
  return { key: nextKey++, productId, quantity };
}

// The starting state, from the model's pre-fill. A pre-filled customer or product that isn't in
// the form's lists is dropped with a note (the same note for any unknown ID), and so is a product
// pre-filled twice.
export function initialState(data: OpenOrderFormOutput): { state: FormState; notes: string[] } {
  const notes: string[] = [];
  const customerIds = new Set(data.customers.map((c) => c.customer_id));
  const productIds = new Set(data.products.map((p) => p.product_id));

  let customerId: number | null = null;
  if (data.prefill.customerId !== null) {
    if (customerIds.has(data.prefill.customerId)) customerId = data.prefill.customerId;
    else notes.push(`Customer ${data.prefill.customerId} isn't in this form's list, so no customer is selected.`);
  }

  const lines: FormLine[] = [];
  const used = new Set<number>();
  for (const item of data.prefill.items) {
    if (!productIds.has(item.productId)) {
      notes.push(`Product ${item.productId} isn't in this form's list, so its line was left out.`);
    } else if (used.has(item.productId)) {
      notes.push(`Product ${item.productId} was pre-filled twice; only the first line was kept.`);
    } else if (lines.length < MAX_ORDER_LINES) {
      used.add(item.productId);
      lines.push(newLine(item.productId, String(item.quantity)));
    }
  }
  if (lines.length === 0) lines.push(newLine());
  return { state: { customerId, orderDate: "", lines }, notes };
}

// ---------- Building create_order's arguments ----------

export type BuildResult = { ok: true; args: CreateOrderInput } | { ok: false; errors: string[] };

// Checks the form and builds exactly what create_order accepts: customerId, orderDate (only if
// one was entered) and items. Nothing else is ever sent: no company, user or price. `latest` is
// the latest allowed order date (latestAllowedDate() from src/schemas.ts, the server's own rule).
export function buildCreateOrderArgs(state: FormState, latest: string): BuildResult {
  const errors: string[] = [];
  if (state.customerId === null) errors.push("Choose a customer.");
  if (state.lines.length === 0) errors.push("Add at least one line.");
  if (state.lines.length > MAX_ORDER_LINES) errors.push(`An order can have at most ${MAX_ORDER_LINES} lines.`);

  state.lines.forEach((line, i) => {
    if (line.productId === null) errors.push(`Line ${i + 1}: choose a product.`);
    const q = line.quantity.trim();
    if (!/^\d+$/.test(q) || Number(q) < 1 || Number(q) > MAX_QUANTITY) {
      errors.push(`Line ${i + 1}: the quantity must be a whole number from 1 to ${MAX_QUANTITY}.`);
    }
  });
  const chosen = state.lines.map((l) => l.productId).filter((id): id is number => id !== null);
  if (new Set(chosen).size !== chosen.length) {
    errors.push("Each product can be on only one line; add the quantities together instead.");
  }

  const date = state.orderDate.trim();
  if (date !== "") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) errors.push("Enter the order date as YYYY-MM-DD, or leave it empty for today.");
    else if (date > latest) errors.push("The order date can't be in the future.");
  }
  if (errors.length > 0) return { ok: false, errors };

  const args = {
    customerId: state.customerId,
    ...(date !== "" ? { orderDate: date } : {}),
    items: state.lines.map((l) => ({ productId: l.productId, quantity: Number(l.quantity.trim()) })),
  };
  // The tool's own input schema, so the form can't send anything the server would reject on shape.
  const parsed = createOrderInputSchema.safeParse(args);
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map((i) => i.message) };
  return { ok: true, args: parsed.data };
}

// An estimate only: the server copies each product's list price at the moment it saves.
export function estimateTotal(state: FormState, data: OpenOrderFormOutput): number {
  const price = new Map(data.products.map((p) => [p.product_id, p.list_price]));
  let total = 0;
  for (const l of state.lines) {
    const q = Number(l.quantity.trim());
    if (l.productId !== null && price.has(l.productId) && Number.isInteger(q) && q > 0) total += q * price.get(l.productId)!;
  }
  return Math.round(total * 100) / 100;
}

// ---------- Reading create_order's result ----------

export type SubmitOutcome =
  | { kind: "created"; order: CreatedOrder }
  // The server answered with an error: create_order saves all or nothing, so nothing was created.
  | { kind: "refused"; message: string }
  // A success the widget can't read: the order may exist, so treat it like a lost reply.
  | { kind: "unconfirmed" };

export function readCreateOrderResult(result: ToolResultLike): SubmitOutcome {
  if (result.isError) {
    return { kind: "refused", message: textOfResult(result) || "The order was refused. No order was created." };
  }
  const parsed = createOrderOutputSchema.safeParse(result.structuredContent);
  return parsed.success ? { kind: "created", order: parsed.data.order } : { kind: "unconfirmed" };
}

// ---------- Texts ----------

function customerLabel(data: OpenOrderFormOutput, id: number | null): string {
  const c = data.customers.find((x) => x.customer_id === id);
  return c ? `${c.name} (${c.city}), customer ${c.customer_id}` : `customer ${id}`;
}

function productName(data: OpenOrderFormOutput, id: number | null): string {
  const p = data.products.find((x) => x.product_id === id);
  return p ? `${p.name}, product ${p.product_id}` : `product ${id}`;
}

// The order as plain text: for "Ask in chat", and for the user to copy if even that is blocked.
export function orderSummaryText(state: FormState, data: OpenOrderFormOutput): string {
  const date = state.orderDate.trim() || "today";
  const lines = state.lines.map((l) => `- ${l.quantity.trim()} x ${productName(data, l.productId)}`);
  return [`Customer: ${customerLabel(data, state.customerId)}`, `Order date: ${date}`, "Lines:", ...lines].join("\n");
}

// The chat message sent when the widget couldn't confirm the order. create_order is not
// idempotent and the first call may have gone through, so the model must look before it orders.
export function askInChatMessage(summary: string): string {
  return (
    "I tried to place this order from the order form, but the form couldn't confirm whether it went through:\n" +
    `${summary}\n` +
    "First check my latest orders with list_orders (for this customer, newest first). " +
    "Only if this order is not already there, confirm it with me and place it with create_order. " +
    "If it is already there, don't place it again; just tell me its order number."
  );
}

// What the confirmation shows: "Order #123 for Acme (Lahore), 2026-12-15: 5 x Widget at 10.00. Total 50.00."
export function confirmationText(order: CreatedOrder, data: OpenOrderFormOutput): string {
  const c = data.customers.find((x) => x.customer_id === order.customer_id);
  const who = c ? `${c.name} (${c.city})` : `customer ${order.customer_id}`;
  const lines = order.items
    .map((i) => {
      const p = data.products.find((x) => x.product_id === i.product_id);
      return `${i.quantity} x ${p ? p.name : `product ${i.product_id}`} at ${formatAmount(i.unit_price)}`;
    })
    .join("; ");
  return `Order #${order.order_id} for ${who}, ${order.order_date}: ${lines}. Total ${formatAmount(order.total)}.`;
}

// Told to the model quietly (updateModelContext) after a successful order, so it doesn't place
// the same order again.
export function placedContextText(order: CreatedOrder, data: OpenOrderFormOutput): string {
  return `The user placed this order themselves in the order form, and it is saved: ${confirmationText(order, data)} ` +
    "Don't call create_order for it again.";
}
