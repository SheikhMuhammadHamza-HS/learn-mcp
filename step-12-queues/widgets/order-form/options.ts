import { asRecord } from "@shared/results";

export interface Customer {
  customerId: number;
  name: string;
  email: string;
}

export interface Product {
  productId: number;
  name: string;
  price: string;
}

/** open_order_form's structuredContent (see its outputSchema in src/index.ts). */
export interface FormOptions {
  customers: Customer[];
  products: Product[];
  customersCapped: boolean;
  productsCapped: boolean;
}

/** create_order's structuredContent. */
export interface CreatedOrder {
  orderId: number;
  orderDate: string;
  total: string;
  itemCount: number;
}

function isCustomer(value: unknown): value is Customer {
  const c = asRecord(value);
  return !!c && typeof c.customerId === "number" && typeof c.name === "string" && typeof c.email === "string";
}

function isProduct(value: unknown): value is Product {
  const p = asRecord(value);
  return !!p && typeof p.productId === "number" && typeof p.name === "string" && typeof p.price === "string";
}

export function parseFormOptions(value: unknown): FormOptions | undefined {
  const o = asRecord(value);
  if (!o || !Array.isArray(o.customers) || !Array.isArray(o.products)) return undefined;
  if (!o.customers.every(isCustomer) || !o.products.every(isProduct)) return undefined;
  return {
    customers: o.customers,
    products: o.products,
    customersCapped: o.customersCapped === true,
    productsCapped: o.productsCapped === true,
  };
}

export function parseCreatedOrder(value: unknown): CreatedOrder | undefined {
  const o = asRecord(value);
  if (!o) return undefined;
  if (typeof o.orderId !== "number" || typeof o.orderDate !== "string") return undefined;
  if (typeof o.total !== "string" || typeof o.itemCount !== "number") return undefined;
  return { orderId: o.orderId, orderDate: o.orderDate, total: o.total, itemCount: o.itemCount };
}

/** Today's date as YYYY-MM-DD in the user's own time zone, the form's default. */
export function today(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
