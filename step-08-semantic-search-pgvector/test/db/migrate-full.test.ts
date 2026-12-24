import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { runMigrations } from "../../scripts/migrate";
import { seedCompany } from "../../scripts/seed-company";
import { createEphemeralBranch, deleteEphemeralBranch, type EphemeralBranch } from "./neon-branch";
import { withTenant } from "./with-tenant";

const DEMO_ORG_ID = "11111111-1111-1111-1111-111111111111";
const OTHER_ORG_ID = "test-other-company";

// A fresh ephemeral branch, migrated from scratch with the real
// db/migrations/ (0001 through 0006) -- not the fixtures migrate.test.ts
// uses -- so a mistake in any of those files fails this test too.
let branch: EphemeralBranch;

beforeAll(async () => {
  branch = await createEphemeralBranch();
  await runMigrations(branch.databaseUrl);
}, 60_000);

afterAll(async () => {
  if (branch) await deleteEphemeralBranch(branch.branchId);
});

// From migration 0006 on, every business-table read or write needs
// app.tenant_id set first (FORCE ROW LEVEL SECURITY applies even to
// this owner-role connection) -- so every call below runs through
// withTenant, for the org_id whose rows it actually needs to see.
async function queryAsTenant<T extends Record<string, unknown>>(
  orgId: string,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const client = new Client({ connectionString: branch.databaseUrl });
  client.on("error", (error) => console.error("pg Client error in test helper:", error));
  await client.connect();
  try {
    return await withTenant(client, orgId, async () => (await client.query<T>(sql, params)).rows);
  } finally {
    await client.end();
  }
}

async function countWhere(table: string, orgId: string): Promise<number> {
  const [{ count }] = await queryAsTenant<{ count: number }>(
    orgId,
    `select count(*)::int as count from ${table} where org_id = $1`,
    [orgId],
  );
  return count;
}

describe("the full 0001-0006 migration chain, on a fresh database", () => {
  it("produces the expected row counts under the demo company", async () => {
    expect(await countWhere("customers", DEMO_ORG_ID)).toBe(7);
    expect(await countWhere("categories", DEMO_ORG_ID)).toBe(2);
    expect(await countWhere("products", DEMO_ORG_ID)).toBe(8);
    expect(await countWhere("orders", DEMO_ORG_ID)).toBe(128);
    expect(await countWhere("order_items", DEMO_ORG_ID)).toBe(136);
  });

  it("never lets an order_item point at another company's product", async () => {
    // A second company, copied from the demo data -- it reuses the same
    // local product_ids (1-8) under its own org_id, same as a real signed-in
    // company's would. This test opens several separate connections
    // (each queryAsTenant/seedCompany call is its own), so it needs more
    // than the default per-test timeout to allow for that.
    await seedCompany(branch.databaseUrl, OTHER_ORG_ID);
    expect(await countWhere("products", OTHER_ORG_ID)).toBe(8);

    // Give the other company one product the demo company does not have,
    // so a product_id exists that belongs only to a different tenant.
    await queryAsTenant(
      OTHER_ORG_ID,
      "insert into categories (org_id, category_id, name) values ($1, 99, 'Exclusive')",
      [OTHER_ORG_ID],
    );
    await queryAsTenant(
      OTHER_ORG_ID,
      "insert into products (org_id, product_id, category_id, name, price) values ($1, 99, 99, 'Other Co Exclusive Widget', 10.00)",
      [OTHER_ORG_ID],
    );

    const [{ order_id }] = await queryAsTenant<{ order_id: number }>(
      DEMO_ORG_ID,
      "select order_id from orders where org_id = $1 limit 1",
      [DEMO_ORG_ID],
    );

    // The demo company's own order, pointed at the other company's
    // exclusive product. The composite foreign key on order_items --
    // (org_id, product_id) references products (org_id, product_id) --
    // must reject this: no row in products has (DEMO_ORG_ID, 99).
    const client = new Client({ connectionString: branch.databaseUrl });
    client.on("error", (error) => console.error("pg Client error in test helper:", error));
    await client.connect();
    try {
      await client.query("begin");
      // Set to DEMO_ORG_ID (the row being inserted's own org_id) right
      // after begin, so the insert passes row-level security's WITH
      // CHECK -- the point of this test is the composite foreign key
      // rejecting it, not RLS rejecting it for an unrelated reason.
      await client.query("select set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);
      await expect(
        client.query(
          "insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, 99, 1, 10.00)",
          [DEMO_ORG_ID, order_id],
        ),
      ).rejects.toThrow();
    } finally {
      // Never commit the attempted cross-tenant write, win or lose.
      await client.query("rollback");
      await client.end();
    }
  }, 60_000);
});
