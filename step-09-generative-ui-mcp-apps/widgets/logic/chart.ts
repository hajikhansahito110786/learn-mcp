// What the SalesChart widget does with get_sales_summary results, as pure functions so the tests
// can check them without a browser.
import { salesSummaryOutputSchema, type SalesSummaryOutput } from "../../src/schemas";
import { formatAmount, textOfResult, type ToolResultLike } from "./result";

export type Metric = "revenue" | "units" | "orders";
export const METRICS: { id: Metric; label: string }[] = [
  { id: "revenue", label: "Revenue" },
  { id: "units", label: "Units" },
  { id: "orders", label: "Orders" },
];

export type SummaryView =
  | { kind: "summary"; data: SalesSummaryOutput }
  | { kind: "error"; message: string };

// Reads a get_sales_summary result with the tool's own output schema (src/schemas.ts). An error
// result or a different shape becomes a message to show, never a crash.
export function readSummaryResult(result: ToolResultLike): SummaryView {
  if (result.isError) {
    return { kind: "error", message: textOfResult(result) || "The sales summary could not be loaded." };
  }
  const parsed = salesSummaryOutputSchema.safeParse(result.structuredContent);
  if (!parsed.success) return { kind: "error", message: "The sales summary came back in an unexpected shape." };
  return { kind: "summary", data: parsed.data };
}

export type Bar = { label: string; value: number; percent: number; text: string };

const whole = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

export function formatMetric(value: number, metric: Metric): string {
  return metric === "revenue" ? formatAmount(value) : whole.format(value);
}

// One bar per group. Months read oldest to newest, top to bottom (the server sends them newest
// first, so a limit keeps the latest ones). Products and customers are ranked by the chosen
// metric, highest first. The longest bar is 100%; when every value is 0, every bar is 0%.
export function chartBars(data: SalesSummaryOutput, metric: Metric): Bar[] {
  const groups = [...data.groups];
  if (data.by === "month") groups.sort((a, b) => a.label.localeCompare(b.label));
  else groups.sort((a, b) => b[metric] - a[metric]); // stable: ties keep the server's order
  const max = Math.max(0, ...groups.map((g) => g[metric]));
  return groups.map((g) => {
    const value = g[metric];
    return {
      label: g.label,
      value,
      percent: max > 0 ? (Math.max(0, value) / max) * 100 : 0,
      text: formatMetric(value, metric),
    };
  });
}

// "Sales by month, 2026-01-01 to 2026-06-30", from the grouping and the dates the model asked for.
export function chartTitle(by: SalesSummaryOutput["by"], input: Record<string, unknown> | undefined): string {
  const date = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const from = date(input?.from);
  const to = date(input?.to);
  const range = from && to ? `, ${from} to ${to}` : from ? `, from ${from}` : to ? `, up to ${to}` : "";
  return `Sales by ${by}${range}`;
}
