import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { runMigrations } from "../../scripts/migrate";
import { createEphemeralBranch, deleteEphemeralBranch, type EphemeralBranch } from "./neon-branch";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OK_FIXTURES = join(__dirname, "fixtures", "ok");
const BROKEN_FIXTURES = join(__dirname, "fixtures", "broken");

// One ephemeral branch for this whole file, a child of step-05, created and
// destroyed by this test run — never the step's real step-05 or dev branch.
let branch: EphemeralBranch;

beforeAll(async () => {
  branch = await createEphemeralBranch();
}, 30_000);

afterAll(async () => {
  if (branch) await deleteEphemeralBranch(branch.branchId);
});

async function query<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
  const client = new Client({ connectionString: branch.databaseUrl });
  // Without this, a dropped connection throws unhandled and can take the
  // whole test worker down instead of just failing this one call — same
  // reason src/db.ts's withDb attaches one.
  client.on("error", (error) => console.error("pg Client error in test helper:", error));
  await client.connect();
  try {
    return (await client.query<T>(sql)).rows;
  } finally {
    await client.end();
  }
}

describe("runMigrations", () => {
  it("applies pending migrations in order, in a real database", async () => {
    await runMigrations(branch.databaseUrl, OK_FIXTURES);
    const rows = await query<{ id: number; name: string }>("select id, name from widgets order by id");
    expect(rows).toEqual([{ id: 1, name: "widget-one" }]);
  });

  it("is a no-op the second time nothing is pending", async () => {
    await runMigrations(branch.databaseUrl, OK_FIXTURES);
    const [{ count }] = await query<{ count: number }>("select count(*)::int as count from widgets");
    expect(count).toBe(1); // unchanged — 0002 did not insert a second time
  });

  it("rolls back a whole migration file when one of its statements fails", async () => {
    await expect(runMigrations(branch.databaseUrl, BROKEN_FIXTURES)).rejects.toThrow();

    // The CREATE TABLE earlier in the same file must have rolled back too —
    // this is the real-Postgres behavior (transactional DDL) a mocked
    // pg.Client could never exercise.
    const [{ exists }] = await query<{ exists: string | null }>(
      "select to_regclass('gadgets') as exists",
    );
    expect(exists).toBeNull();

    const tracked = await query<{ filename: string }>(
      "select filename from schema_migrations where filename = '0001_create_gadgets.sql'",
    );
    expect(tracked).toEqual([]);
  });
});
