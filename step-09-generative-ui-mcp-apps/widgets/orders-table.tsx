// OrdersTable: shows a list_orders result as a table, inside the chat.
//
// Data: the host passes in the result of the model's list_orders call (already checked as the
// signed-in user on the server). "Load more" asks the host to call list_orders again with the
// next cursor; the host makes that call over its own signed-in connection, and the server checks
// it exactly like the first one. The widget holds no token and makes no network request.
import "./shared/widget.css";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useStockroomApp } from "./shared/use-stockroom-app";
import { formatAmount } from "./logic/result";
import { appendPage, moreState, nextPageArgs, readOrdersResult, MAX_TABLE_ROWS, type OrdersView } from "./logic/orders";

function OrdersTable() {
  const { app, error, toolInput, toolResult, cancelled } = useStockroomApp("Stockroom OrdersTable");
  const [view, setView] = useState<OrdersView | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // A new result from the model replaces whatever the table showed.
  useEffect(() => {
    if (toolResult) {
      setView(readOrdersResult(toolResult));
      setLoadError(null);
    }
  }, [toolResult]);

  async function loadMore() {
    if (!app || view?.kind !== "orders" || !view.data.nextCursor) return;
    setLoading(true);
    setLoadError(null);
    try {
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: nextPageArgs(toolInput, view.data.nextCursor),
      });
      const page = readOrdersResult(result);
      if (page.kind === "error") {
        setLoadError(page.message);
      } else {
        const data = appendPage(view.data, page.data);
        setView({ kind: "orders", data });
        // Tell the model quietly what the user now sees, without adding a chat message. A host
        // that doesn't support this just refuses, and the table still works.
        app
          .updateModelContext({
            content: [{ type: "text", text: `The user loaded more orders in the orders table; it now shows ${data.orders.length} orders.` }],
          })
          .catch(() => {});
      }
    } catch {
      setLoadError("More orders could not be loaded here. Ask in the chat for the next page instead.");
    } finally {
      setLoading(false);
    }
  }

  if (error) return <p className="sr-widget sr-error">This widget could not connect to the chat: {error.message}</p>;
  if (cancelled) return <p className="sr-widget sr-muted">The request for orders was cancelled.</p>;
  if (!view) return <p className="sr-widget sr-muted">Loading orders…</p>;
  if (view.kind === "error") return <p className="sr-widget sr-error" role="alert">{view.message}</p>;

  const { orders } = view.data;
  if (orders.length === 0) return <p className="sr-widget sr-muted">No orders match these filters.</p>;
  const more = moreState(view.data);

  return (
    <div className="sr-widget">
      <h1 className="sr-title">Orders</h1>
      <div className="sr-scroll">
        <table>
          <thead>
            <tr>
              <th>Order</th>
              <th>Date</th>
              <th>Customer</th>
              <th className="num">Lines</th>
              <th className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => (
              <tr key={o.order_id}>
                <td>#{o.order_id}</td>
                <td>{o.order_date}</td>
                <td>{o.customer_name}</td>
                <td className="num">{o.items}</td>
                <td className="num">{formatAmount(o.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="sr-footer">
        <span className="sr-muted">
          {orders.length} orders, newest first.
          {more === "end" && " That's all of them."}
          {more === "cap" && ` The table stops at ${MAX_TABLE_ROWS}; ask in the chat for a narrower date range.`}
        </span>
        {more === "more" && (
          <button type="button" onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        )}
      </div>
      {loadError && <p className="sr-error" role="alert">{loadError}</p>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
