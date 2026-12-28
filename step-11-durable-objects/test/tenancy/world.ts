import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { forTenant, lookupTenantRoute } from "../../src/db";
import { TEST_MODEL, testEmbedder, toVectorLiteral } from "../../src/embeddings";
import type { TenantContext } from "../../src/tenant";
import { callTool, connectAsCompany, createSecondTestAccount, type TestAccount } from "../helpers";
import { DEDICATED_BINDING, type DedicatedFixture } from "./fixture";

/**
 * The two companies every file in this folder attacks and defends.
 *
 *   Company A: shared tier. A fresh sign-up, so its own random company id,
 *              on the shared tables behind forced row-level security.
 *   Company B: dedicated tier. A fixed company id (test/tenancy/fixture.ts)
 *              whose tenants row sends it to its own Neon database.
 *
 * The attacker is always company A's admin. B's data carries obvious
 * markers ("Zephyr-B ...", dates in 2031) so a leak is easy to spot.
 */

export const B_CUSTOMER_ID = 77;
export const B_PRODUCT_ID = 88;
export const B_ORDER_IDS = [9001, 9002, 9003];
export const B_ORDER_DATE = "2031-03-15";

const SETUP_HELP =
  "The dedicated test company is not set up. Run these once, in this order:\n" +
  "  npm run db:seed-tenancy-fixture\n" +
  "  npm run db:migrate:all\n" +
  "then run npm test again.";

export interface World {
  /** Company A's admin (shared tier). */
  a: TestAccount;
  /** Company B's admin (dedicated tier). */
  b: TestAccount;
  ctxA: TenantContext;
  ctxB: TenantContext;
  /** The id of the order company A created through create_order. */
  aOrderId: number | undefined;
  /** Strings that appear in company B's data and must never reach company A. */
  bMarkers: string[];
}

export function sharedContext(account: { orgId: string; userId: string }): TenantContext {
  return { orgId: account.orgId, userId: account.userId, role: "admin", tier: "shared", databaseBinding: null };
}

export function dedicatedContext(account: { orgId: string; userId: string }): TenantContext {
  return { orgId: account.orgId, userId: account.userId, role: "admin", tier: "dedicated", databaseBinding: DEDICATED_BINDING };
}

/** Fails with a clear message if the tenants row or the dedicated database is not ready. */
async function assertDedicatedReady(orgId: string): Promise<void> {
  const route = await lookupTenantRoute(orgId);
  if (route.tier !== "dedicated" || route.databaseBinding !== DEDICATED_BINDING) {
    throw new Error(`${orgId} is not on the dedicated tier. ${SETUP_HELP}`);
  }
  try {
    await forTenant(dedicatedContext({ orgId, userId: "setup-check" }), (client) =>
      client.query("select 1 from company_settings limit 1"),
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`The dedicated database is not ready (${reason}). ${SETUP_HELP}`);
  }
}

/**
 * Creates the dedicated company in the (per test file, empty) auth database
 * with a fresh user as its admin, then connects as it: a real token for
 * that company, the same way Claude would get one.
 */
async function createDedicatedCompany(orgId: string): Promise<TestAccount> {
  const founder = await createSecondTestAccount();
  const now = new Date().toISOString();
  await env.AUTH_DB.prepare("insert into organization (id, name, slug, createdAt) values (?, ?, ?, ?)")
    .bind(orgId, "Dedicated test company", orgId, now)
    .run();
  await env.AUTH_DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), orgId, founder.userId, "admin", now)
    .run();
  return connectAsCompany(founder, orgId);
}

const BUSINESS_TABLES_CHILD_FIRST = ["policy_passages", "policy_documents", "order_items", "orders", "products", "categories", "customers"];

export async function clearBusinessRows(ctx: TenantContext): Promise<void> {
  await forTenant(ctx, async (client) => {
    for (const table of BUSINESS_TABLES_CHILD_FIRST) {
      await client.query(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
  });
}

/** The policy rule each company gets: the same meaning, different limits, so a leak would rank first. */
export const A_POLICY_RULE = "Alpha-A discount rule: a new customer may get up to 15 percent discount on the first order.";
export const B_POLICY_RULE = "Zephyr-B discount rule: a new customer may get up to 10 percent discount on the first order.";
export const A_PRODUCT_DESCRIPTION = "Alpha-A cold storage box for keeping vaccines cool.";
export const B_PRODUCT_DESCRIPTION = "Zephyr-B freezer box for keeping vaccines cold.";

/** One policy document with one rule, and a description with its embedding for one product, made with the test embedder. */
async function seedSearchRows(ctx: TenantContext, productId: number, rule: string, description: string): Promise<void> {
  const [ruleVector, descriptionVector] = await testEmbedder().embed([rule, description]);
  await forTenant(ctx, async (client) => {
    await client.query(
      "insert into policy_documents (org_id, document_id, title, updated_by) values ($1, 'discounts', 'Discounts', 'test')",
      [ctx.orgId],
    );
    await client.query(
      `insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       values ($1, 'discounts', 3, $2, $3::vector, $4)`,
      [ctx.orgId, rule, toVectorLiteral(ruleVector), TEST_MODEL],
    );
    await client.query(
      `update products set description = $3, description_embedding = $4::vector, description_embedding_model = $5
       where org_id = $1 and product_id = $2`,
      [ctx.orgId, productId, description, toVectorLiteral(descriptionVector), TEST_MODEL],
    );
  });
}

async function seedCompanyA(a: TestAccount, ctxA: TenantContext): Promise<number | undefined> {
  await forTenant(ctxA, async (client) => {
    await client.query("insert into categories (org_id, category_id, name) values ($1, 1, 'Alpha-A Category')", [a.orgId]);
    await client.query(
      "insert into products (org_id, product_id, category_id, name, price) values ($1, 1, 1, 'Alpha-A Product', 9.99)",
      [a.orgId],
    );
    await client.query(
      "insert into customers (org_id, customer_id, name, email, city) values ($1, 1, 'Alpha-A Customer', $2, 'Alpha-A City')",
      [a.orgId, `alpha-${crypto.randomUUID()}@example.com`],
    );
  });
  await seedSearchRows(ctxA, 1, A_POLICY_RULE, A_PRODUCT_DESCRIPTION);
  const created = await callTool("create_order", { customerId: 1, orderDate: "2026-06-15", items: [{ productId: 1, quantity: 2 }] }, a.token);
  expect(created.isError).toBeFalsy();
  return (created.structuredContent as { orderId: number }).orderId;
}

async function seedCompanyB(ctxB: TenantContext): Promise<void> {
  await clearBusinessRows(ctxB); // a crashed earlier run may have left rows behind
  await forTenant(ctxB, async (client) => {
    await client.query("insert into categories (org_id, category_id, name) values ($1, 7, 'Zephyr-B Category')", [ctxB.orgId]);
    await client.query(
      "insert into products (org_id, product_id, category_id, name, price) values ($1, $2, 7, 'Zephyr-B Product', 123.45)",
      [ctxB.orgId, B_PRODUCT_ID],
    );
    await client.query(
      "insert into customers (org_id, customer_id, name, email, city) values ($1, $2, 'Zephyr-B Customer', $3, 'Zephyr-B City')",
      [ctxB.orgId, B_CUSTOMER_ID, `zephyr-${crypto.randomUUID()}@example.com`],
    );
    for (const orderId of B_ORDER_IDS) {
      await client.query("insert into orders (org_id, order_id, customer_id, order_date) values ($1, $2, $3, $4)", [
        ctxB.orgId,
        orderId,
        B_CUSTOMER_ID,
        B_ORDER_DATE,
      ]);
      await client.query(
        "insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, $3, 3, 123.45)",
        [ctxB.orgId, orderId, B_PRODUCT_ID],
      );
    }
  });
  await seedSearchRows(ctxB, B_PRODUCT_ID, B_POLICY_RULE, B_PRODUCT_DESCRIPTION);
}

/**
 * Builds both companies. With seed: true, each gets business rows (A on the
 * shared database, B on the dedicated one). Each test file passes its own
 * dedicated fixture company, so files running side by side never share rows.
 */
export async function buildWorld(fixture: DedicatedFixture, options: { seed: boolean }): Promise<World> {
  await assertDedicatedReady(fixture);
  const a = await createSecondTestAccount();
  const b = await createDedicatedCompany(fixture);
  const ctxA = sharedContext(a);
  const ctxB = dedicatedContext(b);
  let aOrderId: number | undefined;
  if (options.seed) {
    aOrderId = await seedCompanyA(a, ctxA);
    await seedCompanyB(ctxB);
  }
  return { a, b, ctxA, ctxB, aOrderId, bMarkers: ["Zephyr-B", "2031-03", fixture, b.email] };
}

/** Leaves both databases as the suite found them. */
export async function tearDownWorld(world: World | undefined): Promise<void> {
  if (!world) return;
  await clearBusinessRows(world.ctxA);
  await clearBusinessRows(world.ctxB);
}

/** Which of these markers show up anywhere in a tool result (empty means no leak). */
export function leaks(value: unknown, markers: string[]): string[] {
  const text = JSON.stringify(value);
  return markers.filter((marker) => text.includes(marker));
}

export function resultText(result: { content: unknown }): string {
  return (result.content as Array<{ text: string }>)[0].text;
}
