// OrderForm: the user picks a customer, products and quantities, and places the order inside the
// chat.
//
// Data: the host passes in the result of the model's open_order_form call (this company's
// customers and products, read on the server as the signed-in user). "Place order" asks the host
// to call create_order (app.callServerTool). The host makes that call over its own signed-in
// connection, and the server checks it as the user, exactly like a create_order from the model:
// the widget holds no token and makes no network request.
//
// create_order is not idempotent, so if the widget can't tell whether the call went through (the
// host blocked it, or the reply was lost), it never retries on its own: it warns the user and
// offers to ask in the chat, where the model checks list_orders first.
import "./shared/widget.css";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useStockroomApp } from "./shared/use-stockroom-app";
import { formatAmount } from "./logic/result";
import { latestAllowedDate, MAX_ORDER_LINES, type CreatedOrder, type OpenOrderFormOutput } from "../src/schemas";
import {
  askInChatMessage, buildCreateOrderArgs, confirmationText, estimateTotal, initialState, newLine, orderSummaryText,
  placedContextText, readCreateOrderResult, readFormResult, type FormState, type FormView,
} from "./logic/order-form";

type Submit =
  | { kind: "editing" }
  | { kind: "submitting" }
  | { kind: "created"; order: CreatedOrder }
  | { kind: "unconfirmed"; summary: string; ask: "idle" | "sending" | "sent" | "failed" };

function OrderForm() {
  const { app, error, toolResult, cancelled } = useStockroomApp("Stockroom OrderForm");
  const [view, setView] = useState<FormView | null>(null);
  const [state, setState] = useState<FormState | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [problems, setProblems] = useState<string[]>([]);
  const [submit, setSubmit] = useState<Submit>({ kind: "editing" });

  function start(data: OpenOrderFormOutput) {
    const init = initialState(data);
    setState(init.state);
    setNotes(init.notes);
    setProblems([]);
    setSubmit({ kind: "editing" });
  }

  useEffect(() => {
    if (!toolResult) return;
    const v = readFormResult(toolResult);
    setView(v);
    if (v.kind === "form") start(v.data);
  }, [toolResult]);

  if (error) return <p className="sr-widget sr-error">This widget could not connect to the chat: {error.message}</p>;
  if (cancelled) return <p className="sr-widget sr-muted">Opening the order form was cancelled. Nothing was ordered.</p>;
  if (!view) return <p className="sr-widget sr-muted">Loading the order form…</p>;
  if (view.kind === "error") return <p className="sr-widget sr-error" role="alert">{view.message}</p>;
  if (!state) return null;
  const data = view.data;

  if (submit.kind === "created") {
    return (
      <div className="sr-widget">
        <h1 className="sr-title">Order placed</h1>
        <p role="status">{confirmationText(submit.order, data)}</p>
        <div className="sr-footer">
          <span className="sr-muted">Saved at the current list prices.</span>
          <button type="button" onClick={() => start({ ...data, prefill: { customerId: null, items: [] } })}>
            New order
          </button>
        </div>
      </div>
    );
  }

  const update = (change: Partial<FormState>) => setState({ ...state, ...change });
  const setLine = (key: number, change: Partial<FormState["lines"][number]>) =>
    update({ lines: state.lines.map((l) => (l.key === key ? { ...l, ...change } : l)) });
  const latest = latestAllowedDate();
  const busy = submit.kind === "submitting";
  const locked = busy || submit.kind === "unconfirmed";

  async function placeOrder() {
    if (!app || !state) return;
    const built = buildCreateOrderArgs(state, latestAllowedDate());
    if (!built.ok) {
      setProblems(built.errors);
      return;
    }
    setProblems([]);
    setSubmit({ kind: "submitting" });
    try {
      const outcome = readCreateOrderResult(await app.callServerTool({ name: "create_order", arguments: built.args }));
      if (outcome.kind === "created") {
        setSubmit({ kind: "created", order: outcome.order });
        // So the model knows the order exists and doesn't place it again. Optional for a host.
        app.updateModelContext({ content: [{ type: "text", text: placedContextText(outcome.order, data) }] }).catch(() => {});
      } else if (outcome.kind === "refused") {
        // The server answered: nothing was created. The form stays filled so the user can fix it.
        setProblems([outcome.message]);
        setSubmit({ kind: "editing" });
      } else {
        setSubmit({ kind: "unconfirmed", summary: orderSummaryText(state, data), ask: "idle" });
      }
    } catch {
      // Blocked by the host, declined, timed out or lost: the order may or may not exist.
      setSubmit({ kind: "unconfirmed", summary: orderSummaryText(state, data), ask: "idle" });
    }
  }

  async function askInChat(summary: string) {
    if (!app) return;
    setSubmit({ kind: "unconfirmed", summary, ask: "sending" });
    try {
      const r = await app.sendMessage({ role: "user", content: [{ type: "text", text: askInChatMessage(summary) }] });
      setSubmit({ kind: "unconfirmed", summary, ask: r.isError ? "failed" : "sent" });
    } catch {
      setSubmit({ kind: "unconfirmed", summary, ask: "failed" });
    }
  }

  const usedElsewhere = (key: number) =>
    new Set(state.lines.filter((l) => l.key !== key && l.productId !== null).map((l) => l.productId));

  return (
    <div className="sr-widget">
      <h1 className="sr-title">New order</h1>
      {notes.map((n) => <p key={n} className="sr-muted sr-note">{n}</p>)}

      <fieldset className="sr-form" disabled={locked}>
        <label className="sr-field">
          <span>Customer</span>
          <select
            value={state.customerId ?? ""}
            onChange={(e) => update({ customerId: e.target.value === "" ? null : Number(e.target.value) })}
          >
            <option value="">Choose a customer…</option>
            {data.customers.map((c) => (
              <option key={c.customer_id} value={c.customer_id}>{c.name}, {c.city}</option>
            ))}
          </select>
        </label>
        {data.customersTruncated && (
          <p className="sr-muted sr-note">Showing the first {data.customers.length} customers. Ask in the chat to search by name.</p>
        )}

        <div className="sr-lines">
          {state.lines.map((line, i) => (
            <div key={line.key} className="sr-line">
              <label className="sr-field sr-grow">
                <span>Product {i + 1}</span>
                <select
                  value={line.productId ?? ""}
                  onChange={(e) => setLine(line.key, { productId: e.target.value === "" ? null : Number(e.target.value) })}
                >
                  <option value="">Choose a product…</option>
                  {data.products.map((p) => (
                    <option key={p.product_id} value={p.product_id} disabled={usedElsewhere(line.key).has(p.product_id)}>
                      {p.name} ({formatAmount(p.list_price)})
                    </option>
                  ))}
                </select>
              </label>
              <label className="sr-field sr-qty">
                <span>Quantity</span>
                <input
                  type="number" min={1} max={1000} step={1} inputMode="numeric"
                  value={line.quantity}
                  onChange={(e) => setLine(line.key, { quantity: e.target.value })}
                />
              </label>
              <button
                type="button" className="sr-remove" aria-label={`Remove line ${i + 1}`}
                disabled={state.lines.length === 1}
                onClick={() => update({ lines: state.lines.filter((l) => l.key !== line.key) })}
              >
                ×
              </button>
            </div>
          ))}
        </div>
        {data.productsTruncated && (
          <p className="sr-muted sr-note">Showing the first {data.products.length} products. Ask in the chat to search by name.</p>
        )}
        <button
          type="button" disabled={state.lines.length >= MAX_ORDER_LINES}
          onClick={() => update({ lines: [...state.lines, newLine()] })}
        >
          Add line
        </button>

        <label className="sr-field sr-date">
          <span>Order date (empty means today)</span>
          <input type="date" max={latest} value={state.orderDate} onChange={(e) => update({ orderDate: e.target.value })} />
        </label>
      </fieldset>

      {problems.length > 0 && (
        <div className="sr-error" role="alert">
          {problems.map((p) => <p key={p}>{p}</p>)}
        </div>
      )}

      {submit.kind === "unconfirmed" ? (
        <div className="sr-warning" role="alert">
          <p><strong>We couldn't confirm the order.</strong> Check your latest orders before trying again.</p>
          {submit.ask === "sent" ? (
            <p>Sent to the chat. The assistant will check your latest orders before placing it.</p>
          ) : submit.ask === "failed" ? (
            <>
              <p>The chat couldn't be reached from here either. Copy this into the chat yourself:</p>
              <pre className="sr-copy">{askInChatMessage(submit.summary)}</pre>
            </>
          ) : null}
          <div className="sr-footer">
            <button type="button" onClick={() => askInChat(submit.summary)} disabled={submit.ask === "sending" || submit.ask === "sent"}>
              {submit.ask === "sending" ? "Sending…" : "Ask in chat"}
            </button>
            <button type="button" onClick={() => setSubmit({ kind: "editing" })}>I've checked: back to the form</button>
          </div>
        </div>
      ) : (
        <div className="sr-footer">
          <span className="sr-muted">Estimated total {formatAmount(estimateTotal(state, data))} (the server uses current list prices)</span>
          <button type="button" className="sr-primary" onClick={placeOrder} disabled={busy}>
            {busy ? "Placing order…" : "Place order"}
          </button>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
