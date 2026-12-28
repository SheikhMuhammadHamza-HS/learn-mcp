import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { runMigrations } from "../../scripts/migrate";
import { seedCompany } from "../../scripts/seed-company";
import { createEphemeralBranch, deleteEphemeralBranch, type EphemeralBranch } from "./neon-branch";
import { withTenant } from "./with-tenant";

const DEMO_ORG_ID = "11111111-1111-1111-1111-111111111111";
const OTHER_ORG_ID = "55555555-5555-5555-5555-555555555555";
const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

let branch: EphemeralBranch;
let ownerClient: Client;
let connectorClient: Client;

beforeAll(async () => {
  // withConnector: true also resolves a connection string for the real
  // "connector" role (migration 0005) -- the production role Hyperdrive
  // connects as, and the one these enforcement checks actually matter
  // for (see the "owner role's BYPASSRLS" describe block below for why
  // the owner role itself is not tested the same way).
  branch = await createEphemeralBranch({ withConnector: true });
  await runMigrations(branch.databaseUrl);
  await seedCompany(branch.databaseUrl, OTHER_ORG_ID);

  ownerClient = new Client({ connectionString: branch.databaseUrl });
  ownerClient.on("error", (error) => console.error("pg Client error in test helper:", error));
  await ownerClient.connect();

  connectorClient = new Client({ connectionString: branch.connectorDatabaseUrl });
  connectorClient.on("error", (error) => console.error("pg Client error in test helper:", error));
  await connectorClient.connect();
}, 90_000);

afterAll(async () => {
  await ownerClient?.end();
  await connectorClient?.end();
  if (branch) await deleteEphemeralBranch(branch.branchId);
});

/** Finds a row that exists under OTHER_ORG_ID, using a connection we know
 * can see it (the owner, correctly tenant-scoped) -- a fixed id would be
 * fragile against seed-company.ts's own id choices. */
async function anOtherOrgCategoryId(): Promise<number> {
  const { rows } = await withTenant(ownerClient, OTHER_ORG_ID, () =>
    ownerClient.query<{ category_id: number }>("select category_id from categories where org_id = $1 limit 1", [OTHER_ORG_ID]),
  );
  return rows[0].category_id;
}

describe("row-level security: catalog shape", () => {
  it("pg_class shows row security enabled and forced on every business table", async () => {
    const { rows } = await ownerClient.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>("select relname, relrowsecurity, relforcerowsecurity from pg_class where relname = any($1::text[])", [
      [...BUSINESS_TABLES],
    ]);
    expect(rows).toHaveLength(BUSINESS_TABLES.length);
    for (const row of rows) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.relforcerowsecurity).toBe(true);
    }
  });

  it("pg_policies shows one policy per business table with a real with_check -- not empty, not just 'true'", async () => {
    const { rows } = await ownerClient.query<{ tablename: string; with_check: string | null }>(
      "select tablename, with_check from pg_policies where tablename = any($1::text[])",
      [[...BUSINESS_TABLES]],
    );
    expect(rows).toHaveLength(BUSINESS_TABLES.length);
    for (const row of rows) {
      expect(row.with_check).toBeTruthy();
      expect(row.with_check?.trim().toLowerCase()).not.toBe("true");
    }
  });
});

/**
 * Discovered empirically while writing this suite, not assumed: Neon's
 * own project/branch owner role carries BYPASSRLS as a direct role
 * attribute (confirmed below via pg_roles, not just inherited through
 * neon_superuser membership), and PostgreSQL's own rule is that
 * BYPASSRLS always wins over FORCE ROW LEVEL SECURITY -- there is no
 * policy configuration that binds a BYPASSRLS role to its own tables'
 * RLS. That's fine here: the owner role is the project's administrative
 * role, used only by migrate.ts/seed-company.ts (never by the Worker),
 * and it needs that reach to run migrations and seed every company in
 * the first place. The role that actually matters for tenant isolation
 * is "connector" -- the one Hyperdrive, and therefore every real MCP
 * tool call, connects as -- which the next describe block confirms IS
 * bound by every policy below.
 */
describe("row-level security: the owner role's BYPASSRLS", () => {
  it("pg_roles confirms the owner's own BYPASSRLS attribute (not just a bypassing role it belongs to)", async () => {
    const { rows } = await ownerClient.query<{ rolbypassrls: boolean }>(
      "select rolbypassrls from pg_roles where rolname = current_user",
    );
    expect(rows[0].rolbypassrls).toBe(true);
  });

  it("sees every row regardless of tenant context, because of that attribute -- not a policy gap", async () => {
    const { rows: unscoped } = await ownerClient.query<{ count: number }>("select count(*)::int as count from categories");
    const { rows: demoScoped } = await withTenant(ownerClient, DEMO_ORG_ID, () =>
      ownerClient.query<{ count: number }>("select count(*)::int as count from categories"),
    );
    // Same total either way: app.tenant_id changes nothing for this role.
    expect(unscoped[0].count).toBe(demoScoped[0].count);
    expect(unscoped[0].count).toBeGreaterThan(0);
  });
});

describe("row-level security, connected as connector (the production role Hyperdrive uses)", () => {
  it("sees zero rows in every business table with no tenant context set", async () => {
    for (const table of BUSINESS_TABLES) {
      const { rows } = await connectorClient.query<{ count: number }>(`select count(*)::int as count from ${table}`);
      expect(rows[0].count).toBe(0);
    }
  });

  it("rejects inserting a row stamped with a different company's org_id", async () => {
    await connectorClient.query("begin");
    try {
      await connectorClient.query("select set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);
      await expect(
        connectorClient.query("insert into categories (org_id, category_id, name) values ($1, 12345, 'Should be rejected')", [
          OTHER_ORG_ID,
        ]),
      ).rejects.toThrow(/row-level security/i);
    } finally {
      await connectorClient.query("rollback");
    }
  });

  it("an update targeting another company's row affects zero rows, not an error", async () => {
    const categoryId = await anOtherOrgCategoryId();

    await connectorClient.query("begin");
    try {
      await connectorClient.query("select set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);
      const result = await connectorClient.query(
        "update categories set name = 'Hijacked' where org_id = $1 and category_id = $2",
        [OTHER_ORG_ID, categoryId],
      );
      expect(result.rowCount).toBe(0);
    } finally {
      await connectorClient.query("rollback");
    }
  });

  it("a delete targeting another company's row affects zero rows, not an error", async () => {
    const categoryId = await anOtherOrgCategoryId();

    await connectorClient.query("begin");
    try {
      await connectorClient.query("select set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);
      const result = await connectorClient.query("delete from categories where org_id = $1 and category_id = $2", [
        OTHER_ORG_ID,
        categoryId,
      ]);
      expect(result.rowCount).toBe(0);
    } finally {
      await connectorClient.query("rollback");
    }
  });

  it("TRUNCATE is denied outright -- row security never covers it, the revoke does", async () => {
    await expect(connectorClient.query("truncate categories")).rejects.toThrow(/permission denied/i);
  });
});
