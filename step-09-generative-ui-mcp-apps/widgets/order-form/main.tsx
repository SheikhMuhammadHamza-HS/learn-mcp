import { useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import type { App } from "@modelcontextprotocol/ext-apps";
import { useWidget } from "@shared/connect";
import { errorText } from "@shared/results";
import "@shared/styles.css";
import "./order-form.css";
import { parseCreatedOrder, parseFormOptions, today, type CreatedOrder, type FormOptions } from "./options";

// The same limits as create_order's inputSchema, so the form never offers
// something the server will refuse.
const MAX_LINES = 50;
const MAX_QUANTITY = 1000;

interface Line {
  key: number;
  productId: number | "";
  quantity: number;
}

type Submit =
  | { kind: "idle" }
  | { kind: "submitting" }
  | { kind: "done"; order: CreatedOrder }
  | { kind: "error"; message: string };

function OrderForm() {
  const [options, setOptions] = useState<FormOptions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [customerId, setCustomerId] = useState<number | "">("");
  const [orderDate, setOrderDate] = useState(today());
  const [lines, setLines] = useState<Line[]>([{ key: 0, productId: "", quantity: 1 }]);
  const [submit, setSubmit] = useState<Submit>({ kind: "idle" });
  const nextKey = useRef(1);
  const appRef = useRef<App | null>(null);

  const { isConnected, error } = useWidget("OrderForm", (app) => {
    appRef.current = app;
    app.addEventListener("toolresult", (result) => {
      if (result.isError) return setLoadError(errorText(result, "The order form could not be loaded."));
      const parsed = parseFormOptions(result.structuredContent);
      if (!parsed) return setLoadError("The customers and products arrived in a shape this form cannot read.");
      setOptions(parsed);
      setLoadError(null);
    });
  });

  // The button is locked while the order is being created and stays locked
  // after it succeeds, so one click can never make two orders. Only an error
  // unlocks it, because then nothing was written and a retry is safe.
  const locked = submit.kind === "submitting" || submit.kind === "done";
  const validLines = lines.filter((line) => line.productId !== "" && line.quantity >= 1 && line.quantity <= MAX_QUANTITY);
  const canSubmit = !locked && customerId !== "" && validLines.length === lines.length && lines.length > 0;

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const app = appRef.current;
    if (!app || !canSubmit) return;
    setSubmit({ kind: "submitting" });
    try {
      // Calling create_order back through the host. The iframe cannot reach
      // the server itself; the host sends the call to /mcp with the user's
      // own token, and the server checks the company and every id again.
      const result = await app.callServerTool({
        name: "create_order",
        arguments: {
          customerId,
          orderDate,
          items: lines.map((line) => ({ productId: line.productId, quantity: line.quantity })),
        },
      });
      const order = result.isError ? undefined : parseCreatedOrder(result.structuredContent);
      if (!order) {
        setSubmit({ kind: "error", message: result.isError ? errorText(result, "The order was not created.") : "The order's result could not be read." });
        return;
      }
      setSubmit({ kind: "done", order });
      // Tells the model what happened without posting a chat message, so a
      // follow-up question ("what was that total?") has the answer. A host
      // that does not support this simply refuses; the order is made anyway.
      app
        .updateModelContext({
          content: [{ type: "text", text: `The user created order #${order.orderId} (${order.orderDate}) in the order form: ${order.itemCount} item(s), total ${order.total}.` }],
        })
        .catch(() => undefined);
    } catch (cause) {
      setSubmit({ kind: "error", message: cause instanceof Error ? cause.message : "The order was not created." });
    }
  }

  function updateLine(key: number, change: Partial<Line>) {
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...change } : line)));
  }

  if (error) return <p className="error" role="alert">Could not connect to the chat: {error.message}</p>;
  if (loadError) return <p className="error" role="alert">{loadError}</p>;
  if (!isConnected || !options) return <p className="muted">Loading the order form…</p>;
  if (options.customers.length === 0 || options.products.length === 0) {
    return <p className="muted">Your company needs at least one customer and one product before an order can be made.</p>;
  }

  return (
    <form onSubmit={onSubmit} aria-label="New order">
      <fieldset disabled={locked}>
        <label>
          Customer
          <select value={customerId} onChange={(e) => setCustomerId(e.target.value === "" ? "" : Number(e.target.value))} required>
            <option value="">Choose a customer</option>
            {options.customers.map((c) => (
              <option key={c.customerId} value={c.customerId}>
                {c.name} ({c.email})
              </option>
            ))}
          </select>
        </label>
        {options.customersCapped && (
          <p className="muted">Showing the first {options.customers.length} customers. Ask in chat to find others.</p>
        )}

        <label>
          Order date
          <input type="date" value={orderDate} onChange={(e) => setOrderDate(e.target.value)} required />
        </label>

        <div className="lines" role="group" aria-label="Products">
          {lines.map((line, index) => (
            <div className="line" key={line.key}>
              <select
                aria-label={`Product ${index + 1}`}
                value={line.productId}
                onChange={(e) => updateLine(line.key, { productId: e.target.value === "" ? "" : Number(e.target.value) })}
                required
              >
                <option value="">Choose a product</option>
                {options.products.map((p) => (
                  <option key={p.productId} value={p.productId}>
                    {p.name} ({p.price})
                  </option>
                ))}
              </select>
              <input
                aria-label={`Quantity ${index + 1}`}
                type="number"
                min={1}
                max={MAX_QUANTITY}
                value={line.quantity}
                onChange={(e) => updateLine(line.key, { quantity: Number(e.target.value) })}
                required
              />
              <button
                type="button"
                aria-label={`Remove product ${index + 1}`}
                disabled={lines.length === 1}
                onClick={() => setLines((current) => current.filter((l) => l.key !== line.key))}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
        {options.productsCapped && (
          <p className="muted">Showing the first {options.products.length} products. Ask in chat to find others.</p>
        )}

        <div className="actions">
          <button
            type="button"
            disabled={lines.length >= MAX_LINES}
            onClick={() => setLines((current) => [...current, { key: nextKey.current++, productId: "", quantity: 1 }])}
          >
            Add product
          </button>
          <button type="submit" className="primary" disabled={!canSubmit}>
            {submit.kind === "submitting" ? "Creating order…" : "Create order"}
          </button>
        </div>
      </fieldset>

      <div aria-live="polite">
        {submit.kind === "done" && (
          <p className="success">
            Created order #{submit.order.orderId} ({submit.order.orderDate}): {submit.order.itemCount} item(s), total {submit.order.total}.
          </p>
        )}
        {submit.kind === "error" && (
          <p className="error" role="alert">
            {submit.message} Nothing was created. You can fix it and try again.
          </p>
        )}
      </div>
    </form>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
