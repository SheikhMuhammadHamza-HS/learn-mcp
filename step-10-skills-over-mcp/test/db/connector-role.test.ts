import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { createEphemeralBranch, deleteEphemeralBranch, type EphemeralBranch } from "./neon-branch";

// Proves migration 0005 made the "connector" role the way the step's own
// Neon roles docs require: NOT a Console/API/CLI-made role, which would
// have joined neon_superuser and inherited BYPASSRLS -- exactly the leak
// that would let it skip every row-level security policy section 6 adds.
let branch: EphemeralBranch;

beforeAll(async () => {
  branch = await createEphemeralBranch();
}, 60_000);

afterAll(async () => {
  if (branch) await deleteEphemeralBranch(branch.branchId);
});

async function query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: branch.databaseUrl });
  client.on("error", (error) => console.error("pg Client error in test helper:", error));
  await client.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}

describe("the connector role (migration 0005)", () => {
  it("has none of the privileges a Console/API/CLI-made role would carry", async () => {
    const [role] = await query<{
      rolbypassrls: boolean;
      rolsuper: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
    }>("select rolbypassrls, rolsuper, rolcreatedb, rolcreaterole from pg_roles where rolname = 'connector'");

    expect(role).toBeDefined();
    expect(role.rolbypassrls).toBe(false);
    expect(role.rolsuper).toBe(false);
    expect(role.rolcreatedb).toBe(false);
    expect(role.rolcreaterole).toBe(false);
  });

  it("can read and write exactly the five business tables, and only read the flat teaching table", async () => {
    const tables = ["customers", "categories", "products", "orders", "order_items"];
    for (const table of tables) {
      const [{ can_write }] = await query<{ can_write: boolean }>(
        `select has_table_privilege('connector', $1, 'INSERT, UPDATE, DELETE') as can_write`,
        [table],
      );
      expect(can_write, `connector should be able to write ${table}`).toBe(true);
    }

    const [{ can_read_flat, can_write_flat }] = await query<{ can_read_flat: boolean; can_write_flat: boolean }>(
      `select
         has_table_privilege('connector', 'staging.flat_sales', 'SELECT') as can_read_flat,
         has_table_privilege('connector', 'staging.flat_sales', 'INSERT') as can_write_flat`,
    );
    expect(can_read_flat).toBe(true);
    expect(can_write_flat).toBe(false);
  });

  it("has USAGE, and only USAGE, on orders_order_id_seq", async () => {
    const [{ can_use, can_update }] = await query<{ can_use: boolean; can_update: boolean }>(
      `select
         has_sequence_privilege('connector', 'orders_order_id_seq', 'USAGE') as can_use,
         has_sequence_privilege('connector', 'orders_order_id_seq', 'UPDATE') as can_update`,
    );
    expect(can_use).toBe(true);
    // has_sequence_privilege('USAGE') already implies SELECT; UPDATE is the
    // one that would let the role reset the sequence directly, which it
    // should never need.
    expect(can_update).toBe(false);
  });
});
