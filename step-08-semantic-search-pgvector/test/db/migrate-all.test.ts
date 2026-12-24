import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { migrateAll, ownerUrlVariable } from "../../scripts/migrate-all";
import { runMigrations } from "../../scripts/migrate";
import { createEphemeralBranch, deleteEphemeralBranch, type EphemeralBranch } from "./neon-branch";

// Two ephemeral Neon branches play the shared database and one dedicated
// database. Needs NEON_API_KEY and NEON_PROJECT_ID like the other db tests.
let shared: EphemeralBranch;
let dedicated: EphemeralBranch;
let probeDir: string;

async function tableExists(url: string, table: string): Promise<boolean> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query("select to_regclass($1) as found", [table]);
    return rows[0].found !== null;
  } finally {
    await client.end();
  }
}

async function query(url: string, sql: string, params: unknown[] = []): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(sql, params);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  shared = await createEphemeralBranch();
  dedicated = await createEphemeralBranch();
  // Make sure the shared database has the tenants table (0007), whatever
  // state its parent branch is in, then register a dedicated company.
  await runMigrations(shared.databaseUrl);
  // The branch is a copy of step-08, which now lists the dedicated test
  // companies of test/tenancy/. This throwaway copy must start with none, so
  // only the company registered below is migrated.
  await query(shared.databaseUrl, "delete from tenants");
  await query(
    shared.databaseUrl,
    "insert into tenants (org_id, tier, database_binding) values ($1, 'dedicated', 'HYPERDRIVE_TESTCO')",
    ["test-dedicated-company"],
  );
  // A new migration that neither database has yet.
  probeDir = mkdtempSync(join(tmpdir(), "migrate-all-"));
  writeFileSync(join(probeDir, "9001_router_probe.sql"), "create table router_probe (id int primary key);");
}, 90_000);

afterAll(async () => {
  if (shared) await deleteEphemeralBranch(shared.branchId);
  if (dedicated) await deleteEphemeralBranch(dedicated.branchId);
});

describe("migrateAll", () => {
  it("names the variable that holds a dedicated database's connection string", () => {
    expect(ownerUrlVariable("HYPERDRIVE_ENTERPRISE")).toBe("DATABASE_URL_ENTERPRISE");
  });

  it("fails loudly, after migrating the shared database, when a dedicated database has no connection string", async () => {
    await expect(
      migrateAll({ sharedUrl: shared.databaseUrl, ownerUrlFor: () => undefined, migrationsDir: probeDir }),
    ).rejects.toThrow(/HYPERDRIVE_TESTCO.*DATABASE_URL_TESTCO/s);
    expect(await tableExists(shared.databaseUrl, "router_probe")).toBe(true);
    expect(await tableExists(dedicated.databaseUrl, "router_probe")).toBe(false);
  });

  it("applies the same migration to the shared and the dedicated database", async () => {
    await migrateAll({
      sharedUrl: shared.databaseUrl,
      ownerUrlFor: (binding) => (binding === "HYPERDRIVE_TESTCO" ? dedicated.databaseUrl : undefined),
      migrationsDir: probeDir,
    });
    expect(await tableExists(shared.databaseUrl, "router_probe")).toBe(true);
    expect(await tableExists(dedicated.databaseUrl, "router_probe")).toBe(true);
  });

  it("is safe to run again", async () => {
    await migrateAll({
      sharedUrl: shared.databaseUrl,
      ownerUrlFor: () => dedicated.databaseUrl,
      migrationsDir: probeDir,
    });
  });
});

describe("the tenants table", () => {
  it("rejects a dedicated company with no database, a shared one with a database, and a non-Hyperdrive name", async () => {
    await expect(
      query(shared.databaseUrl, "insert into tenants (org_id, tier) values ('bad-1', 'dedicated')"),
    ).rejects.toThrow();
    await expect(
      query(
        shared.databaseUrl,
        "insert into tenants (org_id, tier, database_binding) values ('bad-2', 'shared', 'HYPERDRIVE_X')",
      ),
    ).rejects.toThrow();
    await expect(
      query(
        shared.databaseUrl,
        "insert into tenants (org_id, tier, database_binding) values ('bad-3', 'dedicated', 'AUTH_DB')",
      ),
    ).rejects.toThrow();
  });
});
