import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { runMigrations } from "../../scripts/migrate";
import { createOrderOnce, OrderValidationError, reserveOrderId, type CreateOrderInput } from "../../src/sql";
import { createEphemeralBranch, deleteEphemeralBranch, type EphemeralBranch } from "./neon-branch";

// submit_draft's idempotent write, against real Postgres on a throwaway
// Neon branch (created and deleted by this file, never step-10 itself).

const DEMO_ORG_ID = "11111111-1111-1111-1111-111111111111";

let branch: EphemeralBranch;
let client: Client;
let input: CreateOrderInput;

/** Its own connection and transaction, the way forTenant runs one tool call. */
async function onOwnConnection<T>(fn: (connection: Client) => Promise<T>): Promise<T> {
  const connection = new Client({ connectionString: branch.databaseUrl });
  connection.on("error", (error) => console.error("pg Client error in test helper:", error));
  await connection.connect();
  try {
    await connection.query("begin");
    await connection.query("select set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);
    const result = await fn(connection);
    await connection.query("commit");
    return result;
  } catch (error) {
    await connection.query("rollback");
    throw error;
  } finally {
    await connection.end();
  }
}

async function countFor(orderId: number): Promise<{ orders: number; items: number }> {
  const { rows: orders } = await client.query<{ count: number }>(
    "select count(*)::int as count from orders where org_id = $1 and order_id = $2",
    [DEMO_ORG_ID, orderId],
  );
  const { rows: items } = await client.query<{ count: number }>(
    "select count(*)::int as count from order_items where org_id = $1 and order_id = $2",
    [DEMO_ORG_ID, orderId],
  );
  return { orders: orders[0].count, items: items[0].count };
}

beforeAll(async () => {
  branch = await createEphemeralBranch();
  await runMigrations(branch.databaseUrl);
  client = new Client({ connectionString: branch.databaseUrl });
  client.on("error", (error) => console.error("pg Client error in test helper:", error));
  await client.connect();
  const { rows: customers } = await client.query<{ customer_id: number }>(
    "select customer_id from customers where org_id = $1 order by customer_id limit 1",
    [DEMO_ORG_ID],
  );
  const { rows: products } = await client.query<{ product_id: number }>(
    "select product_id from products where org_id = $1 order by product_id limit 2",
    [DEMO_ORG_ID],
  );
  input = {
    customerId: customers[0].customer_id,
    orderDate: "2026-12-28",
    items: products.map((row) => ({ productId: row.product_id, quantity: 2 })),
  };
});

afterAll(async () => {
  await client?.end();
  if (branch) await deleteEphemeralBranch(branch.branchId);
});

describe("createOrderOnce", () => {
  it("a retry with the same reserved ID returns the saved order and writes nothing new", async () => {
    const orderId = await onOwnConnection((connection) => reserveOrderId(connection));
    const first = await onOwnConnection((connection) => createOrderOnce(connection, DEMO_ORG_ID, orderId, input));
    const retry = await onOwnConnection((connection) => createOrderOnce(connection, DEMO_ORG_ID, orderId, input));
    expect(first.alreadyExisted).toBe(false);
    expect(retry.alreadyExisted).toBe(true);
    expect(retry.order).toEqual(first.order);
    expect(await countFor(orderId)).toEqual({ orders: 1, items: input.items.length });
  });

  it("two submits at once with the same reserved ID save one order", async () => {
    const orderId = await onOwnConnection((connection) => reserveOrderId(connection));
    const results = await Promise.all([
      onOwnConnection((connection) => createOrderOnce(connection, DEMO_ORG_ID, orderId, input)),
      onOwnConnection((connection) => createOrderOnce(connection, DEMO_ORG_ID, orderId, input)),
    ]);
    expect(results.filter((result) => !result.alreadyExisted)).toHaveLength(1);
    expect(results[0].order).toEqual(results[1].order);
    expect(await countFor(orderId)).toEqual({ orders: 1, items: input.items.length });
  });

  it("an unknown customer fails validation and writes nothing under the reserved ID", async () => {
    const orderId = await onOwnConnection((connection) => reserveOrderId(connection));
    let error: unknown;
    try {
      await onOwnConnection((connection) =>
        createOrderOnce(connection, DEMO_ORG_ID, orderId, { ...input, customerId: 987654 }),
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(OrderValidationError);
    expect(await countFor(orderId)).toEqual({ orders: 0, items: 0 });
  });
});
