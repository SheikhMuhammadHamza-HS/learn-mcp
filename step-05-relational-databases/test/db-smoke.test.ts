import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { Client } from "pg";

// Throwaway check for db-plan.md §0: proves pg's raw TCP wire protocol can
// reach Neon from inside the Workers runtime, before anything (src/db.ts,
// the migration runner) gets built on top of that assumption. Safe to
// delete once src/db.ts has real tool coverage.
describe("Neon connectivity", () => {
  it("runs SELECT 1 over pg from inside a Worker", async () => {
    const client = new Client({ connectionString: env.DATABASE_URL });
    client.on("error", (error) => {
      console.error("pg Client error during smoke test:", error);
    });
    await client.connect();
    try {
      const result = await client.query("select 1 as one");
      expect(result.rows[0]).toEqual({ one: 1 });
    } finally {
      await client.end();
    }
  });
});
