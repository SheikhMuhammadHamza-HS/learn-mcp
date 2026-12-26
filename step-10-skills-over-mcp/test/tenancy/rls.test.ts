import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { forTenant, withDb } from "../../src/db";
import { B_CUSTOMER_ID, B_ORDER_IDS, B_PRODUCT_ID, buildWorld, tearDownWorld, type World } from "./world";
import { DEDICATED_FIXTURES } from "./fixture";

// The database is the last line of defence. These tests skip the tools
// altogether and run raw SQL as company A, with the WHERE clause removed,
// aimed at B's rows. Row-level security must still hide and protect them.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let world: World;

const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items"];

beforeAll(async () => {
  world = await buildWorld(DEDICATED_FIXTURES.rowLevelSecurity, { seed: true });
});

afterAll(async () => {
  await tearDownWorld(world);
});

async function countOrders(ctx: World["ctxA"], orgId: string): Promise<number> {
  return forTenant(ctx, async (client) => {
    const { rows } = await client.query<{ n: number }>("select count(*)::int as n from orders where org_id = $1", [orgId]);
    return rows[0].n;
  });
}

describe("company A on the shared database, with no WHERE clause", () => {
  it("positive control: A's unfiltered select returns A's own rows", async () => {
    const rows = await forTenant(world.ctxA, async (client) => (await client.query("select * from orders")).rows);
    expect(rows.length).toBeGreaterThan(0);
  });

  for (const table of BUSINESS_TABLES) {
    it(`select * from ${table} returns only A's rows`, async () => {
      const rows = await forTenant(world.ctxA, async (client) => (await client.query(`select * from ${table}`)).rows);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.org_id).toBe(world.a.orgId);
    });
  }

  it("company_settings and tenants hold nothing of B for A", async () => {
    const found = await forTenant(world.ctxA, async (client) => ({
      settings: (await client.query("select org_id from company_settings")).rows,
      tenants: (await client.query("select org_id from tenants")).rows,
    }));
    for (const row of found.settings) expect(row.org_id).toBe(world.a.orgId);
    for (const row of found.tenants) expect(row.org_id).toBe(world.a.orgId);
  });

  it("asking for B's rows by company id, or by B's order ids, finds nothing", async () => {
    const found = await forTenant(world.ctxA, async (client) => ({
      byOrg: (await client.query("select * from orders where org_id = $1", [world.b.orgId])).rows,
      byId: (await client.query("select * from orders where order_id = any($1)", [B_ORDER_IDS])).rows,
      items: (await client.query("select * from order_items where product_id = $1", [B_PRODUCT_ID])).rows,
      customers: (await client.query("select * from customers where customer_id = $1", [B_CUSTOMER_ID])).rows,
      joined: (
        await client.query(
          "select o.order_id from orders o join customers c on c.org_id = o.org_id and c.customer_id = o.customer_id where c.name like 'Zephyr-B%'",
        )
      ).rows,
    }));
    expect(found.byOrg).toEqual([]);
    expect(found.byId).toEqual([]);
    expect(found.items).toEqual([]);
    expect(found.customers).toEqual([]);
    expect(found.joined).toEqual([]);
  });

  it("writes aimed at B's rows change nothing", async () => {
    const result = await forTenant(world.ctxA, async (client) => {
      const updated = await client.query("update customers set name = 'hijacked' where customer_id = $1", [B_CUSTOMER_ID]);
      const deleted = await client.query("delete from orders where order_id = any($1)", [B_ORDER_IDS]);
      const moved = await client.query("update orders set org_id = $1 where org_id = $2", [world.a.orgId, world.b.orgId]);
      return [updated.rowCount, deleted.rowCount, moved.rowCount];
    });
    expect(result).toEqual([0, 0, 0]);
    expect(await countOrders(world.ctxB, world.b.orgId)).toBe(B_ORDER_IDS.length);
  });

  it("inserting a row that claims to belong to B is rejected by the policy", async () => {
    await expect(
      forTenant(world.ctxA, (client) =>
        client.query("insert into categories (org_id, category_id, name) values ($1, 99, 'planted by A')", [world.b.orgId]),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it("with no company set at all, the connector sees no rows", async () => {
    const found = await withDb(async (client) => ({
      orders: (await client.query("select * from orders")).rows,
      customers: (await client.query("select * from customers")).rows,
      tenants: (await client.query("select * from tenants")).rows,
    }));
    expect(found.orders).toEqual([]);
    expect(found.customers).toEqual([]);
    expect(found.tenants).toEqual([]);
  });
});

describe("company B on its dedicated database, and the cross-routing mistakes", () => {
  it("positive control: B's unfiltered select returns B's three orders", async () => {
    const rows = await forTenant(world.ctxB, async (client) => (await client.query("select order_id, org_id from orders")).rows);
    expect(rows.map((r) => r.order_id).sort()).toEqual(B_ORDER_IDS);
    for (const row of rows) expect(row.org_id).toBe(world.b.orgId);
  });

  it("A's id sent to the dedicated database still sees none of B's rows (the policy holds there too)", async () => {
    const dedicatedButA = { ...world.ctxA, tier: "dedicated" as const, databaseBinding: world.ctxB.databaseBinding };
    for (const table of BUSINESS_TABLES) {
      const rows = await forTenant(dedicatedButA, async (client) => (await client.query(`select * from ${table}`)).rows);
      expect(rows, table).toEqual([]);
    }
  });

  it("B's id sent to the shared database sees none of A's rows", async () => {
    const sharedButB = { ...world.ctxB, tier: "shared" as const, databaseBinding: null };
    for (const table of BUSINESS_TABLES) {
      const rows = await forTenant(sharedButB, async (client) => (await client.query(`select * from ${table}`)).rows);
      expect(rows, table).toEqual([]);
    }
  });

  it("a dedicated company with a missing or wrong binding is refused, never sent to the shared database", async () => {
    await expect(forTenant({ ...world.ctxB, databaseBinding: null }, async () => "ran")).rejects.toThrow();
    await expect(forTenant({ ...world.ctxB, databaseBinding: "AUTH_DB" }, async () => "ran")).rejects.toThrow();
    await expect(forTenant({ ...world.ctxB, databaseBinding: "HYPERDRIVE_DOES_NOT_EXIST" }, async () => "ran")).rejects.toThrow();
  });
});
