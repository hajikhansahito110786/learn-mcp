// Pure helpers shared by every widget: no React, no DOM, no network. The tests import them in the
// Workers runtime (test/widgets.spec.ts).

// The parts of an MCP tool result a widget reads. The host hands the widget the same result the
// model got, so a widget never asks the server for data on its own.
export type ToolResultLike = {
  isError?: boolean;
  content?: unknown;
  structuredContent?: unknown;
};

// The text blocks of a result joined together: what an error result says.
export function textOfResult(result: ToolResultLike): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  return blocks
    .map((b: unknown) =>
      b && typeof b === "object" && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : "",
    )
    .filter(Boolean)
    .join("\n");
}

// Amounts as the server sends them (plain numbers), shown with two decimals and thousands
// separators. The currency is the company's setting, which the widget doesn't know, so none is
// shown.
const amount = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export function formatAmount(n: number): string {
  return amount.format(n);
}
