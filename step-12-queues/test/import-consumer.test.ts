import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db";
import {
  checkRowValues,
  defaultImportConsumerDeps,
  handleDeadLetterBatch,
  handleImportBatch,
  isRowDataError,
  processImportMessage,
  retryDelaySeconds,
  type ImportConsumerDeps,
} from "../src/import-consumer";
import { IMPORT_HEADER, ORDER_IMPORTS_DLQ, ORDER_IMPORTS_QUEUE, type ImportMessage } from "../src/imports";
import { createOrder, markImportFailed } from "../src/sql";
import type { TenantContext } from "../src/tenant";
import { callTool, createSecondTestAccount, type TestAccount } from "./helpers";

// The order-imports consumer and its dead-letter consumer, against the real
// tables on the step-12 branch. Each test signs up a brand-new company and
// never deletes what it imports: import_rows points at the orders it made,
// and the connector role may not delete import_rows. So no test here uses
// the fixed test companies that test/tenancy/world.ts empties.

const PRICE = "2.50";

interface Company {
  account: TestAccount;
  ctx: TenantContext;
  email: string;
  product: string;
}

/** A fresh company whose admin is the caller, with one customer and one product. */
async function newCompany(): Promise<Company> {
  const account = await createSecondTestAccount();
  const ctx: TenantContext = { orgId: account.orgId, userId: account.userId, role: "admin", tier: "shared", databaseBinding: null };
  const email = `buyer-${crypto.randomUUID()}@example.com`;
  const product = "Import Test Stapler";
  await forTenant(ctx, async (client) => {
    await client.query("insert into categories (org_id, category_id, name) values ($1, 1, 'Import test category')", [ctx.orgId]);
    await client.query("insert into products (org_id, product_id, category_id, name, price) values ($1, 1, 1, $2, $3)", [
      ctx.orgId,
      product,
      PRICE,
    ]);
    await client.query("insert into customers (org_id, customer_id, name, email, city) values ($1, 1, 'Import Test Customer', $2, 'Lahore')", [
      ctx.orgId,
      email,
    ]);
  });
  return { account, ctx, email, product };
}

/** Starts an import through the real tool and returns the messages it would have queued. */
async function startImport(company: Company, rows: string[]): Promise<{ importId: string; messages: ImportMessage[] }> {
  const messages: ImportMessage[] = [];
  const spy = vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
    for (const request of batch) messages.push(request.body as ImportMessage);
    return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } } as QueueSendBatchResponse;
  });
  const result = await callTool("bulk_import_orders", { csv: [IMPORT_HEADER.join(","), ...rows].join("\n") }, company.account.token);
  spy.mockRestore();
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return { importId: (result.structuredContent as { importId: string }).importId, messages };
}

/** The same message, cut down to some of its rows, to act like a later message of the same import. */
function withRows(message: ImportMessage, rowNumbers: number[]): ImportMessage {
  return { ...message, rows: message.rows.filter((row) => rowNumbers.includes(row.rowNumber)) };
}

/** A batch the way the queue delivers it, recording what the consumer acks and retries. */
function fakeBatch(queue: string, bodies: unknown[], attempts = 1) {
  const acked: string[] = [];
  const retried: Array<{ id: string; delaySeconds?: number }> = [];
  const messages = bodies.map((body, index) => ({
    id: `msg-${index}`,
    timestamp: new Date(),
    body,
    attempts,
    ack: () => acked.push(`msg-${index}`),
    retry: (options?: QueueRetryOptions) => retried.push({ id: `msg-${index}`, delaySeconds: options?.delaySeconds }),
  }));
  const batch = { queue, messages, ackAll: () => undefined, retryAll: () => undefined } as unknown as MessageBatch<unknown>;
  return { batch, acked, retried };
}

async function deliver(messages: ImportMessage[], deps?: ImportConsumerDeps) {
  const delivery = fakeBatch(ORDER_IMPORTS_QUEUE, messages);
  await handleImportBatch(delivery.batch, deps);
  return delivery;
}

async function deliverDeadLetter(messages: ImportMessage[]) {
  const delivery = fakeBatch(ORDER_IMPORTS_DLQ, messages);
  await handleDeadLetterBatch(delivery.batch);
  return delivery;
}

interface ImportState {
  status: string;
  reason: string | null;
  finished: boolean;
  rows: Array<{ row: number; status: string; orderId: number | null; error: string | null }>;
  orders: number;
}

async function stateOf(company: Company, importId: string): Promise<ImportState> {
  return forTenant(company.ctx, async (client) => {
    const record = await client.query<{ status: string; reason: string | null; finished_at: Date | null }>(
      "select status, reason, finished_at from imports where org_id = $1 and import_id = $2",
      [company.ctx.orgId, importId],
    );
    const rows = await client.query<{ row_number: number; status: string; order_id: number | null; error: string | null }>(
      "select row_number, status, order_id, error from import_rows where org_id = $1 and import_id = $2 order by row_number",
      [company.ctx.orgId, importId],
    );
    const orders = await client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [company.ctx.orgId]);
    return {
      status: record.rows[0].status,
      reason: record.rows[0].reason,
      finished: record.rows[0].finished_at !== null,
      rows: rows.rows.map((r) => ({ row: r.row_number, status: r.status, orderId: r.order_id, error: r.error })),
      orders: orders.rows[0].n,
    };
  });
}

async function removeFromCompany(company: Company): Promise<void> {
  await env.AUTH_DB.prepare("delete from member where userId = ? and organizationId = ?").bind(company.ctx.userId, company.ctx.orgId).run();
}

async function demote(company: Company): Promise<void> {
  await env.AUTH_DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?")
    .bind(company.ctx.userId, company.ctx.orgId)
    .run();
}

/** An error the way pg reports a database error: a message and an SQLSTATE code. */
function pgError(code: string): Error {
  return Object.assign(new Error(`simulated database error ${code}`), { code });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the consumer's rules, without the database", () => {
  it("fails a row only for data and constraint errors (SQLSTATE classes 22 and 23)", () => {
    for (const code of ["22003", "22007", "23505", "23503", "23514"]) expect(isRowDataError(pgError(code)), code).toBe(true);
    for (const code of ["08006", "40001", "42501", "57P01", "XX000"]) expect(isRowDataError(pgError(code)), code).toBe(false);
    expect(isRowDataError(new Error("no code"))).toBe(false);
  });

  it("waits 30 seconds more on each retry, up to the queue's 24-hour limit", () => {
    expect([1, 2, 3].map(retryDelaySeconds)).toEqual([30, 60, 90]);
    expect(retryDelaySeconds(10_000)).toBe(86_400);
  });

  it("checks each row's values and says what to fix", () => {
    const row = { rowNumber: 2, orderDate: "2026-12-01", customerEmail: "a@example.com", productName: "Stapler", quantity: "3" };
    expect(checkRowValues(row)).toMatchObject({ ok: true, quantity: 3 });
    expect(checkRowValues({ ...row, orderDate: "2026-02-30" })).toMatchObject({ ok: false, reason: expect.stringContaining("not a real date") });
    for (const quantity of ["abc", "3.5", "0", "10001", "-1"]) {
      expect(checkRowValues({ ...row, quantity }), quantity).toMatchObject({ ok: false, reason: expect.stringContaining("whole number from 1 to 10000") });
    }
    expect(checkRowValues({ ...row, customerEmail: "" })).toMatchObject({ ok: false, reason: "customer_email is empty." });
  });
});

describe("the order-imports consumer", () => {
  it("imports the valid rows, fails each bad row with a reason, and finishes the import", async () => {
    const company = await newCompany();
    const { importId, messages } = await startImport(company, [
      `2026-12-01,${company.email},${company.product},3`,
      `2026-12-02,${company.email},${company.product},abc`,
      `2026-02-30,${company.email},${company.product},1`,
      `2026-12-03,nobody@example.com,${company.product},1`,
      `2026-12-04,${company.email},No Such Product,1`,
      `2026-12-05,${company.email.toUpperCase()},${company.product},2`,
    ]);
    const { acked, retried } = await deliver(messages);
    expect(acked).toEqual(["msg-0"]);
    expect(retried).toEqual([]);

    const state = await stateOf(company, importId);
    expect(state).toMatchObject({ status: "done", finished: true, orders: 2 });
    expect(state.rows.map((r) => [r.row, r.status])).toEqual([
      [2, "done"],
      [3, "failed"],
      [4, "failed"],
      [5, "failed"],
      [6, "failed"],
      [7, "done"],
    ]);
    expect(state.rows[1].error).toMatch(/quantity "abc" must be a whole number/);
    expect(state.rows[2].error).toMatch(/not a real date/);
    expect(state.rows[3].error).toMatch(/No customer with the email "nobody@example.com"/);
    expect(state.rows[4].error).toMatch(/No product named exactly "No Such Product"/);

    // The order is the company's own, at today's catalog price.
    const items = await forTenant(company.ctx, async (client) =>
      (
        await client.query<{ quantity: number; unit_price: string }>(
          "select quantity, unit_price::text from order_items where org_id = $1 and order_id = $2",
          [company.ctx.orgId, state.rows[0].orderId],
        )
      ).rows,
    );
    expect(items).toEqual([{ quantity: 3, unit_price: PRICE }]);
  });

  it("a redelivered message, and two deliveries at once, create each order only once", async () => {
    const company = await newCompany();
    const { importId, messages } = await startImport(company, [
      `2026-12-01,${company.email},${company.product},1`,
      `2026-12-02,${company.email},${company.product},2`,
    ]);
    await Promise.all([deliver(messages), deliver(messages)]);
    await deliver(messages);
    const state = await stateOf(company, importId);
    expect(state).toMatchObject({ status: "done", orders: 2 });
    expect(state.rows.map((r) => r.status)).toEqual(["done", "done"]);
  });

  it("a data or constraint error on one row fails only that row, and the others are saved", async () => {
    const company = await newCompany();
    const { importId, messages } = await startImport(company, [
      `2026-12-01,${company.email},${company.product},1`,
      `2026-12-02,${company.email},${company.product},7`,
      `2026-12-03,${company.email},${company.product},2`,
    ]);
    const deps: ImportConsumerDeps = {
      ...defaultImportConsumerDeps(),
      createOrder: async (client, orgId, input) => {
        if (input.items[0].quantity === 7) throw pgError("23514");
        return createOrder(client, orgId, input);
      },
    };
    const { acked } = await deliver(messages, deps);
    expect(acked).toEqual(["msg-0"]);
    const state = await stateOf(company, importId);
    expect(state).toMatchObject({ status: "done", orders: 2 });
    expect(state.rows.map((r) => r.status)).toEqual(["done", "failed", "done"]);
    expect(state.rows[1].error).toMatch(/SQLSTATE 23514/);
  });

  it("a temporary error rolls back the whole message and retries it; the next delivery finishes it", async () => {
    const company = await newCompany();
    const { importId, messages } = await startImport(company, [
      `2026-12-01,${company.email},${company.product},1`,
      `2026-12-02,${company.email},${company.product},2`,
    ]);
    let calls = 0;
    const flaky: ImportConsumerDeps = {
      ...defaultImportConsumerDeps(),
      createOrder: async (client, orgId, input) => {
        calls += 1;
        if (calls === 2) throw pgError("08006"); // the connection dropped on the second row
        return createOrder(client, orgId, input);
      },
    };
    const first = await deliver(messages, flaky);
    expect(first.acked).toEqual([]);
    expect(first.retried).toEqual([{ id: "msg-0", delaySeconds: 30 }]);
    // Nothing from that delivery was kept, not even the first row's order.
    expect(await stateOf(company, importId)).toMatchObject({ status: "queued", rows: [], orders: 0 });

    const second = await deliver(messages);
    expect(second.acked).toEqual(["msg-0"]);
    expect(await stateOf(company, importId)).toMatchObject({ status: "done", orders: 2 });
  });

  it("the user is removed after the first message: the next one is refused, with a reason, and writes nothing", async () => {
    const company = await newCompany();
    const { importId, messages } = await startImport(company, [
      `2026-12-01,${company.email},${company.product},1`,
      `2026-12-02,${company.email},${company.product},2`,
    ]);
    await deliver([withRows(messages[0], [2])]);
    await removeFromCompany(company);
    const { acked } = await deliver([withRows(messages[0], [3])]);
    expect(acked).toEqual(["msg-0"]);

    const state = await stateOf(company, importId);
    expect(state).toMatchObject({ status: "refused", finished: true, orders: 1 });
    expect(state.reason).toMatch(/Stopped before row 3: the user who started this import is no longer a member/);
    expect(state.rows.map((r) => r.row)).toEqual([2]);
  });

  it("the admin is demoted after the first message: the next one is refused, with a reason, and writes nothing", async () => {
    const company = await newCompany();
    const { importId, messages } = await startImport(company, [
      `2026-12-01,${company.email},${company.product},1`,
      `2026-12-02,${company.email},${company.product},2`,
    ]);
    await deliver([withRows(messages[0], [2])]);
    await demote(company);
    await deliver([withRows(messages[0], [3])]);

    const state = await stateOf(company, importId);
    expect(state).toMatchObject({ status: "refused", orders: 1 });
    expect(state.reason).toMatch(/no longer an admin \(their role is now "member"\)/);
    expect(state.rows.map((r) => r.row)).toEqual([2]);
  });

  it("a refusal never overwrites a finished import", async () => {
    const company = await newCompany();
    const { importId, messages } = await startImport(company, [`2026-12-01,${company.email},${company.product},1`]);
    await deliver(messages);
    await demote(company);
    expect(await processImportMessage(messages[0], defaultImportConsumerDeps())).toEqual({ kind: "refused", changed: false });
    expect(await stateOf(company, importId)).toMatchObject({ status: "done", reason: null, orders: 1 });
  });

  it("a message for an import that is already failed is acknowledged and writes nothing, on both queues", async () => {
    const company = await newCompany();
    const { importId, messages } = await startImport(company, [`2026-12-01,${company.email},${company.product},1`]);
    await forTenant(company.ctx, (client) => markImportFailed(client, company.ctx.orgId, importId, "Test: marked failed."));

    const main = await deliver(messages);
    const dead = await deliverDeadLetter(messages);
    expect(main.acked).toEqual(["msg-0"]);
    expect(dead.acked).toEqual(["msg-0"]);
    expect(await stateOf(company, importId)).toMatchObject({ status: "failed", rows: [], orders: 0 });
  });

  it("a message naming another company, or with a body that isn't an import, writes nothing", async () => {
    const owner = await newCompany();
    const other = await newCompany();
    const { importId, messages } = await startImport(owner, [`2026-12-01,${owner.email},${owner.product},1`]);

    // The other company's admin, pointed at the owner's import ID.
    const foreign: ImportMessage = { ...messages[0], envelope: { ...messages[0].envelope, orgId: other.ctx.orgId, userId: other.ctx.userId } };
    expect(await processImportMessage(foreign, defaultImportConsumerDeps())).toEqual({ kind: "not-this-company" });
    const { acked } = await deliver([{ hello: "not an import" } as unknown as ImportMessage]);
    expect(acked).toEqual(["msg-0"]);

    expect(await stateOf(owner, importId)).toMatchObject({ status: "queued", rows: [], orders: 0 });
    expect(await stateOf(other, importId).catch(() => "no such import")).toBe("no such import");
  });
});

describe("the dead-letter consumer", () => {
  it("marks the rows still missing as failed, keeps the done rows, and finishes the import", async () => {
    const company = await newCompany();
    const { importId, messages } = await startImport(company, [
      `2026-12-01,${company.email},${company.product},1`,
      `2026-12-02,${company.email},${company.product},2`,
      `2026-12-03,${company.email},${company.product},3`,
    ]);
    await deliver([withRows(messages[0], [2])]);
    // The message holding rows 3 and 4 ran out of retries, and so did a
    // late copy of the one holding row 2.
    const { acked } = await deliverDeadLetter([withRows(messages[0], [3, 4]), withRows(messages[0], [2])]);
    expect(acked).toEqual(["msg-0", "msg-1"]);

    const state = await stateOf(company, importId);
    expect(state).toMatchObject({ status: "done", finished: true, orders: 1 });
    expect(state.rows.map((r) => [r.row, r.status])).toEqual([
      [2, "done"],
      [3, "failed"],
      [4, "failed"],
    ]);
    expect(state.rows[1].error).toMatch(/Gave up after 3 retries/);
  });

  it("run together with a main-queue message of the same import, the import finishes once with every row counted", async () => {
    const company = await newCompany();
    const { importId, messages } = await startImport(company, [
      `2026-12-01,${company.email},${company.product},1`,
      `2026-12-02,${company.email},${company.product},2`,
    ]);
    await Promise.all([deliver([withRows(messages[0], [2])]), deliverDeadLetter([withRows(messages[0], [3])])]);
    const state = await stateOf(company, importId);
    expect(state).toMatchObject({ status: "done", finished: true, orders: 1 });
    expect(state.rows.map((r) => [r.row, r.status])).toEqual([
      [2, "done"],
      [3, "failed"],
    ]);
  });
});
