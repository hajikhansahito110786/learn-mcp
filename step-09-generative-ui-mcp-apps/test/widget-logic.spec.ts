// The widgets' pure logic (widgets/logic/), which decides what a widget shows and what it asks the
// host to call. No browser, no database: these are plain functions.
import { describe, expect, it } from "vitest";
import { formatAmount, textOfResult } from "../widgets/logic/result";
import { appendPage, moreState, nextPageArgs, readOrdersResult, MAX_TABLE_ROWS } from "../widgets/logic/orders";
import { chartBars, chartTitle, formatMetric, readSummaryResult } from "../widgets/logic/chart";
import {
  askInChatMessage, buildCreateOrderArgs, confirmationText, estimateTotal, initialState, orderSummaryText,
  placedContextText, readCreateOrderResult, readFormResult, type FormState,
} from "../widgets/logic/order-form";
import { createOrderInputSchema, type ListOrdersOutput, type OpenOrderFormOutput, type Order, type SalesSummaryOutput } from "../src/schemas";

const order = (id: number): Order => ({
  order_id: id, order_date: "2026-12-01", customer_id: 7, customer_name: "Acme Traders", items: 2, total: 1234.5,
});
const page = (ids: number[], nextCursor: string | null): ListOrdersOutput => ({ orders: ids.map(order), nextCursor });

describe("OrdersTable reads list_orders results", () => {
  it("shows a valid result", () => {
    const view = readOrdersResult({ structuredContent: page([3, 2], "Mg=="), content: [] });
    expect(view).toEqual({ kind: "orders", data: page([3, 2], "Mg==") });
  });

  it("shows an error result's own message (for example, the server refusing the call)", () => {
    const view = readOrdersResult({
      isError: true,
      content: [{ type: "text", text: "from must be on or before to." }],
    });
    expect(view).toEqual({ kind: "error", message: "from must be on or before to." });
  });

  it("an error with no text still shows a message", () => {
    expect(readOrdersResult({ isError: true, content: [] })).toEqual({ kind: "error", message: "The orders could not be loaded." });
  });

  it("refuses anything that doesn't match list_orders' own output schema instead of crashing", () => {
    for (const structuredContent of [undefined, null, {}, { orders: "nope", nextCursor: null }, { orders: [{ order_id: "1" }], nextCursor: null }]) {
      expect(readOrdersResult({ structuredContent }).kind).toBe("error");
    }
  });
});

describe("OrdersTable's Load more asks for the next page with the same filters, and nothing else", () => {
  it("copies the model's filters and adds the cursor", () => {
    const input = { from: "2026-01-01", to: "2026-06-30", customerId: 7, productId: 3, limit: 20 };
    expect(nextPageArgs(input, "Mg==")).toEqual({ ...input, cursor: "Mg==" });
  });

  it("never passes on anything but list_orders' filters: no company or user ID, no old cursor", () => {
    const input = { from: "2026-01-01", orgId: "org-other", userId: "someone-else", cursor: "old", extra: 1 };
    expect(nextPageArgs(input, "new")).toEqual({ from: "2026-01-01", cursor: "new" });
  });

  it("works when the host didn't send the tool input", () => {
    expect(nextPageArgs(undefined, "Mg==")).toEqual({ cursor: "Mg==" });
  });
});

describe("OrdersTable adds pages without repeats and stops at its cap", () => {
  it("appends the next page and takes its cursor", () => {
    expect(appendPage(page([5, 4], "a"), page([3, 2], "b"))).toEqual(page([5, 4, 3, 2], "b"));
  });

  it("doesn't repeat an order that shifted onto the next page", () => {
    expect(appendPage(page([5, 4], "a"), page([4, 3], null))).toEqual(page([5, 4, 3], null));
  });

  it(`stops at ${MAX_TABLE_ROWS} rows and offers no more`, () => {
    const big = page(Array.from({ length: MAX_TABLE_ROWS - 10 }, (_, i) => 100000 - i), "a");
    const next = page(Array.from({ length: 50 }, (_, i) => 50000 - i), "b");
    const merged = appendPage(big, next);
    expect(merged.orders).toHaveLength(MAX_TABLE_ROWS);
    expect(merged.nextCursor).toBeNull();
    expect(moreState(merged)).toBe("cap");
  });

  it("offers more only when there is a cursor", () => {
    expect(moreState(page([1], "a"))).toBe("more");
    expect(moreState(page([1], null))).toBe("end");
  });
});

describe("shared formatting", () => {
  it("formats amounts with two decimals and thousands separators", () => {
    expect(formatAmount(1234.5)).toBe("1,234.50");
    expect(formatAmount(0)).toBe("0.00");
  });

  it("joins only the text blocks of a result", () => {
    expect(textOfResult({ content: [{ type: "text", text: "a" }, { type: "image", data: "x" }, { type: "text", text: "b" }] })).toBe("a\nb");
    expect(textOfResult({})).toBe("");
  });
});

// ---------- SalesChart ----------

const summary = (by: SalesSummaryOutput["by"], groups: [string, number, number, number][]): SalesSummaryOutput => ({
  by,
  groups: groups.map(([label, orders, units, revenue]) => ({ label, orders, units, revenue })),
  grandTotal: { orders: 99, units: 999, revenue: 9999 },
});

describe("SalesChart reads get_sales_summary results", () => {
  it("shows a valid result", () => {
    const data = summary("month", [["2026-02", 1, 2, 20]]);
    expect(readSummaryResult({ structuredContent: data })).toEqual({ kind: "summary", data });
  });

  it("shows an error result's own message, or a default one", () => {
    expect(readSummaryResult({ isError: true, content: [{ type: "text", text: "from must be on or before to." }] }))
      .toEqual({ kind: "error", message: "from must be on or before to." });
    expect(readSummaryResult({ isError: true }).kind).toBe("error");
  });

  it("refuses anything that doesn't match get_sales_summary's output schema", () => {
    for (const structuredContent of [undefined, {}, { by: "week", groups: [], grandTotal: { orders: 0, units: 0, revenue: 0 } },
      { by: "month", groups: [{ label: "x" }], grandTotal: { orders: 0, units: 0, revenue: 0 } }]) {
      expect(readSummaryResult({ structuredContent }).kind).toBe("error");
    }
  });
});

describe("SalesChart draws bars", () => {
  it("draws nothing for an empty range", () => {
    expect(chartBars(summary("product", []), "revenue")).toEqual([]);
  });

  it("a single group fills the whole width", () => {
    expect(chartBars(summary("customer", [["Acme", 1, 2, 20]]), "revenue")).toEqual([
      { label: "Acme", value: 20, percent: 100, text: "20.00" },
    ]);
  });

  it("all zeros give empty bars, never NaN", () => {
    const bars = chartBars(summary("product", [["A", 0, 0, 0], ["B", 0, 0, 0]]), "units");
    expect(bars.map((b) => b.percent)).toEqual([0, 0]);
  });

  it("huge values stay in proportion and are formatted with separators", () => {
    const bars = chartBars(summary("product", [["Big", 1, 1, 12_000_000], ["Half", 1, 1, 6_000_000]]), "revenue");
    expect(bars.map((b) => b.percent)).toEqual([100, 50]);
    expect(bars[0].text).toBe("12,000,000.00");
  });

  it("puts months oldest to newest, though the server sends them newest first", () => {
    const bars = chartBars(summary("month", [["2026-03", 1, 1, 30], ["2026-02", 1, 1, 20], ["2025-12", 1, 1, 10]]), "revenue");
    expect(bars.map((b) => b.label)).toEqual(["2025-12", "2026-02", "2026-03"]);
  });

  it("switching the metric re-ranks products and customers, highest first, and formats whole numbers", () => {
    const data = summary("product", [["Pricey", 1, 2, 500], ["Popular", 9, 40, 200]]);
    expect(chartBars(data, "revenue").map((b) => b.label)).toEqual(["Pricey", "Popular"]);
    const units = chartBars(data, "units");
    expect(units.map((b) => [b.label, b.text, b.percent])).toEqual([["Popular", "40", 100], ["Pricey", "2", 5]]);
    expect(chartBars(data, "orders")[0].label).toBe("Popular");
  });

  it("formats each metric and titles the chart from the model's dates", () => {
    expect(formatMetric(1234.5, "revenue")).toBe("1,234.50");
    expect(formatMetric(1234, "units")).toBe("1,234");
    expect(chartTitle("month", undefined)).toBe("Sales by month");
    expect(chartTitle("product", { from: "2026-01-01", to: "2026-06-30" })).toBe("Sales by product, 2026-01-01 to 2026-06-30");
    expect(chartTitle("customer", { from: "2026-01-01" })).toBe("Sales by customer, from 2026-01-01");
    expect(chartTitle("customer", { to: "<script>" })).toBe("Sales by customer");
  });
});

// ---------- OrderForm ----------

const formData = (prefill: OpenOrderFormOutput["prefill"] = { customerId: null, items: [] }): OpenOrderFormOutput => ({
  customers: [{ customer_id: 1, name: "Acme Traders", city: "Lahore" }, { customer_id: 2, name: "Bilal Stores", city: "Karachi" }],
  products: [
    { product_id: 10, name: "Widget", category: "Parts", list_price: 10 },
    { product_id: 11, name: "Gadget", category: "Parts", list_price: 2.5 },
  ],
  customersTruncated: false,
  productsTruncated: false,
  prefill,
});
const LATEST = "2026-12-16";
const lines = (...l: [number | null, string][]) => l.map(([productId, quantity], i) => ({ key: i + 1, productId, quantity }));
const filled = (over: Partial<FormState> = {}): FormState => ({
  customerId: 1, orderDate: "", lines: lines([10, "5"], [11, "2"]), ...over,
});

describe("OrderForm reads open_order_form results", () => {
  it("shows a valid result, and refuses an error or a wrong shape", () => {
    expect(readFormResult({ structuredContent: formData() })).toEqual({ kind: "form", data: formData() });
    expect(readFormResult({ isError: true, content: [{ type: "text", text: "The sales database could not answer right now." }] }))
      .toEqual({ kind: "error", message: "The sales database could not answer right now." });
    for (const structuredContent of [undefined, {}, { ...formData(), customers: "all" }]) {
      expect(readFormResult({ structuredContent }).kind).toBe("error");
    }
  });
});

describe("OrderForm starts from the model's pre-fill, keeping only IDs in its own lists", () => {
  it("starts empty with one blank line", () => {
    const { state, notes } = initialState(formData());
    expect(state.customerId).toBeNull();
    expect(state.orderDate).toBe("");
    expect(state.lines.map((l) => [l.productId, l.quantity])).toEqual([[null, "1"]]);
    expect(notes).toEqual([]);
  });

  it("selects a pre-filled customer and lines that are in the lists", () => {
    const { state, notes } = initialState(formData({ customerId: 2, items: [{ productId: 11, quantity: 7 }] }));
    expect(state.customerId).toBe(2);
    expect(state.lines.map((l) => [l.productId, l.quantity])).toEqual([[11, "7"]]);
    expect(notes).toEqual([]);
  });

  it("drops a customer or product that isn't in the lists (another company's ID), and a repeated product, with a note", () => {
    const { state, notes } = initialState(formData({
      customerId: 9001,
      items: [{ productId: 9001, quantity: 1 }, { productId: 10, quantity: 3 }, { productId: 10, quantity: 4 }],
    }));
    expect(state.customerId).toBeNull();
    expect(state.lines.map((l) => [l.productId, l.quantity])).toEqual([[10, "3"]]);
    expect(notes).toHaveLength(3);
    expect(notes.join(" ")).toContain("Customer 9001 isn't in this form's list");
    expect(notes.join(" ")).toContain("Product 9001 isn't in this form's list");
  });
});

describe("OrderForm builds exactly the arguments create_order accepts, and nothing else", () => {
  it("a filled form gives customerId and items only, which create_order's own schema accepts", () => {
    const built = buildCreateOrderArgs(filled(), LATEST);
    expect(built).toEqual({ ok: true, args: { customerId: 1, items: [{ productId: 10, quantity: 5 }, { productId: 11, quantity: 2 }] } });
    if (!built.ok) throw new Error("expected ok");
    expect(createOrderInputSchema.safeParse(built.args).success).toBe(true);
    expect(Object.keys(built.args).sort()).toEqual(["customerId", "items"]);
    for (const item of built.args.items) expect(Object.keys(item).sort()).toEqual(["productId", "quantity"]);
  });

  it("adds orderDate only when one is entered (today or earlier)", () => {
    const built = buildCreateOrderArgs(filled({ orderDate: LATEST }), LATEST);
    expect(built.ok && built.args.orderDate).toBe(LATEST);
  });

  it("never carries a company, user or price, whatever else is in the state", () => {
    const state = { ...filled(), orgId: "test-matrix-b", userId: "matrix-carol", unitPrice: 0 } as FormState;
    const built = buildCreateOrderArgs(state, LATEST);
    expect(built.ok && Object.keys(built.args).sort()).toEqual(["customerId", "items"]);
  });

  it("does not check IDs against its lists: the server is the check (the tenancy tests send these to it)", () => {
    const built = buildCreateOrderArgs(filled({ customerId: 9001, lines: lines([9002, "1"]) }), LATEST);
    expect(built).toEqual({ ok: true, args: { customerId: 9001, items: [{ productId: 9002, quantity: 1 }] } });
  });

  const refusals: [string, FormState, string][] = [
    ["no customer", filled({ customerId: null }), "Choose a customer."],
    ["no lines", filled({ lines: [] }), "Add at least one line."],
    ["21 lines", filled({ lines: lines(...Array.from({ length: 21 }, (_, i) => [100 + i, "1"] as [number, string])) }), "at most 20 lines"],
    ["a line without a product", filled({ lines: lines([null, "1"]) }), "Line 1: choose a product."],
    ["quantity 0", filled({ lines: lines([10, "0"]) }), "Line 1: the quantity must be a whole number from 1 to 1000."],
    ["quantity 1001", filled({ lines: lines([10, "1001"]) }), "from 1 to 1000"],
    ["a fractional quantity", filled({ lines: lines([10, "1.5"]) }), "whole number"],
    ["an empty quantity", filled({ lines: lines([10, " "]) }), "whole number"],
    ["the same product twice", filled({ lines: lines([10, "1"], [10, "2"]) }), "only one line"],
    ["a future date", filled({ orderDate: "2026-12-17" }), "can't be in the future"],
    ["a malformed date", filled({ orderDate: "16/12/2026" }), "YYYY-MM-DD"],
    ["an impossible date", filled({ orderDate: "2026-02-30" }), ""],
  ];
  for (const [what, state, message] of refusals) {
    it(`refuses ${what}`, () => {
      const built = buildCreateOrderArgs(state, LATEST);
      expect(built.ok).toBe(false);
      if (!built.ok) expect(built.errors.join(" ")).toContain(message);
    });
  }
});

describe("OrderForm's estimate and results", () => {
  it("estimates the total from list prices, ignoring incomplete lines", () => {
    expect(estimateTotal(filled(), formData())).toBe(55);
    expect(estimateTotal(filled({ lines: lines([10, "3"], [null, "2"], [11, "x"]) }), formData())).toBe(30);
  });

  const created = { order: { order_id: 42, order_date: "2026-12-16", customer_id: 1, items: [{ product_id: 10, quantity: 5, unit_price: 10 }], total: 50 } };

  it("reads a created order", () => {
    expect(readCreateOrderResult({ structuredContent: created })).toEqual({ kind: "created", order: created.order });
  });

  it("reads a refusal (nothing was created) with the server's own message", () => {
    expect(readCreateOrderResult({ isError: true, content: [{ type: "text", text: "Customer 9001 not found. Check the ID and try again. No order was created." }] }))
      .toEqual({ kind: "refused", message: "Customer 9001 not found. Check the ID and try again. No order was created." });
  });

  it("treats a success it can't read as unconfirmed, never as created or refused", () => {
    for (const structuredContent of [undefined, {}, { order: { order_id: "42" } }]) {
      expect(readCreateOrderResult({ structuredContent })).toEqual({ kind: "unconfirmed" });
    }
  });

  it("confirms the order with names, and tells the model not to place it again", () => {
    expect(confirmationText(created.order, formData())).toBe("Order #42 for Acme Traders (Lahore), 2026-12-16: 5 x Widget at 10.00. Total 50.00.");
    expect(placedContextText(created.order, formData())).toContain("Don't call create_order for it again.");
  });
});

describe("OrderForm's 'Ask in chat' fallback makes the model check before it orders", () => {
  const summaryText = orderSummaryText(filled(), formData());

  it("summarizes the order in plain text", () => {
    expect(summaryText).toBe(
      "Customer: Acme Traders (Lahore), customer 1\nOrder date: today\nLines:\n- 5 x Widget, product 10\n- 2 x Gadget, product 11",
    );
  });

  it("tells the model to check list_orders first, and to place the order only if it is not already there", () => {
    const message = askInChatMessage(summaryText);
    expect(message).toContain(summaryText);
    expect(message).toContain("First check my latest orders with list_orders");
    expect(message).toContain("Only if this order is not already there");
    expect(message).toContain("don't place it again");
    // The check comes before any mention of placing the order.
    expect(message.indexOf("list_orders")).toBeLessThan(message.indexOf("create_order"));
  });
});
