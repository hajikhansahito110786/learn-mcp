// SalesChart: shows a get_sales_summary result as horizontal bars, inside the chat.
//
// Data: the host passes in the result of the model's get_sales_summary call (already checked as
// the signed-in user on the server). Switching between revenue, units and orders only redraws
// the data the widget already has: no new tool call, no network request, no token.
import "./shared/widget.css";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useStockroomApp } from "./shared/use-stockroom-app";
import { METRICS, chartBars, chartTitle, formatMetric, readSummaryResult, type Metric, type SummaryView } from "./logic/chart";

function SalesChart() {
  const { error, toolInput, toolResult, cancelled } = useStockroomApp("Stockroom SalesChart");
  const [view, setView] = useState<SummaryView | null>(null);
  const [metric, setMetric] = useState<Metric>("revenue");
  const [asTable, setAsTable] = useState(false);

  useEffect(() => {
    if (toolResult) setView(readSummaryResult(toolResult));
  }, [toolResult]);

  if (error) return <p className="sr-widget sr-error">This widget could not connect to the chat: {error.message}</p>;
  if (cancelled) return <p className="sr-widget sr-muted">The request for the sales summary was cancelled.</p>;
  if (!view) return <p className="sr-widget sr-muted">Loading the sales summary…</p>;
  if (view.kind === "error") return <p className="sr-widget sr-error" role="alert">{view.message}</p>;

  const { data } = view;
  const title = chartTitle(data.by, toolInput);
  if (data.groups.length === 0) {
    return (
      <div className="sr-widget">
        <h1 className="sr-title">{title}</h1>
        <p className="sr-muted">No sales in this range.</p>
      </div>
    );
  }
  const bars = chartBars(data, metric);
  const metricLabel = METRICS.find((m) => m.id === metric)?.label ?? metric;

  return (
    <div className="sr-widget">
      <h1 className="sr-title">{title}</h1>
      <div className="sr-toolbar">
        <div className="sr-segmented" role="group" aria-label="What to chart">
          {METRICS.map((m) => (
            <button key={m.id} type="button" aria-pressed={metric === m.id} onClick={() => setMetric(m.id)}>
              {m.label}
            </button>
          ))}
        </div>
        <button type="button" aria-pressed={asTable} onClick={() => setAsTable(!asTable)}>
          {asTable ? "Show as chart" : "Show as table"}
        </button>
      </div>

      {asTable ? (
        <div className="sr-scroll">
          <table>
            <thead>
              <tr>
                <th>{data.by === "month" ? "Month" : data.by === "product" ? "Product" : "Customer"}</th>
                <th className="num">Orders</th>
                <th className="num">Units</th>
                <th className="num">Revenue</th>
              </tr>
            </thead>
            <tbody>
              {data.groups.map((g, i) => (
                <tr key={i}>
                  <td>{g.label}</td>
                  <td className="num">{formatMetric(g.orders, "orders")}</td>
                  <td className="num">{formatMetric(g.units, "units")}</td>
                  <td className="num">{formatMetric(g.revenue, "revenue")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <ul className="sr-bars" aria-label={`${metricLabel} by ${data.by}`}>
          {bars.map((b, i) => (
            <li key={i} className="sr-bar-row">
              <span className="sr-bar-label" title={b.label}>{b.label}</span>
              <svg className="sr-bar" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
                <rect x="0" y="0" width={b.percent} height="10" rx="1.5" />
              </svg>
              <span className="sr-bar-value">{b.text}</span>
            </li>
          ))}
        </ul>
      )}

      <p className="sr-footer sr-muted">
        Total for the whole range: {formatMetric(data.grandTotal.orders, "orders")} orders,{" "}
        {formatMetric(data.grandTotal.units, "units")} units, revenue {formatMetric(data.grandTotal.revenue, "revenue")}.
      </p>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
