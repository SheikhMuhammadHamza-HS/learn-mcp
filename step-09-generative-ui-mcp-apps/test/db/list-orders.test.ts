import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { runMigrations } from "../../scripts/migrate";
import { seedCompany } from "../../scripts/seed-company";
import { listOrders } from "../../src/sql";
import { createEphemeralBranch, deleteEphemeralBranch, type EphemeralBranch } from "./neon-branch";

const DEMO_ORG_ID = "11111111-1111-1111-1111-111111111111";
const OTHER_ORG_ID = "33333333-3333-3333-3333-333333333333";

let branch: EphemeralBranch;
let client: Client;

beforeAll(async () => {
  branch = await createEphemeralBranch();
  await runMigrations(branch.databaseUrl);
  await seedCompany(branch.databaseUrl, OTHER_ORG_ID);
  client = new Client({ connectionString: branch.databaseUrl });
  client.on("error", (error) => console.error("pg Client error in test helper:", error));
  await client.connect();
}, 60_000);

afterAll(async () => {
  await client?.end();
  if (branch) await deleteEphemeralBranch(branch.branchId);
});

describe("listOrders: keyset pagination", () => {
  it("walking every page, with no filter, covers all 128 orders exactly once, newest first", async () => {
    const seen: number[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await listOrders(client, DEMO_ORG_ID, {}, cursor, 10);
      seen.push(...result.orders.map((o) => o.orderId));
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }

    expect(seen.length).toBe(128);
    expect(new Set(seen).size).toBe(128); // no order repeated across pages

    const dates = (await listOrders(client, DEMO_ORG_ID, {}, undefined, 128)).orders.map((o) => o.orderDate);
    const sortedDesc = [...dates].sort().reverse();
    expect(dates).toEqual(sortedDesc);
  });

  it("the last page has no nextCursor", async () => {
    let cursor: string | undefined;
    let last;
    for (let page = 0; page < 20; page++) {
      last = await listOrders(client, DEMO_ORG_ID, {}, cursor, 10);
      if (!last.nextCursor) break;
      cursor = last.nextCursor;
    }
    expect(last?.nextCursor).toBeNull();
  });

  it("rejects a garbage cursor with a clear error, not a crash or silently-wrong page", async () => {
    await expect(listOrders(client, DEMO_ORG_ID, {}, "not-a-real-cursor", 10)).rejects.toThrow(/cursor/i);
  });
});

describe("listOrders: filters", () => {
  it("dateFrom/dateTo narrows to orders in range", async () => {
    const all = await listOrders(client, DEMO_ORG_ID, {}, undefined, 128);
    const someDate = all.orders[Math.floor(all.orders.length / 2)].orderDate;

    const narrowed = await listOrders(client, DEMO_ORG_ID, { dateFrom: someDate, dateTo: someDate }, undefined, 128);
    expect(narrowed.orders.length).toBeGreaterThan(0);
    for (const order of narrowed.orders) expect(order.orderDate).toBe(someDate);
  });

  it("customerId returns only that customer's orders", async () => {
    const { rows } = await client.query<{ customer_id: number }>(
      "select customer_id from orders where org_id = $1 limit 1",
      [DEMO_ORG_ID],
    );
    const customerId = rows[0].customer_id;

    const result = await listOrders(client, DEMO_ORG_ID, { customerId }, undefined, 128);
    const { rows: expectedCount } = await client.query<{ count: number }>(
      "select count(*)::int as count from orders where org_id = $1 and customer_id = $2",
      [DEMO_ORG_ID, customerId],
    );
    expect(result.orders.length).toBe(expectedCount[0].count);
    expect(result.orders.length).toBeGreaterThan(0);
  });

  it("productId returns only orders that include that product", async () => {
    const { rows } = await client.query<{ product_id: number }>(
      "select product_id from order_items where org_id = $1 limit 1",
      [DEMO_ORG_ID],
    );
    const productId = rows[0].product_id;

    const result = await listOrders(client, DEMO_ORG_ID, { productId }, undefined, 128);
    const { rows: expectedCount } = await client.query<{ count: number }>(
      `select count(distinct order_id)::int as count from order_items where org_id = $1 and product_id = $2`,
      [DEMO_ORG_ID, productId],
    );
    expect(result.orders.length).toBe(expectedCount[0].count);
    expect(result.orders.length).toBeGreaterThan(0);
  });
});

describe("listOrders: cross-tenant isolation", () => {
  const EXTRA_ORDER_ID = 9999;
  const EXTRA_CUSTOMER_NAME = "Org C Exclusive Customer";

  beforeAll(async () => {
    // seed-company.ts copies the demo company's data under OTHER_ORG_ID
    // with the SAME local order_ids (1-128) -- by design (the same way
    // customer_id/product_id are reused), so comparing order_id sets
    // between the two companies proves nothing. One order id outside that
    // range, under a customer name that exists only for OTHER_ORG_ID, is
    // what actually distinguishes "this company's data" from "the other
    // company's data" here.
    await client.query(
      "insert into customers (org_id, customer_id, name, email, city) values ($1, 999, $2, 'exclusive@example.com', 'Nowhere')",
      [OTHER_ORG_ID, EXTRA_CUSTOMER_NAME],
    );
    await client.query(
      "insert into orders (org_id, order_id, customer_id, order_date) values ($1, $2, 999, '2026-01-01')",
      [OTHER_ORG_ID, EXTRA_ORDER_ID],
    );
    await client.query(
      "insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, 1, 1, 10.00)",
      [OTHER_ORG_ID, EXTRA_ORDER_ID],
    );
  });

  it("never returns another company's exclusive order, and the other company's listing does", async () => {
    const demo = await listOrders(client, DEMO_ORG_ID, {}, undefined, 200);
    const other = await listOrders(client, OTHER_ORG_ID, {}, undefined, 200);

    expect(demo.orders.some((o) => o.orderId === EXTRA_ORDER_ID)).toBe(false);
    expect(demo.orders.some((o) => o.customerName === EXTRA_CUSTOMER_NAME)).toBe(false);
    expect(other.orders.some((o) => o.orderId === EXTRA_ORDER_ID && o.customerName === EXTRA_CUSTOMER_NAME)).toBe(true);

    // Same count as demo's 128, plus exactly the one extra order -- a
    // query missing its org_id filter would instead show the same,
    // doubled-up total for both companies alike.
    expect(demo.orders.length).toBe(128);
    expect(other.orders.length).toBe(129);
  });

  it("customerId filter for the demo company's own id never pulls in the other company's exclusive order", async () => {
    const { rows } = await client.query<{ customer_id: number }>(
      "select customer_id from orders where org_id = $1 limit 1",
      [DEMO_ORG_ID],
    );
    const result = await listOrders(client, DEMO_ORG_ID, { customerId: rows[0].customer_id }, undefined, 200);
    expect(result.orders.some((o) => o.orderId === EXTRA_ORDER_ID)).toBe(false);
  });
});
