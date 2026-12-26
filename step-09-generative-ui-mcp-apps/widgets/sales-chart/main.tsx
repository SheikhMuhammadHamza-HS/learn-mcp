import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { App } from "@modelcontextprotocol/ext-apps";
import { useWidget } from "@shared/connect";
import { errorText } from "@shared/results";
import "@shared/styles.css";
import "./sales-chart.css";
import { GROUPINGS, parseSummary, pickFilters, type Grouping, type Summary, type SummaryFilters } from "./summary";

const GROUPING_LABELS: Record<Grouping, string> = { month: "By month", product: "By product", customer: "By customer" };
const amount = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function SalesChart() {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const filters = useRef<SummaryFilters>({});
  const appRef = useRef<App | null>(null);

  const { isConnected, error } = useWidget("SalesChart", (app) => {
    appRef.current = app;
    app.addEventListener("toolinput", (params) => {
      filters.current = pickFilters(params.arguments);
    });
    app.addEventListener("toolresult", (result) => {
      if (result.isError) return setMessage(errorText(result, "The sales summary could not be loaded."));
      const parsed = parseSummary(result.structuredContent);
      if (!parsed) return setMessage("The sales summary arrived in a shape this chart cannot read.");
      setSummary(parsed);
      setMessage(null);
    });
  });

  // Calling a tool back through the host: the widget cannot reach the server
  // itself (the iframe has no network access of its own), so it asks the
  // host, which sends get_sales_summary to /mcp with the user's own token.
  // The server then checks the company again, as for any call from the model.
  async function regroup(groupBy: Grouping) {
    const app = appRef.current;
    if (!app || groupBy === summary?.groupBy) return;
    setSwitching(true);
    try {
      const result = await app.callServerTool({
        name: "get_sales_summary",
        arguments: { groupBy, ...filters.current },
      });
      const parsed = result.isError ? undefined : parseSummary(result.structuredContent);
      if (!parsed) {
        setMessage(result.isError ? errorText(result, "The sales summary could not be loaded.") : "The new summary could not be read.");
        return;
      }
      setSummary(parsed);
      setMessage(null);
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : "The sales summary could not be loaded.");
    } finally {
      setSwitching(false);
    }
  }

  if (error) return <p className="error" role="alert">Could not connect to the chat: {error.message}</p>;
  if (!isConnected || (!summary && !message)) return <p className="muted">Loading sales…</p>;

  const max = Math.max(0, ...(summary?.bars.map((bar) => bar.value) ?? []));
  const range = [filters.current.dateFrom, filters.current.dateTo].filter(Boolean).join(" to ");

  return (
    <section aria-label="Sales summary">
      <div className="toolbar" role="group" aria-label="Group sales">
        {GROUPINGS.map((groupBy) => (
          <button
            key={groupBy}
            type="button"
            aria-pressed={summary?.groupBy === groupBy}
            disabled={switching}
            onClick={() => regroup(groupBy)}
          >
            {GROUPING_LABELS[groupBy]}
          </button>
        ))}
        {range && <span className="muted">{range}</span>}
      </div>

      {message && (
        <p className="error" role="alert">
          {message}
        </p>
      )}

      {summary && summary.bars.length === 0 && <p className="muted">No sales in this range.</p>}

      {summary && summary.bars.length > 0 && (
        // A list of labelled bars rather than a drawing: every figure is real
        // text, so a screen reader reads it and the chat can be copied from.
        <ol className="bars">
          {summary.bars.map((bar) => (
            <li key={bar.label}>
              <span className="label">{bar.label}</span>
              <span className="track" aria-hidden="true">
                <span className="fill" style={{ width: `${max > 0 ? (bar.value / max) * 100 : 0}%` }} />
              </span>
              <span className="value">
                {amount.format(bar.value)}
                {bar.detail && <span className="muted"> · {bar.detail}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}

      {summary?.capped && <p className="muted">Showing the most recent 25 months. Ask in chat for an earlier range.</p>}
    </section>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
