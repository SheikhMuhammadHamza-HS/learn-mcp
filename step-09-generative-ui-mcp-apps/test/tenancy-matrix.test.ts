import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTool, createSecondTestAccount, getCachedAccountIds, type TestAccount } from "./helpers";
import { forTenant } from "../src/db";

/**
 * The data matrix: company A creates real sales data through the real MCP
 * tool path (create_order), then every business tool is called as company
 * B and must show none of it -- not a row, not a total, not a name. A
 * positive check for company A itself comes first, on purpose: without it,
 * a bug that makes every company's data disappear (not just another
 * company's) would still pass every "B sees nothing" assertion below.
 *
 * A fresh sign-up starts with zero customers/products/categories -- there
 * is no MCP tool to create those, only create_order (a write against
 * existing catalog rows) -- so this seeds exactly one of each directly via
 * forTenant, the same transaction/tenant-context shape every real tool
 * uses, before calling create_order through the real tool path.
 */
describe("tenancy data matrix: company B never sees company A's sales data", () => {
  let companyA: { userId: string; orgId: string };
  let companyB: TestAccount;
  let createdOrderId: number;

  beforeAll(async () => {
    companyA = await getCachedAccountIds();
    companyB = await createSecondTestAccount();

    await forTenant({ userId: companyA.userId, orgId: companyA.orgId, role: "admin", tier: "shared", databaseBinding: null }, async (client) => {
      await client.query("insert into categories (org_id, category_id, name) values ($1, 1, 'Matrix test category')", [
        companyA.orgId,
      ]);
      await client.query(
        "insert into products (org_id, product_id, category_id, name, price) values ($1, 1, 1, 'Matrix Test Product', 9.99)",
        [companyA.orgId],
      );
      await client.query(
        "insert into customers (org_id, customer_id, name, email, city) values ($1, 1, 'Matrix Test Customer', $2, 'Matrix Test City')",
        [companyA.orgId, `matrix-${crypto.randomUUID()}@example.com`],
      );
    });

    const created = await callTool("create_order", {
      customerId: 1,
      orderDate: "2026-06-15",
      items: [{ productId: 1, quantity: 2 }],
    });
    expect(created.isError).toBeFalsy();
    createdOrderId = (created.structuredContent as { orderId: number }).orderId;
  }, 30_000);

  afterAll(async () => {
    // Leave the dev branch exactly as this test file found it.
    await forTenant({ userId: companyA.userId, orgId: companyA.orgId, role: "admin", tier: "shared", databaseBinding: null }, async (client) => {
      await client.query("delete from order_items where org_id = $1", [companyA.orgId]);
      await client.query("delete from orders where org_id = $1", [companyA.orgId]);
      await client.query("delete from products where org_id = $1", [companyA.orgId]);
      await client.query("delete from categories where org_id = $1", [companyA.orgId]);
      await client.query("delete from customers where org_id = $1", [companyA.orgId]);
    });
  });

  it("positive control: company A sees its own order through every business tool", async () => {
    const schema = await callTool("describe_schema", {});
    const tables = (schema.structuredContent as { tables: Array<{ name: string; rowCount: number }> }).tables;
    expect(tables.find((t) => t.name === "orders")?.rowCount).toBe(1);
    expect(tables.find((t) => t.name === "customers")?.rowCount).toBe(1);

    const question = await callTool("answer_business_question", { question: "monthly_revenue" });
    expect((question.structuredContent as { rows: unknown[] }).rows.length).toBeGreaterThan(0);

    const compare = await callTool("compare_designs", { question: "monthly_revenue" });
    const normalized = (compare.structuredContent as { normalized: { rows: unknown[] } }).normalized;
    expect(normalized.rows.length).toBeGreaterThan(0);

    const orders = await callTool("list_orders", {});
    const orderList = (orders.structuredContent as { orders: Array<{ orderId: number }> }).orders;
    expect(orderList.some((o) => o.orderId === createdOrderId)).toBe(true);

    const summary = await callTool("get_sales_summary", { groupBy: "month" });
    expect((summary.structuredContent as { rows: unknown[] }).rows.length).toBeGreaterThan(0);
  });

  it("company B's describe_schema counts are all zero -- none of A's rows", async () => {
    const result = await callTool("describe_schema", {}, companyB.token);
    const tables = (result.structuredContent as { tables: Array<{ rowCount: number }> }).tables;
    for (const table of tables) expect(table.rowCount).toBe(0);
  });

  it("company B's answer_business_question sees nothing of company A's sale", async () => {
    const result = await callTool("answer_business_question", { question: "monthly_revenue" }, companyB.token);
    expect((result.structuredContent as { rows: unknown[] }).rows).toEqual([]);
  });

  it("company B's compare_designs normalized half sees nothing of company A's sale", async () => {
    const result = await callTool("compare_designs", { question: "monthly_revenue" }, companyB.token);
    const normalized = (result.structuredContent as { normalized: { rows: unknown[] } }).normalized;
    expect(normalized.rows).toEqual([]);
  });

  it("company B's list_orders never returns company A's order, by id or by name", async () => {
    const result = await callTool("list_orders", {}, companyB.token);
    const orders = (result.structuredContent as { orders: Array<{ orderId: number; customerName: string }> }).orders;
    expect(orders.find((o) => o.orderId === createdOrderId)).toBeUndefined();
    expect(orders.some((o) => o.customerName === "Matrix Test Customer")).toBe(false);
  });

  it("company B's get_sales_summary totals are unaffected by company A's sale", async () => {
    const result = await callTool("get_sales_summary", { groupBy: "month" }, companyB.token);
    expect((result.structuredContent as { rows: unknown[] }).rows).toEqual([]);
  });

  it("company B cannot create_order against company A's local customer/product ids", async () => {
    const result = await callTool(
      "create_order",
      { customerId: 1, orderDate: "2026-06-15", items: [{ productId: 1, quantity: 1 }] },
      companyB.token,
    );
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("does not exist in your company");
  });
});
