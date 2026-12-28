import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { runMigrations } from "../../scripts/migrate";
import { seedCompany } from "../../scripts/seed-company";
import { createOrder, OrderValidationError, type CreateOrderInput } from "../../src/sql";
import { createEphemeralBranch, deleteEphemeralBranch, type EphemeralBranch } from "./neon-branch";

const DEMO_ORG_ID = "11111111-1111-1111-1111-111111111111";
const OTHER_ORG_ID = "33333333-3333-3333-3333-333333333333";

let branch: EphemeralBranch;
let client: Client;
let demoCustomerId: number;
let demoProductIds: number[];

async function countBusinessRows(orgId: string): Promise<{ orders: number; items: number }> {
  const { rows: orderRows } = await client.query<{ count: number }>("select count(*)::int as count from orders where org_id = $1", [orgId]);
  const { rows: itemRows } = await client.query<{ count: number }>(
    "select count(*)::int as count from order_items where org_id = $1",
    [orgId],
  );
  return { orders: orderRows[0].count, items: itemRows[0].count };
}

/**
 * Mirrors what forTenant does in src/db.ts (which needs env.HYPERDRIVE and
 * so can't run in this plain-Node harness): its own transaction, its own
 * connection, the tenant context set the same way. Used only for the
 * concurrency test below, where each call must be a genuinely independent
 * connection and transaction, not sequential queries on one shared client.
 */
async function createOrderOnOwnConnection(orgId: string, input: CreateOrderInput) {
  const connection = new Client({ connectionString: branch.databaseUrl });
  connection.on("error", (error) => console.error("pg Client error in test helper:", error));
  await connection.connect();
  try {
    await connection.query("begin");
    await connection.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await createOrder(connection, orgId, input);
    await connection.query("commit");
    return result;
  } catch (error) {
    await connection.query("rollback");
    throw error;
  } finally {
    await connection.end();
  }
}

beforeAll(async () => {
  branch = await createEphemeralBranch();
  await runMigrations(branch.databaseUrl);
  await seedCompany(branch.databaseUrl, OTHER_ORG_ID);
  client = new Client({ connectionString: branch.databaseUrl });
  client.on("error", (error) => console.error("pg Client error in test helper:", error));
  await client.connect();

  const { rows: customerRows } = await client.query<{ customer_id: number }>(
    "select customer_id from customers where org_id = $1 order by customer_id limit 1",
    [DEMO_ORG_ID],
  );
  demoCustomerId = customerRows[0].customer_id;
  const { rows: productRows } = await client.query<{ product_id: number }>(
    "select product_id from products where org_id = $1 order by product_id limit 2",
    [DEMO_ORG_ID],
  );
  demoProductIds = productRows.map((row) => row.product_id);

  // Exclusive to OTHER_ORG_ID -- not present under DEMO_ORG_ID's own ids
  // at all, so using them against DEMO_ORG_ID actually proves cross-tenant
  // isolation, rather than just happening to hit the same local id that
  // seed-company.ts's id-sharing design would also give DEMO_ORG_ID.
  await client.query(
    "insert into customers (org_id, customer_id, name, email, city) values ($1, 999, 'Org C Exclusive Customer', 'exclusive@example.com', 'Nowhere')",
    [OTHER_ORG_ID],
  );
  await client.query(
    "insert into products (org_id, product_id, category_id, name, price) values ($1, 999, 1, 'Org C Exclusive Product', 50.00)",
    [OTHER_ORG_ID],
  );
}, 60_000);

afterAll(async () => {
  await client?.end();
  if (branch) await deleteEphemeralBranch(branch.branchId);
});

describe("createOrder: success", () => {
  it("creates an order whose total matches the products' current prices, and writes exactly those rows", async () => {
    const { rows: priceRows } = await client.query<{ product_id: number; price: string }>(
      "select product_id, price from products where org_id = $1 and product_id = any($2::int[])",
      [DEMO_ORG_ID, demoProductIds],
    );
    const priceByProduct = new Map(priceRows.map((row) => [row.product_id, Number(row.price)]));
    const items = demoProductIds.map((productId) => ({ productId, quantity: 2 }));
    const expectedTotal = items.reduce((sum, item) => sum + (priceByProduct.get(item.productId) ?? 0) * item.quantity, 0);

    const result = await createOrder(client, DEMO_ORG_ID, { customerId: demoCustomerId, orderDate: "2026-03-15", items });

    expect(result.itemCount).toBe(demoProductIds.length);
    expect(Number(result.total)).toBeCloseTo(expectedTotal, 2);

    const { rows: orderRows } = await client.query(
      "select customer_id, order_date::text as order_date from orders where org_id = $1 and order_id = $2",
      [DEMO_ORG_ID, result.orderId],
    );
    expect(orderRows).toEqual([{ customer_id: demoCustomerId, order_date: "2026-03-15" }]);

    const { rows: itemRows } = await client.query<{ count: number }>(
      "select count(*)::int as count from order_items where org_id = $1 and order_id = $2",
      [DEMO_ORG_ID, result.orderId],
    );
    expect(itemRows[0].count).toBe(demoProductIds.length);
  });

  it("uses the order id sequence, never a seeded demo id", async () => {
    const result = await createOrder(client, DEMO_ORG_ID, {
      customerId: demoCustomerId,
      orderDate: "2026-03-16",
      items: [{ productId: demoProductIds[0], quantity: 1 }],
    });
    // Migration 0005 starts orders_order_id_seq at 1_000_000, far above the
    // seeded demo data's own ids (~1-128).
    expect(result.orderId).toBeGreaterThanOrEqual(1_000_000);
  });

  it("merges a repeated productId into one line with the combined quantity", async () => {
    const productId = demoProductIds[0];
    const { rows: priceRows } = await client.query<{ price: string }>(
      "select price from products where org_id = $1 and product_id = $2",
      [DEMO_ORG_ID, productId],
    );
    const price = Number(priceRows[0].price);

    const result = await createOrder(client, DEMO_ORG_ID, {
      customerId: demoCustomerId,
      orderDate: "2026-03-17",
      items: [
        { productId, quantity: 2 },
        { productId, quantity: 3 },
      ],
    });

    expect(result.itemCount).toBe(1);
    expect(Number(result.total)).toBeCloseTo(price * 5, 2);

    const { rows: itemRows } = await client.query<{ quantity: number }>(
      "select quantity from order_items where org_id = $1 and order_id = $2 and product_id = $3",
      [DEMO_ORG_ID, result.orderId, productId],
    );
    expect(itemRows).toEqual([{ quantity: 5 }]);
  });
});

/** Runs fn, returns the error it threw (never the happy-path result), so a
 * test can check both the message and the error's own type in one place. */
async function catchError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected fn to throw, but it resolved.");
}

describe("createOrder: invalid input throws OrderValidationError and writes nothing", () => {
  it("rejects an unknown customer, and leaves orders/order_items untouched", async () => {
    const before = await countBusinessRows(DEMO_ORG_ID);

    const error = await catchError(() =>
      createOrder(client, DEMO_ORG_ID, {
        customerId: 999_999,
        orderDate: "2026-03-18",
        items: [{ productId: demoProductIds[0], quantity: 1 }],
      }),
    );

    expect(error).toBeInstanceOf(OrderValidationError);
    expect((error as Error).message).toMatch(/customer/i);
    expect(await countBusinessRows(DEMO_ORG_ID)).toEqual(before);
  });

  it("rejects an unknown product even when another item in the same call is valid, and writes neither", async () => {
    const before = await countBusinessRows(DEMO_ORG_ID);

    const error = await catchError(() =>
      createOrder(client, DEMO_ORG_ID, {
        customerId: demoCustomerId,
        orderDate: "2026-03-19",
        items: [
          { productId: demoProductIds[0], quantity: 1 }, // valid
          { productId: 999_999, quantity: 1 }, // invalid
        ],
      }),
    );

    expect(error).toBeInstanceOf(OrderValidationError);
    expect((error as Error).message).toMatch(/product/i);
    expect(await countBusinessRows(DEMO_ORG_ID)).toEqual(before);
  });

  it("rejects a customer that exists only in another company", async () => {
    const error = await catchError(() =>
      createOrder(client, DEMO_ORG_ID, {
        customerId: 999, // only exists under OTHER_ORG_ID
        orderDate: "2026-03-20",
        items: [{ productId: demoProductIds[0], quantity: 1 }],
      }),
    );
    expect(error).toBeInstanceOf(OrderValidationError);
    expect((error as Error).message).toMatch(/customer/i);
  });

  it("rejects a product that exists only in another company", async () => {
    const error = await catchError(() =>
      createOrder(client, DEMO_ORG_ID, {
        customerId: demoCustomerId,
        orderDate: "2026-03-20",
        items: [{ productId: 999, quantity: 1 }], // only exists under OTHER_ORG_ID
      }),
    );
    expect(error).toBeInstanceOf(OrderValidationError);
    expect((error as Error).message).toMatch(/product/i);
  });
});

describe("createOrder: total is exact, not a JavaScript float sum", () => {
  it("0.10 + 0.20 totals exactly 0.30, not 0.30000000000000004", async () => {
    const { rows: categoryRows } = await client.query<{ category_id: number }>(
      "select category_id from categories where org_id = $1 order by category_id limit 1",
      [DEMO_ORG_ID],
    );
    const categoryId = categoryRows[0].category_id;

    // Two products priced so their line totals are the classic IEEE 754
    // double failure case: 0.10 + 0.20 !== 0.30 in plain JS floats.
    await client.query(
      "insert into products (org_id, product_id, category_id, name, price) values ($1, 9001, $2, 'Float Test Dime', 0.10), ($1, 9002, $2, 'Float Test Fifth', 0.20)",
      [DEMO_ORG_ID, categoryId],
    );

    const result = await createOrder(client, DEMO_ORG_ID, {
      customerId: demoCustomerId,
      orderDate: "2026-03-22",
      items: [
        { productId: 9001, quantity: 1 },
        { productId: 9002, quantity: 1 },
      ],
    });

    expect(result.total).toBe("0.30");
  });
});

describe("createOrder: concurrency", () => {
  it(
    "20 concurrent create_order calls for the same company all succeed with distinct order ids and correct final counts",
    async () => {
      const before = await countBusinessRows(DEMO_ORG_ID);
      const CONCURRENCY = 20;

      const results = await Promise.all(
        Array.from({ length: CONCURRENCY }, () =>
          createOrderOnOwnConnection(DEMO_ORG_ID, {
            customerId: demoCustomerId,
            orderDate: "2026-03-21",
            items: [{ productId: demoProductIds[0], quantity: 1 }],
          }),
        ),
      );

      const orderIds = results.map((result) => result.orderId);
      expect(new Set(orderIds).size).toBe(CONCURRENCY);

      const after = await countBusinessRows(DEMO_ORG_ID);
      expect(after.orders - before.orders).toBe(CONCURRENCY);
      expect(after.items - before.items).toBe(CONCURRENCY);
    },
    60_000,
  );
});
