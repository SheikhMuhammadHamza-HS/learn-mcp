import type { Client } from "pg";
import { env } from "cloudflare:workers";
import { forTenant, lookupTenantRoute } from "./db";
import { ORDER_IMPORTS_MAX_RETRIES, importMessageSchema, type ImportMessage, type ImportRow } from "./imports";
import {
  OrderValidationError,
  claimImportRow,
  createOrder,
  findCustomerIdByEmail,
  findProductIdByName,
  lockImport,
  recordImportRowFailed,
  refuseImport,
  setImportRowOrder,
  updateImportProgress,
  type CreateOrderInput,
} from "./sql";
import type { TenantContext, TenantRoute } from "./tenant";

// The order-imports queue consumer and its dead-letter consumer (PLAN.md
// section 3). Both run in this same Worker as /mcp, one message at a time
// (max_batch_size 1, max_concurrency 1 in wrangler.jsonc).
//
// Which errors retry the message, and which don't:
//   - Retry: anything temporary or unknown. A lost connection, Hyperdrive or
//     Neon unavailable, the D1 or tenants lookup failing, or an SQL error
//     outside classes 22 and 23 (for example a serialization failure). The
//     message's whole transaction rolls back, so nothing from it is saved,
//     and the next delivery starts clean. After ORDER_IMPORTS_MAX_RETRIES
//     tries it goes to the dead-letter queue.
//   - Don't retry (ack): anything a retry can't fix. A body that isn't an
//     import message, an import that isn't this company's or this user's,
//     an import already refused or failed, a user who is no longer an admin
//     of the company, and a bad row (a bad value, an unknown customer or
//     product, or an SQL data or constraint error, classes 22 and 23). A bad
//     row is recorded as failed with a reason; the other rows go on.

/** What the consumer needs from outside, so tests can replace a part (for example make the database fail). */
export interface ImportConsumerDeps {
  authDb: D1Database;
  lookupRoute: (orgId: string) => Promise<TenantRoute>;
  forTenant: <T>(ctx: TenantContext, fn: (client: Client) => Promise<T>) => Promise<T>;
  createOrder: (client: Client, orgId: string, input: CreateOrderInput) => Promise<{ orderId: number }>;
}

export function defaultImportConsumerDeps(): ImportConsumerDeps {
  return { authDb: env.AUTH_DB, lookupRoute: lookupTenantRoute, forTenant, createOrder };
}

/** How one message ended. Every outcome is acknowledged; only a thrown error retries. */
export type ImportOutcome =
  | { kind: "invalid-body" }
  | { kind: "refused"; changed: boolean }
  | { kind: "not-this-company" }
  | { kind: "stopped"; status: "refused" | "failed" }
  | { kind: "processed"; done: number; failed: number; finished: boolean };

export const MAX_IMPORT_QUANTITY = 10_000;

/** Seconds before a failed message is tried again: 30, 60, 90, ... capped at the queue's 24-hour limit. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(30 * Math.max(1, attempts), 86_400);
}

/**
 * True for a database error about this row's own data: SQLSTATE class 22
 * (data exception, e.g. a value out of range) or 23 (integrity constraint
 * violation, e.g. a check or foreign key failing). Retrying can't fix those,
 * so the row is failed instead. Anything else may be temporary.
 */
export function isRowDataError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^2[23][0-9A-Z]{3}$/.test(code);
}

function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

type CheckedRow =
  | { ok: true; orderDate: string; customerEmail: string; productName: string; quantity: number }
  | { ok: false; reason: string };

/** Checks one row's values. The reasons are shown to the user, so they say what to fix. */
export function checkRowValues(row: ImportRow): CheckedRow {
  if (!isRealDate(row.orderDate)) {
    return { ok: false, reason: `order_date "${row.orderDate}" is not a real date written as YYYY-MM-DD.` };
  }
  if (row.customerEmail.length === 0) return { ok: false, reason: "customer_email is empty." };
  if (row.productName.length === 0) return { ok: false, reason: "product_name is empty." };
  if (!/^\d+$/.test(row.quantity) || Number(row.quantity) < 1 || Number(row.quantity) > MAX_IMPORT_QUANTITY) {
    return { ok: false, reason: `quantity "${row.quantity}" must be a whole number from 1 to ${MAX_IMPORT_QUANTITY}.` };
  }
  return { ok: true, orderDate: row.orderDate, customerEmail: row.customerEmail, productName: row.productName, quantity: Number(row.quantity) };
}

type RowResult = "done" | "failed" | "skipped";

/**
 * Imports one row inside the message's transaction, under its own
 * savepoint, so a data error on this row undoes only this row.
 */
async function importRow(
  client: Client,
  deps: ImportConsumerDeps,
  orgId: string,
  importId: string,
  row: ImportRow,
): Promise<RowResult> {
  // rowNumber is a validated integer (importRowSchema), so it is safe in the name.
  const savepoint = `row_${row.rowNumber}`;
  const fail = async (reason: string): Promise<RowResult> => {
    await recordImportRowFailed(client, orgId, importId, row.rowNumber, reason, { overwriteClaimed: true });
    await client.query(`release savepoint ${savepoint}`);
    return "failed";
  };

  await client.query(`savepoint ${savepoint}`);
  try {
    // Already in import_rows: an earlier delivery handled this row. Skip it,
    // so a retried or duplicated message never makes a second order.
    if (!(await claimImportRow(client, orgId, importId, row.rowNumber))) {
      await client.query(`release savepoint ${savepoint}`);
      return "skipped";
    }

    const checked = checkRowValues(row);
    if (!checked.ok) return await fail(checked.reason);

    const customerId = await findCustomerIdByEmail(client, orgId, checked.customerEmail);
    if (customerId === null) return await fail(`No customer with the email "${checked.customerEmail}" in your company.`);
    const productId = await findProductIdByName(client, orgId, checked.productName);
    if (productId === null) {
      return await fail(`No product named exactly "${checked.productName}" in your company.`);
    }

    // The same code path as create_order: the company's own customer and
    // product, today's catalog price, a new order ID from the sequence.
    const order = await deps.createOrder(client, orgId, {
      customerId,
      orderDate: checked.orderDate,
      items: [{ productId, quantity: checked.quantity }],
    });
    await setImportRowOrder(client, orgId, importId, row.rowNumber, order.orderId);
    await client.query(`release savepoint ${savepoint}`);
    return "done";
  } catch (error) {
    // This row's own data was refused by the database (or its customer or
    // product disappeared in between): undo just this row and record why.
    if (isRowDataError(error) || error instanceof OrderValidationError) {
      await client.query(`rollback to savepoint ${savepoint}`);
      const reason =
        error instanceof OrderValidationError
          ? error.message
          : `The database refused this row's values (SQLSTATE ${(error as { code: string }).code}). Check the row and import it again.`;
      await recordImportRowFailed(client, orgId, importId, row.rowNumber, reason, { overwriteClaimed: false });
      await client.query(`release savepoint ${savepoint}`);
      return "failed";
    }
    // Anything else may be temporary: let the whole message roll back and retry.
    throw error;
  }
}

/** The tenant context for a message's company, with the role the user has right now (or "none"). */
async function contextFor(deps: ImportConsumerDeps, message: ImportMessage, role: string): Promise<TenantContext> {
  const route = await deps.lookupRoute(message.envelope.orgId);
  return { orgId: message.envelope.orgId, userId: message.envelope.userId, role, tier: route.tier, databaseBinding: route.databaseBinding };
}

/**
 * Handles one order-imports message. Returns how it ended (always acked);
 * throws for anything that should be retried.
 */
export async function processImportMessage(body: unknown, deps: ImportConsumerDeps): Promise<ImportOutcome> {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) return { kind: "invalid-body" };
  const message = parsed.data;
  const { orgId, userId } = message.envelope;

  // Authority right now, not when the import started: the user may have
  // been removed or demoted since. Read from the database, never from the
  // message. Only admins may import orders (PLAN.md decision D1).
  const membership = await deps.authDb
    .prepare("select role from member where userId = ? and organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  const ctx = await contextFor(deps, message, membership?.role ?? "none");

  if (!membership || membership.role !== "admin") {
    const firstRow = message.rows[0].rowNumber;
    const reason = !membership
      ? `Stopped before row ${firstRow}: the user who started this import is no longer a member of this company.`
      : `Stopped before row ${firstRow}: the user who started this import is no longer an admin (their role is now "${membership.role}"), and only admins may import orders.`;
    const changed = await deps.forTenant(ctx, (client) => refuseImport(client, orgId, message.importId, userId, reason));
    return { kind: "refused", changed };
  }

  // One transaction and one connection for the whole message, through the
  // tenant router, so row-level security applies on either tier.
  return deps.forTenant(ctx, async (client): Promise<ImportOutcome> => {
    const record = await lockImport(client, orgId, message.importId);
    if (!record || record.createdBy !== userId) return { kind: "not-this-company" };
    // A message still on the queue after its import was stopped adds nothing.
    if (record.status === "refused" || record.status === "failed") return { kind: "stopped", status: record.status };

    for (const row of message.rows) {
      await importRow(client, deps, orgId, message.importId, row);
    }
    const progress = await updateImportProgress(client, orgId, message.importId, record.totalRows);
    return { kind: "processed", ...progress };
  });
}

/**
 * Handles one dead-letter message: a message whose retries ran out. Its rows
 * that never got done are recorded as failed, so the import still finishes.
 * Rows an earlier delivery finished stay as they are. It only writes failure
 * records, never orders, so it needs no admin re-check.
 */
export async function processDeadLetterMessage(body: unknown, deps: ImportConsumerDeps): Promise<ImportOutcome> {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) return { kind: "invalid-body" };
  const message = parsed.data;
  const { orgId, userId } = message.envelope;
  const ctx = await contextFor(deps, message, "dead-letter");
  const reason = `Gave up after ${ORDER_IMPORTS_MAX_RETRIES} retries because of a server or database error; this row was not imported. Import it again.`;

  return deps.forTenant(ctx, async (client): Promise<ImportOutcome> => {
    // The same lock as the main consumer, before counting any rows.
    const record = await lockImport(client, orgId, message.importId);
    if (!record || record.createdBy !== userId) return { kind: "not-this-company" };
    if (record.status === "refused" || record.status === "failed") return { kind: "stopped", status: record.status };

    for (const row of message.rows) {
      await recordImportRowFailed(client, orgId, message.importId, row.rowNumber, reason, { overwriteClaimed: false });
    }
    const progress = await updateImportProgress(client, orgId, message.importId, record.totalRows);
    return { kind: "processed", ...progress };
  });
}

/** Logs a message's outcome without its rows (they hold customer emails). */
function logOutcome(queue: string, message: Message, outcome: ImportOutcome): void {
  const body = message.body as Partial<ImportMessage> | undefined;
  console.log(JSON.stringify({ event: "import_message", queue, messageId: message.id, importId: body?.importId, orgId: body?.envelope?.orgId, outcome }));
}

/** Acks each message that ended, retries each one that threw, so one failure never redelivers the others. */
async function handleEach(
  batch: MessageBatch<unknown>,
  process: (body: unknown) => Promise<ImportOutcome>,
): Promise<void> {
  for (const message of batch.messages) {
    try {
      const outcome = await process(message.body);
      logOutcome(batch.queue, message, outcome);
      message.ack();
    } catch (error) {
      console.error(`import message ${message.id} on ${batch.queue} failed (attempt ${message.attempts}), retrying:`, error);
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

export function handleImportBatch(batch: MessageBatch<unknown>, deps: ImportConsumerDeps = defaultImportConsumerDeps()): Promise<void> {
  return handleEach(batch, (body) => processImportMessage(body, deps));
}

export function handleDeadLetterBatch(batch: MessageBatch<unknown>, deps: ImportConsumerDeps = defaultImportConsumerDeps()): Promise<void> {
  return handleEach(batch, (body) => processDeadLetterMessage(body, deps));
}
