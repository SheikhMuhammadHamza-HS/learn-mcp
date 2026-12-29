import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { runMigrations } from "../../scripts/migrate";
import { seedCompany } from "../../scripts/seed-company";
import {
  BUSINESS_QUESTIONS,
  compareResults,
  describeSchema,
  formatDesignComparison,
  runBusinessQuestion,
  runFlatQuestion,
} from "../../src/sql";
import { createEphemeralBranch, deleteEphemeralBranch, type EphemeralBranch } from "./neon-branch";
import { withTenant } from "./with-tenant";

const DEMO_ORG_ID = "11111111-1111-1111-1111-111111111111";

// A real Postgres, not a mock: these are hand-written SQL strings (13 of
// them), and a mock could not catch a typo'd column or a wrong join --
// only running them against real data can.
let branch: EphemeralBranch;
let client: Client;

beforeAll(async () => {
  branch = await createEphemeralBranch();
  await runMigrations(branch.databaseUrl);
  client = new Client({ connectionString: branch.databaseUrl });
  client.on("error", (error) => console.error("pg Client error in test helper:", error));
  await client.connect();
}, 60_000);

afterAll(async () => {
  await client?.end();
  if (branch) await deleteEphemeralBranch(branch.branchId);
});

// Named execSql, not exec: this runs one parameterized SQL statement
// against the test's own pg.Client -- nothing to do with child_process.
async function execSql(sql: string, params: unknown[] = []): Promise<void> {
  await client.query(sql, params);
}

describe("describeSchema", () => {
  it("describes all five normalized tables with their keys and row counts", async () => {
    const tables = await withTenant(client, DEMO_ORG_ID, () => describeSchema(client, DEMO_ORG_ID));
    expect(tables.map((t) => t.name)).toEqual(["customers", "categories", "products", "orders", "order_items"]);

    const rowCounts = Object.fromEntries(tables.map((t) => [t.name, t.rowCount]));
    expect(rowCounts).toEqual({ customers: 7, categories: 2, products: 8, orders: 128, order_items: 136 });

    const orders = tables.find((t) => t.name === "orders")!;
    expect(orders.columns.map((c) => c.name)).toEqual(["org_id", "order_id", "customer_id", "order_date"]);
    expect(orders.constraints.some((c) => c.type === "primary_key")).toBe(true);
    expect(
      orders.constraints.some((c) => c.type === "foreign_key" && c.definition.includes("customers")),
    ).toBe(true);

    const orderItems = tables.find((t) => t.name === "order_items")!;
    expect(orderItems.constraints.some((c) => c.type === "check" && c.definition.includes("quantity"))).toBe(true);
  });
});

describe("runBusinessQuestion", () => {
  it("monthly_revenue sums to the known total", async () => {
    const result = await withTenant(client, DEMO_ORG_ID, () => runBusinessQuestion(client, "monthly_revenue", DEMO_ORG_ID, 10));
    const total = result.rows.reduce((sum, row) => sum + Number(row.revenue), 0);
    expect(total).toBeCloseTo(29283.0, 2);
  });

  it("customers_by_city accounts for every customer", async () => {
    const result = await withTenant(client, DEMO_ORG_ID, () => runBusinessQuestion(client, "customers_by_city", DEMO_ORG_ID, 10));
    const total = result.rows.reduce((sum, row) => sum + Number(row.customer_count), 0);
    expect(total).toBe(7);
  });

  it("average_order_value counts every order", async () => {
    const result = await withTenant(client, DEMO_ORG_ID, () => runBusinessQuestion(client, "average_order_value", DEMO_ORG_ID, 10));
    const [row] = result.rows;
    expect(row.order_count).toBe(128);
  });
});

describe("compare_designs (compareResults)", () => {
  it("agrees on monthly_revenue -- bundle totals equal the sum of their catalog prices", async () => {
    // runFlatQuestion reads staging.flat_sales -- shared, non-tenant
    // teaching data with no RLS policy at all -- so it stays unwrapped.
    const flat = await runFlatQuestion(client, "monthly_revenue", 10);
    const normalized = await withTenant(client, DEMO_ORG_ID, () => runBusinessQuestion(client, "monthly_revenue", DEMO_ORG_ID, 10));
    const diff = compareResults("monthly_revenue", flat, normalized);
    expect(diff).toEqual({ onlyInFlat: [], onlyInNormalized: [], valueMismatches: [] });
  });

  it("flags every bundle row's comma-joined label as only in the flat table (top_products)", async () => {
    const flat = await runFlatQuestion(client, "top_products", 20);
    const normalized = await withTenant(client, DEMO_ORG_ID, () => runBusinessQuestion(client, "top_products", DEMO_ORG_ID, 20));
    const diff = compareResults("top_products", flat, normalized);
    expect(diff.onlyInFlat.sort()).toEqual(
      [
        "Desk Organizer, Sticky Notes",
        "Notebook, Ballpoint Pen, Stapler",
        "Notebook, Highlighter",
        "Stapler, Desk Organizer, Binder Clip",
        "Whiteboard Marker, Binder Clip, Highlighter",
      ].sort(),
    );
    // A product sold at least once inside a bundle: the flat table can
    // only credit the bundle's bogus combined label, so its own total is
    // undercounted there relative to the normalized tables.
    expect(diff.valueMismatches.length).toBeGreaterThan(0);
    expect(diff.valueMismatches.some((m) => m.key === "Notebook")).toBe(true);
  });

  it("formatDesignComparison's text names a bundle label and a mismatched product for top_products", async () => {
    const flat = await runFlatQuestion(client, "top_products", 20);
    const normalized = await withTenant(client, DEMO_ORG_ID, () => runBusinessQuestion(client, "top_products", DEMO_ORG_ID, 20));
    const diff = compareResults("top_products", flat, normalized);
    const text = formatDesignComparison(diff);

    // A client that only reads text, not structuredContent, must still be
    // able to name at least one bundle label the flat table invented...
    expect(text).toContain("Notebook, Ballpoint Pen, Stapler");
    // ...and at least one real product whose total the two sides disagree
    // on, with both totals spelled out, not just a count of either kind.
    expect(text).toMatch(/Notebook: flat [\d.]+, normalized [\d.]+/);
  });

  it("flags every bundle row's comma-joined category as only in the flat table (revenue_by_category)", async () => {
    const flat = await runFlatQuestion(client, "revenue_by_category", 10);
    const normalized = await withTenant(client, DEMO_ORG_ID, () =>
      runBusinessQuestion(client, "revenue_by_category", DEMO_ORG_ID, 10),
    );
    const diff = compareResults("revenue_by_category", flat, normalized);
    expect(diff.onlyInFlat.sort()).toEqual(
      [
        "Office Supplies, Office Supplies, Office Supplies",
        "Office Supplies, Stationery",
        "Stationery, Office Supplies, Stationery",
        "Stationery, Stationery",
        "Stationery, Stationery, Office Supplies",
      ].sort(),
    );
    expect(diff.onlyInNormalized).toEqual([]);
  });
});

describe("cross-tenant isolation across every business question and describe_schema", () => {
  const OTHER_ORG_ID = "22222222-2222-2222-2222-222222222222";
  const EXTRA_CATEGORY_ID = 99;
  const EXTRA_PRODUCT_ID = 99;
  const EXTRA_PRODUCT_NAME = "Company B Exclusive Widget";
  const EXTRA_ORDER_ID = 9999;
  const EXTRA_PRICE = 777.0;
  const DEMO_TOTAL_REVENUE = 29283.0;

  beforeAll(async () => {
    // A second company, seeded from the same demo data scripts/seed-
    // company.ts copies elsewhere -- same local ids, different org_id.
    await seedCompany(branch.databaseUrl, OTHER_ORG_ID);

    // Make company B's data clearly different: one product and one order
    // the demo company does not have. The order lands on 2026-01-01, a
    // date the demo data already has orders on, so monthly_revenue and
    // order_count_by_month compare the *same* month, not two different
    // ones -- a stronger check than "B merely has more months."
    // One shared transaction, one set_config, for all four exclusive-row
    // inserts below: they all belong to OTHER_ORG_ID.
    await withTenant(client, OTHER_ORG_ID, async () => {
      await execSql("insert into categories (org_id, category_id, name) values ($1, $2, 'Exclusive')", [
        OTHER_ORG_ID,
        EXTRA_CATEGORY_ID,
      ]);
      await execSql(
        "insert into products (org_id, product_id, category_id, name, price) values ($1, $2, $3, $4, $5)",
        [OTHER_ORG_ID, EXTRA_PRODUCT_ID, EXTRA_CATEGORY_ID, EXTRA_PRODUCT_NAME, EXTRA_PRICE],
      );
      await execSql("insert into orders (org_id, order_id, customer_id, order_date) values ($1, $2, 1, '2026-01-01')", [
        OTHER_ORG_ID,
        EXTRA_ORDER_ID,
      ]);
      await execSql(
        "insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, $3, 1, $4)",
        [OTHER_ORG_ID, EXTRA_ORDER_ID, EXTRA_PRODUCT_ID, EXTRA_PRICE],
      );
    });
    // seedCompany copies the whole demo data over the network to Neon, which
    // can take longer than the default 30 s hook timeout on a slow connection.
  }, 90_000);

  it("describe_schema's row counts differ exactly as set up, for both companies", async () => {
    const demo = await withTenant(client, DEMO_ORG_ID, () => describeSchema(client, DEMO_ORG_ID));
    const other = await withTenant(client, OTHER_ORG_ID, () => describeSchema(client, OTHER_ORG_ID));

    // If any of the five row-count queries ever lost its own
    // "where org_id = $1", both companies would show the SAME combined
    // count (customers 14, categories 5, products 17, orders 257,
    // order_items 273) instead of their own, different numbers.
    expect(Object.fromEntries(demo.map((t) => [t.name, t.rowCount]))).toEqual({
      customers: 7,
      categories: 2,
      products: 8,
      orders: 128,
      order_items: 136,
    });
    expect(Object.fromEntries(other.map((t) => [t.name, t.rowCount]))).toEqual({
      customers: 7,
      categories: 3,
      products: 9,
      orders: 129,
      order_items: 137,
    });
  });

  // Company B is seeded as a copy of company A's data plus the three
  // exclusive rows above -- by design, it has nothing that is "company
  // A's and not company B's" to search for in the other direction. That
  // direction is instead proven by the dedicated tests below: company B's
  // own totals and counts come out as exactly "company A's numbers plus
  // the known extra", never as company A's numbers alone (which is what
  // they'd be if company B's query had quietly reused company A's org_id,
  // or vice versa).
  it.each([...BUSINESS_QUESTIONS])("%s never leaks company B's exclusive rows into company A's result", async (question) => {
    const demo = await withTenant(client, DEMO_ORG_ID, () => runBusinessQuestion(client, question, DEMO_ORG_ID, 50));
    const demoText = JSON.stringify(demo.rows);
    expect(demoText).not.toContain(EXTRA_PRODUCT_NAME);
    expect(demoText).not.toContain("Exclusive");
    expect(demoText).not.toContain(String(EXTRA_ORDER_ID));
  });

  it("monthly_revenue would be wrong for both companies if org_id = $1 were ever dropped", async () => {
    const demo = await withTenant(client, DEMO_ORG_ID, () => runBusinessQuestion(client, "monthly_revenue", DEMO_ORG_ID, 50));
    const other = await withTenant(client, OTHER_ORG_ID, () => runBusinessQuestion(client, "monthly_revenue", OTHER_ORG_ID, 50));
    const demoTotal = demo.rows.reduce((sum, row) => sum + Number(row.revenue), 0);
    const otherTotal = other.rows.reduce((sum, row) => sum + Number(row.revenue), 0);

    // Each total is exactly one company's own revenue. A query missing
    // its org_id filter would instead return the SAME combined total
    // (2 * 29283.00 + 777.00 = 59343.00) for both calls alike.
    expect(demoTotal).toBeCloseTo(DEMO_TOTAL_REVENUE, 2);
    expect(otherTotal).toBeCloseTo(DEMO_TOTAL_REVENUE + EXTRA_PRICE, 2);
  });

  it("top_products and revenue_by_category surface company B's exclusive rows for company B only", async () => {
    const { demoProducts, demoCategories } = await withTenant(client, DEMO_ORG_ID, async () => ({
      demoProducts: await runBusinessQuestion(client, "top_products", DEMO_ORG_ID, 50),
      demoCategories: await runBusinessQuestion(client, "revenue_by_category", DEMO_ORG_ID, 50),
    }));
    const { otherProducts, otherCategories } = await withTenant(client, OTHER_ORG_ID, async () => ({
      otherProducts: await runBusinessQuestion(client, "top_products", OTHER_ORG_ID, 50),
      otherCategories: await runBusinessQuestion(client, "revenue_by_category", OTHER_ORG_ID, 50),
    }));

    expect(demoProducts.rows.some((row) => row.name === EXTRA_PRODUCT_NAME)).toBe(false);
    expect(otherProducts.rows.some((row) => row.name === EXTRA_PRODUCT_NAME)).toBe(true);
    expect(demoCategories.rows.some((row) => row.category === "Exclusive")).toBe(false);
    expect(otherCategories.rows.some((row) => row.category === "Exclusive")).toBe(true);
  });

  it("recent_orders and average_order_value reflect company B's one extra order, never company A's", async () => {
    // recent_orders sorts by order_date desc, and the extra order is
    // dated 2026-01-01 -- the earliest date in the whole dataset, not the
    // most recent -- so the limit must cover every order (at most 129
    // here) for it to show up at all, rather than being a weak check that
    // only happens to pass because of where the row landed.
    const { demoRecent, demoAvg } = await withTenant(client, DEMO_ORG_ID, async () => ({
      demoRecent: await runBusinessQuestion(client, "recent_orders", DEMO_ORG_ID, 200),
      demoAvg: (await runBusinessQuestion(client, "average_order_value", DEMO_ORG_ID, 50)).rows[0],
    }));
    const { otherRecent, otherAvg } = await withTenant(client, OTHER_ORG_ID, async () => ({
      otherRecent: await runBusinessQuestion(client, "recent_orders", OTHER_ORG_ID, 200),
      otherAvg: (await runBusinessQuestion(client, "average_order_value", OTHER_ORG_ID, 50)).rows[0],
    }));

    expect(demoRecent.rows.some((row) => row.order_id === EXTRA_ORDER_ID)).toBe(false);
    expect(otherRecent.rows.some((row) => row.order_id === EXTRA_ORDER_ID)).toBe(true);
    expect(demoAvg.order_count).toBe(128);
    expect(otherAvg.order_count).toBe(129);
  });
});
