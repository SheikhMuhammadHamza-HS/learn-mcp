/**
 * The shape list_orders returns as structuredContent (see its outputSchema in
 * src/index.ts). The widget checks it at run time instead of trusting it: a
 * host can hand over an error, or a result cut short by its size limit.
 */
export interface Order {
  orderId: number;
  orderDate: string;
  customerName: string;
  orderTotal: string;
}

export interface OrdersPage {
  orders: Order[];
  nextCursor: string | null;
}

/** list_orders' own filters, echoed back when the widget asks for the next page. */
export interface OrderFilters {
  dateFrom?: string;
  dateTo?: string;
  customerId?: number;
  productId?: number;
  limit?: number;
}

function isOrder(value: unknown): value is Order {
  if (typeof value !== "object" || value === null) return false;
  const o = value as Record<string, unknown>;
  return (
    typeof o.orderId === "number" &&
    typeof o.orderDate === "string" &&
    typeof o.customerName === "string" &&
    typeof o.orderTotal === "string"
  );
}

export function parseOrdersPage(value: unknown): OrdersPage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const page = value as Record<string, unknown>;
  if (!Array.isArray(page.orders) || !page.orders.every(isOrder)) return undefined;
  const nextCursor = typeof page.nextCursor === "string" ? page.nextCursor : null;
  return { orders: page.orders, nextCursor };
}

/** Keeps only the filter keys list_orders accepts, with the right types. */
export function pickFilters(args: Record<string, unknown> | undefined): OrderFilters {
  const filters: OrderFilters = {};
  if (!args) return filters;
  if (typeof args.dateFrom === "string") filters.dateFrom = args.dateFrom;
  if (typeof args.dateTo === "string") filters.dateTo = args.dateTo;
  if (typeof args.customerId === "number") filters.customerId = args.customerId;
  if (typeof args.productId === "number") filters.productId = args.productId;
  if (typeof args.limit === "number") filters.limit = args.limit;
  return filters;
}

/** The text of a failed tool result, for the error line. */
export function errorText(result: { content?: Array<{ type: string; text?: string }> }): string {
  const text = result.content?.find((part) => part.type === "text")?.text;
  return text && text.length > 0 ? text : "The orders could not be loaded.";
}
