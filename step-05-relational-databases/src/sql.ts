/**
 * Every query in this file is fixed SQL text, chosen by the caller only
 * through a Zod enum (and, where it applies, a row limit) -- never SQL the
 * model writes itself. A tool handler picks a name, this file picks the
 * matching, already-reviewed query string, and only ordinary parameters
 * ($1, $2, ...) ever come from a caller. See AGENTS.md: tools run queries
 * the developer wrote and reviewed, with parameters.
 */
import type { Client } from "pg";

export const SCHEMA_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  default: string | null;
}

export interface ConstraintInfo {
  name: string;
  type: "primary_key" | "foreign_key" | "unique" | "check";
  definition: string;
}

export interface TableInfo {
  name: string;
  rowCount: number;
  columns: ColumnInfo[];
  constraints: ConstraintInfo[];
}

// Table name is never a query parameter (Postgres can't parameterize an
// identifier) -- these five strings are the only ones that can ever appear
// here, fixed in code, never from a tool argument.
const ROW_COUNT_SQL: Record<(typeof SCHEMA_TABLES)[number], string> = {
  customers: "select count(*)::int as count from customers where org_id = $1",
  categories: "select count(*)::int as count from categories where org_id = $1",
  products: "select count(*)::int as count from products where org_id = $1",
  orders: "select count(*)::int as count from orders where org_id = $1",
  order_items: "select count(*)::int as count from order_items where org_id = $1",
};

const CONSTRAINT_TYPE: Record<string, ConstraintInfo["type"]> = {
  p: "primary_key",
  f: "foreign_key",
  u: "unique",
  c: "check",
};

/**
 * The five normalized tables' columns and constraints (from Postgres's own
 * catalogs, not hand-maintained, so it can never drift from the real
 * schema), plus each table's row count for one company. Schema shape is
 * the same for every company; the row counts are what's scoped to orgId.
 */
export async function describeSchema(client: Client, orgId: string): Promise<TableInfo[]> {
  const { rows: columnRows } = await client.query<{
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  }>(
    `select table_name, column_name, data_type, is_nullable, column_default
     from information_schema.columns
     where table_schema = 'public' and table_name = any($1)
     order by table_name, ordinal_position`,
    [[...SCHEMA_TABLES]],
  );

  const { rows: constraintRows } = await client.query<{
    table_name: string;
    conname: string;
    contype: string;
    definition: string;
  }>(
    `select conrelid::regclass::text as table_name, conname, contype,
            pg_get_constraintdef(oid) as definition
     from pg_constraint
     where connamespace = 'public'::regnamespace and conrelid::regclass::text = any($1)
     order by conrelid::regclass::text, contype, conname`,
    [[...SCHEMA_TABLES]],
  );

  const tables: TableInfo[] = [];
  for (const name of SCHEMA_TABLES) {
    const columns = columnRows
      .filter((row) => row.table_name === name)
      .map((row) => ({
        name: row.column_name,
        dataType: row.data_type,
        nullable: row.is_nullable === "YES",
        default: row.column_default,
      }));
    const constraints = constraintRows
      .filter((row) => row.table_name === name)
      .map((row) => ({
        name: row.conname,
        type: CONSTRAINT_TYPE[row.contype] ?? ("check" as const),
        definition: row.definition,
      }));
    const { rows: countRows } = await client.query<{ count: number }>(ROW_COUNT_SQL[name], [orgId]);
    tables.push({ name, rowCount: countRows[0].count, columns, constraints });
  }
  return tables;
}

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "top_customers",
  "revenue_by_category",
  "average_order_value",
  "order_count_by_month",
  "customers_by_city",
  "recent_orders",
  "repeat_customers",
  "slow_moving_products",
] as const;
export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

// These return a short, naturally bounded result (one row per month, per
// category, or a single summary row) and ignore the limit argument; every
// other question is a ranked list that the limit actually trims.
export const UNRANKED_QUESTIONS = new Set<BusinessQuestion>([
  "monthly_revenue",
  "revenue_by_category",
  "average_order_value",
  "order_count_by_month",
  "customers_by_city",
]);

export type Row = Record<string, string | number | null>;

export interface QuestionResult {
  columns: string[];
  rows: Row[];
}

async function run(client: Client, sql: string, params: unknown[]): Promise<QuestionResult> {
  const result = await client.query(sql, params);
  return { columns: result.fields.map((field) => field.name), rows: result.rows as Row[] };
}

/** One fixed, parameterized query per named business question, scoped to one company. */
export async function runBusinessQuestion(
  client: Client,
  question: BusinessQuestion,
  orgId: string,
  limit: number,
): Promise<QuestionResult> {
  switch (question) {
    case "monthly_revenue":
      return run(
        client,
        `select to_char(date_trunc('month', o.order_date), 'YYYY-MM') as month,
                sum(oi.unit_price * oi.quantity)::numeric(12,2) as revenue
         from orders o
         join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
         where o.org_id = $1
         group by 1
         order by 1`,
        [orgId],
      );
    case "top_products":
      return run(
        client,
        `select p.name, sum(oi.unit_price * oi.quantity)::numeric(12,2) as revenue,
                sum(oi.quantity)::int as units_sold
         from order_items oi
         join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
         where oi.org_id = $1
         group by p.name
         order by revenue desc
         limit $2`,
        [orgId, limit],
      );
    case "top_customers":
      return run(
        client,
        `select c.name, c.email, sum(oi.unit_price * oi.quantity)::numeric(12,2) as total_spent,
                count(distinct o.order_id)::int as order_count
         from orders o
         join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
         join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
         where o.org_id = $1
         group by c.customer_id, c.name, c.email
         order by total_spent desc
         limit $2`,
        [orgId, limit],
      );
    case "revenue_by_category":
      return run(
        client,
        `select cat.name as category, sum(oi.unit_price * oi.quantity)::numeric(12,2) as revenue
         from order_items oi
         join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
         join categories cat on cat.org_id = p.org_id and cat.category_id = p.category_id
         where oi.org_id = $1
         group by cat.name
         order by revenue desc`,
        [orgId],
      );
    case "average_order_value":
      return run(
        client,
        `select (sum(oi.unit_price * oi.quantity) / count(distinct o.order_id))::numeric(12,2) as average_order_value,
                count(distinct o.order_id)::int as order_count
         from orders o
         join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
         where o.org_id = $1`,
        [orgId],
      );
    case "order_count_by_month":
      return run(
        client,
        `select to_char(date_trunc('month', order_date), 'YYYY-MM') as month, count(*)::int as order_count
         from orders
         where org_id = $1
         group by 1
         order by 1`,
        [orgId],
      );
    case "customers_by_city":
      return run(
        client,
        `select city, count(*)::int as customer_count
         from customers
         where org_id = $1
         group by city
         order by customer_count desc`,
        [orgId],
      );
    case "recent_orders":
      return run(
        client,
        `select o.order_id, o.order_date, c.name as customer_name,
                sum(oi.unit_price * oi.quantity)::numeric(12,2) as order_total
         from orders o
         join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
         join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
         where o.org_id = $1
         group by o.order_id, o.order_date, c.name
         order by o.order_date desc
         limit $2`,
        [orgId, limit],
      );
    case "repeat_customers":
      return run(
        client,
        `select c.name, c.email, count(distinct o.order_id)::int as order_count
         from customers c
         join orders o on o.org_id = c.org_id and o.customer_id = c.customer_id
         where c.org_id = $1
         group by c.customer_id, c.name, c.email
         having count(distinct o.order_id) > 1
         order by order_count desc
         limit $2`,
        [orgId, limit],
      );
    case "slow_moving_products":
      return run(
        client,
        `select p.name, coalesce(sum(oi.quantity), 0)::int as units_sold
         from products p
         left join order_items oi on oi.org_id = p.org_id and oi.product_id = p.product_id
         where p.org_id = $1
         group by p.name
         order by units_sold asc
         limit $2`,
        [orgId, limit],
      );
  }
}

// --- compare_designs: the same question, against the flat spreadsheet ---

// Only these three have an obvious "naive" version against the flat table.
// top_products and revenue_by_category group by the raw product_name /
// product_category text, which is exactly where the flat table's bundle
// rows (several products crammed into one comma-joined cell) produce a
// bogus "product" or "category" that doesn't exist in the real catalog --
// the anomaly this tool exists to show.
export const COMPARE_QUESTIONS = ["monthly_revenue", "top_products", "revenue_by_category"] as const;
export type CompareQuestion = (typeof COMPARE_QUESTIONS)[number];

// staging.flat_sales has no org_id column -- it is one shared, pre-tenancy
// teaching table (see its migration's own comment), never scoped by
// company.
export async function runFlatQuestion(client: Client, question: CompareQuestion, limit: number): Promise<QuestionResult> {
  switch (question) {
    case "monthly_revenue":
      return run(
        client,
        `select to_char(date_trunc('month', order_date), 'YYYY-MM') as month,
                sum(product_price)::numeric(12,2) as revenue
         from staging.flat_sales
         group by 1
         order by 1`,
        [],
      );
    case "top_products":
      return run(
        client,
        `select product_name as name, sum(product_price)::numeric(12,2) as revenue,
                count(*)::int as order_line_count
         from staging.flat_sales
         group by product_name
         order by revenue desc
         limit $1`,
        [limit],
      );
    case "revenue_by_category":
      return run(
        client,
        `select product_category as category, sum(product_price)::numeric(12,2) as revenue
         from staging.flat_sales
         group by product_category
         order by revenue desc`,
        [],
      );
  }
}

// The column each question's rows are keyed by, for the diff below.
const KEY_COLUMN: Record<CompareQuestion, string> = {
  monthly_revenue: "month",
  top_products: "name",
  revenue_by_category: "category",
};

export interface DesignComparison {
  onlyInFlat: string[];
  onlyInNormalized: string[];
  valueMismatches: Array<{ key: string; flatRevenue: string | number | null; normalizedRevenue: string | number | null }>;
}

/**
 * Plain TypeScript, not SQL: diffs two already-run result sets by their key
 * column and "revenue" value. onlyInFlat is usually a bundle's combined,
 * comma-joined label (e.g. "Notebook, Ballpoint Pen, Stapler") -- not a
 * real product or category, just an artifact of the flat table's 1NF
 * violation. A value mismatch is a real product or category whose true
 * total the flat table undercounts, because it can't credit a product that
 * was only ever sold inside a bundle back to that product's own row.
 */
export function compareResults(question: CompareQuestion, flat: QuestionResult, normalized: QuestionResult): DesignComparison {
  const keyColumn = KEY_COLUMN[question];
  const flatByKey = new Map(flat.rows.map((row) => [String(row[keyColumn]), row]));
  const normalizedByKey = new Map(normalized.rows.map((row) => [String(row[keyColumn]), row]));

  const onlyInFlat = [...flatByKey.keys()].filter((key) => !normalizedByKey.has(key));
  const onlyInNormalized = [...normalizedByKey.keys()].filter((key) => !flatByKey.has(key));
  const valueMismatches: DesignComparison["valueMismatches"] = [];
  for (const [key, flatRow] of flatByKey) {
    const normalizedRow = normalizedByKey.get(key);
    if (!normalizedRow) continue;
    if (String(flatRow.revenue) !== String(normalizedRow.revenue)) {
      valueMismatches.push({ key, flatRevenue: flatRow.revenue, normalizedRevenue: normalizedRow.revenue });
    }
  }
  return { onlyInFlat, onlyInNormalized, valueMismatches };
}

// --- Rendering results and diffs as short, readable text ------------
//
// A tool's `content` is what a client that only reads text (not
// `structuredContent`) ever sees. Both functions below exist so that
// text is never just a row or difference count: it carries the actual
// facts, kept short by capping how many items are spelled out.

/** A plain-text rendering of a query's rows, for a text-only client. */
export function formatQuestionResult(result: QuestionResult): string {
  if (result.rows.length === 0) return "No rows.";
  return result.rows.map((row) => result.columns.map((column) => `${column}: ${row[column]}`).join(", ")).join("\n");
}

// Capped at roughly 10 lines total (one label line, up to 6 mismatch
// lines, plus an "...and N more" line for each section if either was
// trimmed), so a result with many differences stays short instead of
// dumping everything.
const MAX_LABELS_SHOWN = 8;
const MAX_MISMATCHES_SHOWN = 6;

/** A plain-text rendering of compareResults' diff, for a text-only client. */
export function formatDesignComparison(differences: DesignComparison): string {
  if (differences.onlyInFlat.length === 0 && differences.valueMismatches.length === 0) {
    return "No differences: the flat table and the normalized tables agree for this question.";
  }
  const lines: string[] = [];
  if (differences.onlyInFlat.length > 0) {
    const shown = differences.onlyInFlat.slice(0, MAX_LABELS_SHOWN);
    lines.push(
      `Only in the flat table (${differences.onlyInFlat.length}): ` +
        shown.map((label) => `"${label}"`).join(", "),
    );
    const remaining = differences.onlyInFlat.length - shown.length;
    if (remaining > 0) lines.push(`...and ${remaining} more label(s).`);
  }
  if (differences.valueMismatches.length > 0) {
    const shown = differences.valueMismatches.slice(0, MAX_MISMATCHES_SHOWN);
    lines.push(`Totals that disagree (${differences.valueMismatches.length}):`);
    for (const mismatch of shown) {
      lines.push(`- ${mismatch.key}: flat ${mismatch.flatRevenue}, normalized ${mismatch.normalizedRevenue}`);
    }
    const remaining = differences.valueMismatches.length - shown.length;
    if (remaining > 0) lines.push(`...and ${remaining} more total(s).`);
  }
  return lines.join("\n");
}
