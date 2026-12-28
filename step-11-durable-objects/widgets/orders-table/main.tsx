import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { App } from "@modelcontextprotocol/ext-apps";
import { useWidget } from "@shared/connect";
import "@shared/styles.css";
import "./orders-table.css";
import { errorText } from "@shared/results";
import { parseOrdersPage, pickFilters, type Order, type OrderFilters } from "./orders";

type Status = { kind: "waiting" } | { kind: "ready" } | { kind: "error"; message: string };

// The widget keeps every page it has loaded so far; this caps how many rows it
// will hold, so "load more" cannot grow the page without end.
const MAX_ROWS = 500;

function OrdersTable() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>({ kind: "waiting" });
  const [loadingMore, setLoadingMore] = useState(false);
  // The filters the model called list_orders with, reused for the next page.
  const filters = useRef<OrderFilters>({});
  const appRef = useRef<App | null>(null);

  const { isConnected, error } = useWidget("OrdersTable", (app) => {
    appRef.current = app;
    app.addEventListener("toolinput", (params) => {
      filters.current = pickFilters(params.arguments);
    });
    // Every new list_orders result replaces the table, not adds to it.
    app.addEventListener("toolresult", (result) => {
      if (result.isError) {
        setStatus({ kind: "error", message: errorText(result, "The orders could not be loaded.") });
        return;
      }
      const page = parseOrdersPage(result.structuredContent);
      if (!page) {
        setStatus({ kind: "error", message: "The orders arrived in a shape this table cannot read." });
        return;
      }
      setOrders(page.orders);
      setNextCursor(page.nextCursor);
      setStatus({ kind: "ready" });
    });
  });

  // Asks the server for the next page through the host. The host sends the
  // call with the user's own token, so the server checks the company again.
  async function loadMore() {
    const app = appRef.current;
    if (!app || !nextCursor) return;
    setLoadingMore(true);
    try {
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: { ...filters.current, cursor: nextCursor },
      });
      const page = result.isError ? undefined : parseOrdersPage(result.structuredContent);
      if (!page) {
        setStatus({ kind: "error", message: result.isError ? errorText(result, "The next page could not be loaded.") : "The next page could not be read." });
        return;
      }
      setOrders((current) => [...current, ...page.orders].slice(0, MAX_ROWS));
      setNextCursor(page.nextCursor);
    } catch (cause) {
      setStatus({ kind: "error", message: cause instanceof Error ? cause.message : "The next page could not be loaded." });
    } finally {
      setLoadingMore(false);
    }
  }

  if (error) return <p className="error" role="alert">Could not connect to the chat: {error.message}</p>;
  if (!isConnected || status.kind === "waiting") return <p className="muted">Loading orders…</p>;

  const atCap = orders.length >= MAX_ROWS;
  return (
    <section aria-label="Orders">
      {status.kind === "error" && (
        <p className="error" role="alert">
          {status.message}
        </p>
      )}
      {orders.length === 0 && status.kind === "ready" ? (
        <p className="muted">No orders match.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.orderId}>
                  {/* Plain text only: React escapes it, so a customer name can never run as HTML. */}
                  <td className="mono">#{order.orderId}</td>
                  <td>{order.orderDate}</td>
                  <td>{order.customerName}</td>
                  <td className="num">{order.orderTotal}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <footer className="muted">
        <span>
          {orders.length} {orders.length === 1 ? "order" : "orders"}
        </span>
        {nextCursor && !atCap && (
          <button type="button" onClick={loadMore} disabled={loadingMore}>
            {loadingMore ? "Loading…" : "Load more"}
          </button>
        )}
        {nextCursor && atCap && <span>Showing the first {MAX_ROWS}. Ask in chat to narrow the dates.</span>}
      </footer>
    </section>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
