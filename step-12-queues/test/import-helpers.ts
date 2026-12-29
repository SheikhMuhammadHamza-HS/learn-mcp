import { env } from "cloudflare:workers";
import { expect, vi } from "vitest";
import { forTenant } from "../src/db";
import { handleDeadLetterBatch, handleImportBatch, type ImportConsumerDeps } from "../src/import-consumer";
import { IMPORT_HEADER, ORDER_IMPORTS_DLQ, ORDER_IMPORTS_QUEUE, type ImportMessage } from "../src/imports";
import type { TenantContext } from "../src/tenant";
import { callTool, createSecondTestAccount, type TestAccount } from "./helpers";

// Shared by the bulk import tests. Each company is a brand-new sign-up that
// is never cleaned up: import_rows points at the orders an import made, and
// the connector role may not delete import_rows. So these helpers never use
// the fixed test companies that test/tenancy/world.ts empties.

export const PRICE = "2.50";

export interface Company {
  account: TestAccount;
  ctx: TenantContext;
  email: string;
  product: string;
}

/** A fresh company whose admin is the caller, with one customer and one product. */
export async function newCompany(): Promise<Company> {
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
export async function startImport(company: Company, rows: string[]): Promise<{ importId: string; messages: ImportMessage[] }> {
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
export function withRows(message: ImportMessage, rowNumbers: number[]): ImportMessage {
  return { ...message, rows: message.rows.filter((row) => rowNumbers.includes(row.rowNumber)) };
}

/** A batch the way the queue delivers it, recording what the consumer acks and retries. */
export function fakeBatch(queue: string, bodies: unknown[], attempts = 1) {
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

export async function deliver(messages: ImportMessage[], deps?: ImportConsumerDeps) {
  const delivery = fakeBatch(ORDER_IMPORTS_QUEUE, messages);
  await handleImportBatch(delivery.batch, deps);
  return delivery;
}

export async function deliverDeadLetter(messages: ImportMessage[]) {
  const delivery = fakeBatch(ORDER_IMPORTS_DLQ, messages);
  await handleDeadLetterBatch(delivery.batch);
  return delivery;
}

