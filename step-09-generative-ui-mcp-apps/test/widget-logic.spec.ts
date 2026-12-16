// The widgets' pure logic (widgets/logic/), which decides what a widget shows and what it asks the
// host to call. No browser, no database: these are plain functions.
import { describe, expect, it } from "vitest";
import { formatAmount, textOfResult } from "../widgets/logic/result";
import { appendPage, moreState, nextPageArgs, readOrdersResult, MAX_TABLE_ROWS } from "../widgets/logic/orders";
import type { ListOrdersOutput, Order } from "../src/schemas";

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
