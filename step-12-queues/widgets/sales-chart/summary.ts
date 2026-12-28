import { asRecord } from "@shared/results";

export const GROUPINGS = ["month", "product", "customer"] as const;
export type Grouping = (typeof GROUPINGS)[number];

/** One bar: what it is called and how much it is worth. */
export interface Bar {
  label: string;
  value: number;
  /** The second figure shown beside the amount (units sold, order count). */
  detail?: string;
}

export interface Summary {
  groupBy: Grouping;
  bars: Bar[];
  capped: boolean;
}

/** get_sales_summary's date range, echoed back when the user changes the grouping. */
export interface SummaryFilters {
  dateFrom?: string;
  dateTo?: string;
}

function isGrouping(value: unknown): value is Grouping {
  return typeof value === "string" && (GROUPINGS as readonly string[]).includes(value);
}

// Postgres numeric columns arrive as strings ("1234.50"); counts as numbers.
function toNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Turns get_sales_summary's structuredContent (columns and rows, whose names
 * depend on groupBy: see getSalesSummary in src/sql.ts) into bars. Returns
 * undefined for anything it cannot read, so the widget shows an error
 * instead of a wrong chart.
 */
export function parseSummary(value: unknown): Summary | undefined {
  const result = asRecord(value);
  if (!result || !isGrouping(result.groupBy) || !Array.isArray(result.rows)) return undefined;
  const groupBy = result.groupBy;
  const bars: Bar[] = [];
  for (const raw of result.rows) {
    const row = asRecord(raw);
    if (!row) return undefined;
    const label = groupBy === "month" ? row.month : row.name;
    const value = toNumber(groupBy === "customer" ? row.total_spent : row.revenue);
    if (typeof label !== "string" || value === undefined) return undefined;
    const detail =
      groupBy === "product" && typeof row.units_sold === "number"
        ? `${row.units_sold} units`
        : groupBy === "customer" && typeof row.order_count === "number"
          ? `${row.order_count} orders`
          : undefined;
    bars.push({ label, value, detail });
  }
  return { groupBy, bars, capped: result.capped === true };
}

export function pickFilters(args: Record<string, unknown> | undefined): SummaryFilters {
  const filters: SummaryFilters = {};
  if (typeof args?.dateFrom === "string") filters.dateFrom = args.dateFrom;
  if (typeof args?.dateTo === "string") filters.dateTo = args.dateTo;
  return filters;
}
