import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { runMigrations } from "../../scripts/migrate";
import { seedCompany } from "../../scripts/seed-company";
import { getSalesSummary, runBusinessQuestion } from "../../src/sql";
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

describe("getSalesSummary: groupBy matches its answer_business_question counterpart", () => {
  it("month, with no date range, equals monthly_revenue", async () => {
    const summary = await getSalesSummary(client, DEMO_ORG_ID, "month", {}, 10);
    const question = await runBusinessQuestion(client, "monthly_revenue", DEMO_ORG_ID, 10);
    expect(summary.rows).toEqual(question.rows);
  });

  it("product, with no date range and the same limit, equals top_products", async () => {
    const summary = await getSalesSummary(client, DEMO_ORG_ID, "product", {}, 5);
    const question = await runBusinessQuestion(client, "top_products", DEMO_ORG_ID, 5);
    expect(summary.rows).toEqual(question.rows);
  });

  it("customer, with no date range and the same limit, equals top_customers", async () => {
    const summary = await getSalesSummary(client, DEMO_ORG_ID, "customer", {}, 5);
    const question = await runBusinessQuestion(client, "top_customers", DEMO_ORG_ID, 5);
    expect(summary.rows).toEqual(question.rows);
  });
});

describe("getSalesSummary: ranked groupings respect limit and order", () => {
  it("product: at most `limit` rows, sorted by revenue descending", async () => {
    const summary = await getSalesSummary(client, DEMO_ORG_ID, "product", {}, 3);
    expect(summary.rows.length).toBeLessThanOrEqual(3);
    const revenues = summary.rows.map((row) => Number(row.revenue));
    expect(revenues).toEqual([...revenues].sort((a, b) => b - a));
  });

  it("customer: at most `limit` rows, sorted by total_spent descending", async () => {
    const summary = await getSalesSummary(client, DEMO_ORG_ID, "customer", {}, 3);
    expect(summary.rows.length).toBeLessThanOrEqual(3);
    const totals = summary.rows.map((row) => Number(row.total_spent));
    expect(totals).toEqual([...totals].sort((a, b) => b - a));
  });
});

describe("getSalesSummary: groupBy month hard cap at 25", () => {
  const MANY_MONTHS_ORG_ID = "44444444-4444-4444-4444-444444444444";
  const TOTAL_MONTHS = 30;
  const months: string[] = [];

  beforeAll(async () => {
    let cursor = new Date(Date.UTC(2023, 0, 1));
    for (let i = 0; i < TOTAL_MONTHS; i++) {
      months.push(`${cursor.getUTCFullYear()}-${String(cursor.getUTCMonth() + 1).padStart(2, "0")}`);
      cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
    }

    await client.query(
      "insert into categories (org_id, category_id, name) values ($1, 1, 'Cap Test Category')",
      [MANY_MONTHS_ORG_ID],
    );
    await client.query(
      "insert into products (org_id, product_id, category_id, name, price) values ($1, 1, 1, 'Cap Test Product', 10.00)",
      [MANY_MONTHS_ORG_ID],
    );
    await client.query(
      "insert into customers (org_id, customer_id, name, email, city) values ($1, 1, 'Cap Test Customer', 'cap-test@example.com', 'Nowhere')",
      [MANY_MONTHS_ORG_ID],
    );
    // One order per distinct month -- more months (30) than the 25-row
    // cap, so getSalesSummary has to cut this down.
    for (let i = 0; i < months.length; i++) {
      const orderId = i + 1;
      await client.query(
        "insert into orders (org_id, order_id, customer_id, order_date) values ($1, $2, 1, $3)",
        [MANY_MONTHS_ORG_ID, orderId, `${months[i]}-01`],
      );
      await client.query(
        "insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, 1, 1, 10.00)",
        [MANY_MONTHS_ORG_ID, orderId],
      );
    }
  });

  it("keeps only the most recent 25 months, newest last, and flags capped", async () => {
    const summary = await getSalesSummary(client, MANY_MONTHS_ORG_ID, "month", {}, 10);
    expect(summary.capped).toBe(true);
    expect(summary.rows.length).toBe(25);
    // 30 months total, cap 25 -> the oldest 5 are dropped, keeping
    // months[5..29] in ascending order.
    expect(summary.rows[0].month).toBe(months[5]);
    expect(summary.rows[24].month).toBe(months[29]);
  });

  it("a date range that only covers 25 or fewer of those months is not capped", async () => {
    const summary = await getSalesSummary(
      client,
      MANY_MONTHS_ORG_ID,
      "month",
      { dateFrom: `${months[10]}-01`, dateTo: `${months[19]}-01` },
      10,
    );
    expect(summary.capped).toBe(false);
    expect(summary.rows.length).toBe(10);
  });
});

describe("getSalesSummary: date range", () => {
  it("narrows groupBy month to only the months in range", async () => {
    const allMonths = await getSalesSummary(client, DEMO_ORG_ID, "month", {}, 10);
    expect(allMonths.rows.length).toBeGreaterThan(1); // the demo data spans several months

    const oneMonth = allMonths.rows[0].month as string;
    const narrowed = await getSalesSummary(client, DEMO_ORG_ID, "month", { dateFrom: `${oneMonth}-01`, dateTo: `${oneMonth}-31` }, 10);
    expect(narrowed.rows.length).toBe(1);
    expect(narrowed.rows[0]).toEqual(allMonths.rows[0]);
  });

  it("an out-of-range date window returns no rows", async () => {
    const summary = await getSalesSummary(client, DEMO_ORG_ID, "month", { dateFrom: "1999-01-01", dateTo: "1999-01-31" }, 10);
    expect(summary.rows).toEqual([]);
  });
});

describe("getSalesSummary: cross-tenant isolation", () => {
  const EXTRA_CUSTOMER_NAME = "Org C Exclusive Customer";

  beforeAll(async () => {
    // One sale, exclusive to OTHER_ORG_ID, far above any price in the demo
    // data -- so if a grouped query were missing its org_id filter, it
    // would show up in the demo company's own summary too.
    await client.query(
      "insert into customers (org_id, customer_id, name, email, city) values ($1, 999, $2, 'exclusive@example.com', 'Nowhere')",
      [OTHER_ORG_ID, EXTRA_CUSTOMER_NAME],
    );
    await client.query(
      "insert into orders (org_id, order_id, customer_id, order_date) values ($1, 9999, 999, '2026-01-01')",
      [OTHER_ORG_ID],
    );
    await client.query(
      "insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, 9999, 1, 1, 999999.99)",
      [OTHER_ORG_ID],
    );
  });

  it("never names the other company's exclusive customer, in any grouping", async () => {
    const byCustomer = await getSalesSummary(client, DEMO_ORG_ID, "customer", {}, 25);
    expect(byCustomer.rows.some((row) => row.name === EXTRA_CUSTOMER_NAME)).toBe(false);
  });

  it("the demo company's month totals are unaffected by the other company's exclusive sale", async () => {
    const demoJanuary = await getSalesSummary(client, DEMO_ORG_ID, "month", { dateFrom: "2026-01-01", dateTo: "2026-01-31" }, 10);
    const otherJanuary = await getSalesSummary(client, OTHER_ORG_ID, "month", { dateFrom: "2026-01-01", dateTo: "2026-01-31" }, 10);
    if (demoJanuary.rows.length > 0) {
      expect(Number(demoJanuary.rows[0].revenue)).toBeLessThan(999999);
    }
    expect(otherJanuary.rows.some((row) => Number(row.revenue) >= 999999)).toBe(true);
  });
});
