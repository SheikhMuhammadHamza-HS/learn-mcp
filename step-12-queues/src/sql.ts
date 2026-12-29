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
         order by customer_count desc, city`,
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

// --- list_orders: paginated, filterable order list ------------------

export interface OrderFilters {
  dateFrom?: string;
  dateTo?: string;
  customerId?: number;
  productId?: number;
}

export interface OrderListItem {
  orderId: number;
  orderDate: string;
  customerName: string;
  orderTotal: string;
}

export interface OrderPage {
  orders: OrderListItem[];
  nextCursor: string | null;
}

interface OrderCursor {
  orderDate: string;
  orderId: number;
}

// Opaque to callers on purpose: a cursor is base64url of this shape, never
// a raw offset (keyset, not offset, pagination -- stable under concurrent
// inserts, unlike "page 3" which can skip or repeat a row once a new
// order lands ahead of it).
function encodeOrderCursor(cursor: OrderCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeOrderCursor(raw: string): OrderCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (typeof parsed.orderDate !== "string" || typeof parsed.orderId !== "number") {
      throw new Error("wrong shape");
    }
    return parsed as OrderCursor;
  } catch {
    throw new Error("Invalid cursor. Omit cursor to start from the first page.");
  }
}

/**
 * Keyset pagination on (order_date desc, order_id desc): each page's query
 * asks for rows strictly after the last row of the previous page, rather
 * than skipping a row count -- so a new order landing mid-browse never
 * shifts which rows the next page returns. order_date is cast to text
 * explicitly: node-postgres parses a bare `date` column into a JS Date by
 * default, and a Date isn't what the output schema below (or the cursor
 * it round-trips through) expects.
 */
export async function listOrders(
  client: Client,
  orgId: string,
  filters: OrderFilters,
  cursor: string | undefined,
  limit: number,
): Promise<OrderPage> {
  const after = cursor ? decodeOrderCursor(cursor) : null;
  const { rows } = await client.query<{
    order_id: number;
    order_date: string;
    customer_name: string;
    order_total: string;
  }>(
    `select o.order_id, o.order_date::text as order_date, c.name as customer_name,
            sum(oi.unit_price * oi.quantity)::numeric(12,2) as order_total
     from orders o
     join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
     join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
     where o.org_id = $1
       and ($2::date is null or o.order_date >= $2)
       and ($3::date is null or o.order_date <= $3)
       and ($4::int is null or o.customer_id = $4)
       and (
         $5::int is null
         or exists (
           select 1 from order_items oi2
           where oi2.org_id = o.org_id and oi2.order_id = o.order_id and oi2.product_id = $5
         )
       )
       and (
         $6::date is null
         or (o.order_date, o.order_id) < ($6::date, $7::int)
       )
     group by o.order_id, o.order_date, c.name
     order by o.order_date desc, o.order_id desc
     limit $8`,
    [
      orgId,
      filters.dateFrom ?? null,
      filters.dateTo ?? null,
      filters.customerId ?? null,
      filters.productId ?? null,
      after?.orderDate ?? null,
      after?.orderId ?? null,
      limit + 1,
    ],
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const orders: OrderListItem[] = page.map((row) => ({
    orderId: row.order_id,
    orderDate: row.order_date,
    customerName: row.customer_name,
    orderTotal: row.order_total,
  }));
  const last = page.at(-1);
  const nextCursor = hasMore && last ? encodeOrderCursor({ orderDate: last.order_date, orderId: last.order_id }) : null;
  return { orders, nextCursor };
}

// --- create_order: a transactional write -----------------------------

/**
 * The only error shape createOrder throws on purpose -- an unknown
 * customer or product, named in the message. The tool handler shows this
 * message to the model as-is. Anything else (a dropped connection, an
 * unexpected constraint violation) is a plain Error and the handler shows
 * a generic message instead, logging the real one server-side only.
 */
export class OrderValidationError extends Error {}

// --- open_order_form: the choices the order form offers ---

export interface OrderFormOptions {
  customers: Array<{ customerId: number; name: string; email: string }>;
  products: Array<{ productId: number; name: string; price: string }>;
  /** True when the company has more customers than the cap and the list was cut. */
  customersCapped: boolean;
  productsCapped: boolean;
}

/**
 * The customers and products the order form lets the user pick from, at
 * most `cap` of each, by name. One extra row is read past the cap only to
 * tell whether the list was cut, so the form can say so. The org_id filter
 * is here as well as row-level security, like every query in this file.
 */
export async function listOrderFormOptions(client: Client, orgId: string, cap: number): Promise<OrderFormOptions> {
  const customers = await client.query<{ customer_id: number; name: string; email: string }>(
    `select customer_id, name, email from customers where org_id = $1 order by name, customer_id limit $2`,
    [orgId, cap + 1],
  );
  const products = await client.query<{ product_id: number; name: string; price: string }>(
    `select product_id, name, price from products where org_id = $1 order by name, product_id limit $2`,
    [orgId, cap + 1],
  );
  return {
    customers: customers.rows.slice(0, cap).map((r) => ({ customerId: r.customer_id, name: r.name, email: r.email })),
    products: products.rows.slice(0, cap).map((r) => ({ productId: r.product_id, name: r.name, price: r.price })),
    customersCapped: customers.rows.length > cap,
    productsCapped: products.rows.length > cap,
  };
}

export interface CreateOrderItemInput {
  productId: number;
  quantity: number;
}

export interface CreateOrderInput {
  customerId: number;
  orderDate: string;
  items: CreateOrderItemInput[];
}

export interface CreateOrderResult {
  orderId: number;
  orderDate: string;
  total: string;
  itemCount: number;
}

/**
 * Runs entirely on the client the caller passes in -- it never opens its
 * own connection or transaction, so forTenant's BEGIN/COMMIT/ROLLBACK
 * around the whole call is what makes this atomic: the order header and
 * every line insert below either all land or none do.
 *
 * customerId and every productId are checked against this org's own
 * tables before anything is written -- never trusted from the caller,
 * and never satisfied by another company's row of the same local id.
 * unit_price is never a caller input either: each line copies the
 * product's *current* price at insert time (the same deliberate
 * 3NF-breaking copy order_items already uses everywhere else -- a sale's
 * price is a historical fact, not a live join to today's catalog).
 *
 * order_id comes from orders_order_id_seq (migration 0005), never
 * max(order_id) + 1 -- nextval() is safe under real concurrency with no
 * locking of its own, where a hand-rolled max()+1 would race.
 */
export async function createOrder(client: Client, orgId: string, input: CreateOrderInput): Promise<CreateOrderResult> {
  return (await writeOrder(client, orgId, input, null)) as CreateOrderResult;
}

/**
 * submit_draft's idempotent version of createOrder. The order ID was
 * reserved beforehand (reserveOrderId) and stored with the draft in the
 * user's UserState object, so a retry, or a second submit at the same
 * time, arrives here with the same ID. If (org_id, order_id) is already
 * saved, that order is returned and nothing new is written.
 *
 * Two calls at once: both may find no order, but the insert's
 * `on conflict do nothing` makes the second wait for the first to commit,
 * then write nothing; it then returns the first one's order. Every check
 * createOrder has (customer and products in this company, catalog prices)
 * still applies to the one that writes.
 */
export async function createOrderOnce(
  client: Client,
  orgId: string,
  orderId: number,
  input: CreateOrderInput,
): Promise<{ order: CreateOrderResult; alreadyExisted: boolean }> {
  const existing = await findOrder(client, orgId, orderId);
  if (existing) return { order: existing, alreadyExisted: true };
  const written = await writeOrder(client, orgId, input, orderId);
  if (written) return { order: written, alreadyExisted: false };
  const saved = await findOrder(client, orgId, orderId);
  if (!saved) throw new Error(`Order ${orderId} conflicted on insert but could not be read back.`);
  return { order: saved, alreadyExisted: true };
}

/**
 * A fresh order ID from orders_order_id_seq, for submit_draft to store with
 * the draft before it writes. nextval is never rolled back, so an ID that
 * is reserved and then not used just leaves a gap, which is harmless.
 */
export async function reserveOrderId(client: Client): Promise<number> {
  const { rows } = await client.query<{ order_id: number }>("select nextval('orders_order_id_seq')::int as order_id");
  return rows[0].order_id;
}

/** One saved order of this company, summed the same way createOrder sums a new one, or null. */
export async function findOrder(client: Client, orgId: string, orderId: number): Promise<CreateOrderResult | null> {
  const { rows } = await client.query<{ order_date: string; total: string; item_count: number }>(
    `select o.order_date::text as order_date,
            coalesce(sum(i.unit_price * i.quantity), 0)::numeric(12,2) as total,
            count(i.product_id)::int as item_count
       from orders o
       left join order_items i on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1 and o.order_id = $2
      group by o.order_date`,
    [orgId, orderId],
  );
  if (rows.length === 0) return null;
  return { orderId, orderDate: rows[0].order_date, total: rows[0].total, itemCount: rows[0].item_count };
}

/**
 * The shared body of createOrder and createOrderOnce. With reservedOrderId
 * null it takes a new ID from the sequence; with an ID it inserts with
 * `on conflict do nothing` and returns null if that order already exists.
 */
async function writeOrder(
  client: Client,
  orgId: string,
  input: CreateOrderInput,
  reservedOrderId: number | null,
): Promise<CreateOrderResult | null> {
  // The same productId can legitimately appear twice (e.g. a caller that
  // builds the list one "add this item" step at a time) -- merged into
  // one line with the combined quantity rather than rejected, since
  // there's nothing actually wrong with wanting more of the same product.
  const mergedQuantities = new Map<number, number>();
  for (const item of input.items) {
    mergedQuantities.set(item.productId, (mergedQuantities.get(item.productId) ?? 0) + item.quantity);
  }
  const productIds = [...mergedQuantities.keys()];

  const { rows: customerRows } = await client.query(
    "select 1 from customers where org_id = $1 and customer_id = $2",
    [orgId, input.customerId],
  );
  if (customerRows.length === 0) {
    throw new OrderValidationError(`Customer ${input.customerId} does not exist in your company.`);
  }

  const { rows: productRows } = await client.query<{ product_id: number; price: string }>(
    "select product_id, price from products where org_id = $1 and product_id = any($2::int[])",
    [orgId, productIds],
  );
  const priceByProduct = new Map(productRows.map((row) => [row.product_id, row.price]));
  const missingProductIds = productIds.filter((id) => !priceByProduct.has(id));
  if (missingProductIds.length > 0) {
    throw new OrderValidationError(`Product(s) ${missingProductIds.join(", ")} do not exist in your company.`);
  }

  const orderId = reservedOrderId ?? (await reserveOrderId(client));

  // Without a reserved ID the new ID can't clash, so a conflict there is a
  // real error and still throws (no `on conflict` clause). With one, a
  // conflict means this order was already saved: write nothing.
  const { rowCount } = await client.query(
    reservedOrderId === null
      ? "insert into orders (org_id, order_id, customer_id, order_date) values ($1, $2, $3, $4)"
      : "insert into orders (org_id, order_id, customer_id, order_date) values ($1, $2, $3, $4) on conflict (org_id, order_id) do nothing",
    [orgId, orderId, input.customerId, input.orderDate],
  );
  if (rowCount === 0) return null;

  for (const [productId, quantity] of mergedQuantities) {
    const unitPrice = priceByProduct.get(productId) as string;
    await client.query(
      "insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, $3, $4, $5)",
      [orgId, orderId, productId, quantity, unitPrice],
    );
  }

  // Summed in SQL, on Postgres's own exact numeric type -- not added up
  // in JavaScript floats, which can't represent most decimal fractions
  // exactly (0.10 + 0.20 is 0.30000000000000004 in IEEE 754 double, not
  // 0.30) and would eventually mis-total a real order.
  const { rows: totalRows } = await client.query<{ total: string }>(
    "select coalesce(sum(unit_price * quantity), 0)::numeric(12,2) as total from order_items where org_id = $1 and order_id = $2",
    [orgId, orderId],
  );

  return { orderId, orderDate: input.orderDate, total: totalRows[0].total, itemCount: mergedQuantities.size };
}

// --- get_sales_summary: grouped totals, with an optional date range ----

export const SALES_SUMMARY_GROUPINGS = ["month", "product", "customer"] as const;
export type SalesSummaryGrouping = (typeof SALES_SUMMARY_GROUPINGS)[number];

export interface SalesSummaryFilters {
  dateFrom?: string;
  dateTo?: string;
}

export interface SalesSummaryResult extends QuestionResult {
  /** True when groupBy "month" had more than MAX_MONTH_ROWS months in
   * range and this result was cut down to the most recent ones. Always
   * false for "product"/"customer", whose own row cap is the caller's
   * limit, not this hard ceiling. */
  capped: boolean;
}

// "month" has no caller-supplied limit (ignored, same as its
// runBusinessQuestion counterpart) and, before this cap, no ceiling at
// all -- a company with years of history could otherwise get a
// months-long result. 25 matches every other ranked question's own cap.
const MAX_MONTH_ROWS = 25;

/**
 * The same three grouped shapes runBusinessQuestion already has
 * (monthly_revenue, top_products, top_customers), reused here rather than
 * duplicated, with one addition each didn't have: an optional date range.
 * "month" is naturally bounded (one row per month) and ignores limit, same
 * as its runBusinessQuestion counterpart; "product" and "customer" are
 * ranked lists that limit actually trims.
 */
export async function getSalesSummary(
  client: Client,
  orgId: string,
  groupBy: SalesSummaryGrouping,
  filters: SalesSummaryFilters,
  limit: number,
): Promise<SalesSummaryResult> {
  const dateFrom = filters.dateFrom ?? null;
  const dateTo = filters.dateTo ?? null;
  switch (groupBy) {
    case "month": {
      // Innermost query picks the MAX_MONTH_ROWS + 1 most recent months
      // (order by month desc) so one extra row past the cap reveals
      // whether there was more to cut; the outer order by puts the kept
      // months back in ascending order for display.
      const result = await run(
        client,
        `select month, revenue from (
           select to_char(date_trunc('month', o.order_date), 'YYYY-MM') as month,
                  sum(oi.unit_price * oi.quantity)::numeric(12,2) as revenue
           from orders o
           join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
           where o.org_id = $1
             and ($2::date is null or o.order_date >= $2)
             and ($3::date is null or o.order_date <= $3)
           group by 1
           order by 1 desc
           limit $4
         ) most_recent_months
         order by month asc`,
        [orgId, dateFrom, dateTo, MAX_MONTH_ROWS + 1],
      );
      const capped = result.rows.length > MAX_MONTH_ROWS;
      const rows = capped ? result.rows.slice(result.rows.length - MAX_MONTH_ROWS) : result.rows;
      return { columns: result.columns, rows, capped };
    }
    case "product": {
      const result = await run(
        client,
        `select p.name, sum(oi.unit_price * oi.quantity)::numeric(12,2) as revenue,
                sum(oi.quantity)::int as units_sold
         from order_items oi
         join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
         join orders o on o.org_id = oi.org_id and o.order_id = oi.order_id
         where oi.org_id = $1
           and ($2::date is null or o.order_date >= $2)
           and ($3::date is null or o.order_date <= $3)
         group by p.name
         order by revenue desc
         limit $4`,
        [orgId, dateFrom, dateTo, limit],
      );
      return { ...result, capped: false };
    }
    case "customer": {
      const result = await run(
        client,
        `select c.name, c.email, sum(oi.unit_price * oi.quantity)::numeric(12,2) as total_spent,
                count(distinct o.order_id)::int as order_count
         from orders o
         join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
         join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
         where o.org_id = $1
           and ($2::date is null or o.order_date >= $2)
           and ($3::date is null or o.order_date <= $3)
         group by c.customer_id, c.name, c.email
         order by total_spent desc
         limit $4`,
        [orgId, dateFrom, dateTo, limit],
      );
      return { ...result, capped: false };
    }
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

// --- bulk_import_orders: the imports record (step 12) ----------------

export interface NewImport {
  importId: string;
  createdBy: string;
  label: string | null;
  totalRows: number;
}

/**
 * Records a new import as queued, for the caller's company. Called inside
 * forTenant before any message is sent, so the consumer always finds the
 * import it is working on. The org_id is set here as well as checked by
 * row-level security, like every write in this file.
 */
export async function createImport(client: Client, orgId: string, input: NewImport): Promise<void> {
  await client.query(
    "insert into imports (org_id, import_id, created_by, label, total_rows) values ($1, $2, $3, $4, $5)",
    [orgId, input.importId, input.createdBy, input.label, input.totalRows],
  );
}

/**
 * Marks an import failed with a reason the user can read, only while it is
 * still queued or running, so a finished import is never overwritten.
 * Used when its messages could not be sent. Returns whether it changed.
 */
export async function markImportFailed(client: Client, orgId: string, importId: string, reason: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `update imports set status = 'failed', reason = $3, finished_at = now()
      where org_id = $1 and import_id = $2 and status in ('queued', 'running')`,
    [orgId, importId, reason],
  );
  return (rowCount ?? 0) > 0;
}

// --- The order-imports queue consumer (step 12) ----------------------

export type ImportStatus = "queued" | "running" | "done" | "refused" | "failed";

/**
 * Reads an import and locks its row until the transaction ends, or returns
 * null if this company has no such import. Every message of one import, on
 * the main queue and the dead-letter queue, takes this same lock first, so
 * they run one at a time and their row counts never race.
 */
export async function lockImport(
  client: Client,
  orgId: string,
  importId: string,
): Promise<{ status: ImportStatus; totalRows: number; createdBy: string } | null> {
  const { rows } = await client.query<{ status: ImportStatus; total_rows: number; created_by: string }>(
    "select status, total_rows, created_by from imports where org_id = $1 and import_id = $2 for update",
    [orgId, importId],
  );
  return rows[0] ? { status: rows[0].status, totalRows: rows[0].total_rows, createdBy: rows[0].created_by } : null;
}

/**
 * Marks an import refused with a reason, only while it is still queued or
 * running, so a redelivered message can never turn a finished import into
 * a refused one, and only if this user started it. Returns whether it changed.
 */
export async function refuseImport(
  client: Client,
  orgId: string,
  importId: string,
  createdBy: string,
  reason: string,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `update imports set status = 'refused', reason = $4, finished_at = now()
      where org_id = $1 and import_id = $2 and created_by = $3 and status in ('queued', 'running')`,
    [orgId, importId, createdBy, reason],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Claims one CSV row for this delivery by inserting it as done. Returns
 * false when the row already exists: an earlier delivery of the same
 * message handled it, so this one must skip it. This primary-key insert is
 * what stops a retried message from creating a second order.
 */
export async function claimImportRow(client: Client, orgId: string, importId: string, rowNumber: number): Promise<boolean> {
  const { rowCount } = await client.query(
    `insert into import_rows (org_id, import_id, row_number, status) values ($1, $2, $3, 'done')
     on conflict (org_id, import_id, row_number) do nothing`,
    [orgId, importId, rowNumber],
  );
  return (rowCount ?? 0) > 0;
}

/** Links a claimed row to the order it created. */
export async function setImportRowOrder(client: Client, orgId: string, importId: string, rowNumber: number, orderId: number): Promise<void> {
  await client.query(
    "update import_rows set order_id = $4 where org_id = $1 and import_id = $2 and row_number = $3",
    [orgId, importId, rowNumber, orderId],
  );
}

/**
 * Records a row as failed with a reason. Inserts it, or turns a row this
 * same delivery just claimed into a failed one; a row that an earlier
 * delivery already finished is left alone. Returns whether it changed.
 */
export async function recordImportRowFailed(
  client: Client,
  orgId: string,
  importId: string,
  rowNumber: number,
  reason: string,
  options: { overwriteClaimed: boolean },
): Promise<boolean> {
  const { rowCount } = await client.query(
    options.overwriteClaimed
      ? `insert into import_rows (org_id, import_id, row_number, status, error) values ($1, $2, $3, 'failed', $4)
         on conflict (org_id, import_id, row_number) do update set status = 'failed', error = excluded.error, order_id = null`
      : `insert into import_rows (org_id, import_id, row_number, status, error) values ($1, $2, $3, 'failed', $4)
         on conflict (org_id, import_id, row_number) do nothing`,
    [orgId, importId, rowNumber, reason],
  );
  return (rowCount ?? 0) > 0;
}

/** A customer of this company by email, ignoring letter case, or null. */
export async function findCustomerIdByEmail(client: Client, orgId: string, email: string): Promise<number | null> {
  const { rows } = await client.query<{ customer_id: number }>(
    "select customer_id from customers where org_id = $1 and lower(email) = lower($2) order by customer_id limit 1",
    [orgId, email],
  );
  return rows[0]?.customer_id ?? null;
}

/** A product of this company by its exact name, or null. */
export async function findProductIdByName(client: Client, orgId: string, name: string): Promise<number | null> {
  const { rows } = await client.query<{ product_id: number }>(
    "select product_id from products where org_id = $1 and name = $2",
    [orgId, name],
  );
  return rows[0]?.product_id ?? null;
}

/**
 * Counts the import's rows and moves its status on: done once every row is
 * done or failed, otherwise running. Only a queued or running import moves,
 * so a refused or failed one stays as it is. Call while holding lockImport.
 */
export async function updateImportProgress(
  client: Client,
  orgId: string,
  importId: string,
  totalRows: number,
): Promise<{ done: number; failed: number; finished: boolean }> {
  const { rows } = await client.query<{ done: number; failed: number }>(
    `select count(*) filter (where status = 'done')::int as done,
            count(*) filter (where status = 'failed')::int as failed
       from import_rows where org_id = $1 and import_id = $2`,
    [orgId, importId],
  );
  const { done, failed } = rows[0];
  const finished = done + failed >= totalRows;
  await client.query(
    finished
      ? `update imports set status = 'done', finished_at = now()
          where org_id = $1 and import_id = $2 and status in ('queued', 'running')`
      : `update imports set status = 'running'
          where org_id = $1 and import_id = $2 and status = 'queued'`,
    [orgId, importId],
  );
  return { done, failed, finished };
}

// --- get_import_status (step 12) -------------------------------------

export interface ImportStatusView {
  importId: string;
  label: string | null;
  status: ImportStatus;
  totalRows: number;
  done: number;
  failed: number;
  reason: string | null;
  createdAt: string;
  finishedAt: string | null;
  /** One page of failed rows, by row number, after the cursor. */
  failedRows: Array<{ rowNumber: number; reason: string }>;
  /** True when there are more failed rows after this page. */
  moreFailedRows: boolean;
  /** The most common failure reasons and how many rows each, so many failures stay a short answer. */
  topReasons: Array<{ reason: string; rows: number }>;
}

/**
 * One of the caller's own imports: the company is set for the transaction
 * and checked here, and created_by must be the caller, so another user in
 * the same company gets null, like another company does. Returns at most
 * `failedLimit` failed rows after row `failedAfter`, and the 5 most common
 * failure reasons.
 */
export async function getImportStatus(
  client: Client,
  orgId: string,
  userId: string,
  importId: string,
  page: { failedLimit: number; failedAfter: number },
): Promise<ImportStatusView | null> {
  const { rows: records } = await client.query<{
    label: string | null;
    status: ImportStatus;
    total_rows: number;
    reason: string | null;
    created_at: string;
    finished_at: string | null;
  }>(
    `select label, status, total_rows, reason,
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at,
            to_char(finished_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as finished_at
       from imports where org_id = $1 and import_id = $2 and created_by = $3`,
    [orgId, importId, userId],
  );
  const record = records[0];
  if (!record) return null;

  const { rows: counts } = await client.query<{ done: number; failed: number }>(
    `select count(*) filter (where status = 'done')::int as done,
            count(*) filter (where status = 'failed')::int as failed
       from import_rows where org_id = $1 and import_id = $2`,
    [orgId, importId],
  );
  // One extra row tells whether there is another page.
  const { rows: failedPage } = await client.query<{ row_number: number; error: string }>(
    `select row_number, error from import_rows
      where org_id = $1 and import_id = $2 and status = 'failed' and row_number > $3
      order by row_number limit $4`,
    [orgId, importId, page.failedAfter, page.failedLimit + 1],
  );
  // Grouped on the reason with its quoted value masked, so 500 different
  // unknown emails count as one reason with 500 rows, not 500 reasons. Each
  // reason the consumer writes quotes at most one value, and that value may
  // itself hold a double quote, so everything from the first quote to the
  // last is masked. failedRows keeps the real values.
  const { rows: reasons } = await client.query<{ error: string; rows: number }>(
    `select regexp_replace(error, '".*"', '"..."') as error, count(*)::int as rows from import_rows
      where org_id = $1 and import_id = $2 and status = 'failed'
      group by 1 order by count(*) desc, min(row_number) limit 5`,
    [orgId, importId],
  );

  return {
    importId,
    label: record.label,
    status: record.status,
    totalRows: record.total_rows,
    done: counts[0].done,
    failed: counts[0].failed,
    reason: record.reason,
    createdAt: record.created_at,
    finishedAt: record.finished_at,
    failedRows: failedPage.slice(0, page.failedLimit).map((row) => ({ rowNumber: row.row_number, reason: row.error })),
    moreFailedRows: failedPage.length > page.failedLimit,
    topReasons: reasons.map((row) => ({ reason: row.error, rows: row.rows })),
  };
}
