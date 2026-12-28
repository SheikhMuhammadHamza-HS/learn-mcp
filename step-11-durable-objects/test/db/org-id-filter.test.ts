import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { runMigrations } from "../../scripts/migrate";
import { seedCompany } from "../../scripts/seed-company";
import { createEphemeralBranch, deleteEphemeralBranch, type EphemeralBranch } from "./neon-branch";
import {
  BUSINESS_QUESTIONS,
  describeSchema,
  getSalesSummary,
  listOrders,
  runBusinessQuestion,
  SALES_SUMMARY_GROUPINGS,
} from "../../src/sql";

const DEMO_ORG_ID = "11111111-1111-1111-1111-111111111111";
const OTHER_ORG_ID = "77777777-7777-7777-7777-777777777777";

/**
 * Catches a gap the data matrix (test/tenancy-matrix.test.ts) and
 * row-level security can't: a query that forTenant wraps correctly (so a
 * real request still runs through the RLS-bound "connector" role) but
 * whose own SQL text carries no org_id = $1 filter. RLS alone hides that
 * gap completely -- the connector role's result is RLS-filtered either
 * way, so the matrix passes with or without this bug (see NOTES.md for
 * how this was confirmed). So this check connects as the owner role
 * instead, which migration 0006's FORCE ROW LEVEL SECURITY does not bind
 * (see row-level-security.test.ts's "owner role's BYPASSRLS" block) --
 * here, only the query's own WHERE clause can keep one company's data out
 * of another's answer.
 *
 * The technique: call every exported query function for DEMO_ORG_ID
 * before OTHER_ORG_ID has any rows, then again after seedCompany gives
 * OTHER_ORG_ID a full copy of the same demo data, and assert the two
 * results are identical. A correctly org_id-scoped query's result for one
 * company can never change just because another company gained rows --
 * this generalizes to every query shape (aggregate, grouped, paginated)
 * without hand-maintaining an expected row count per query.
 */
describe("every business-table query filters by org_id in its own SQL, not just via RLS", () => {
  let branch: EphemeralBranch;
  let ownerClient: Client;

  beforeAll(async () => {
    branch = await createEphemeralBranch();
    await runMigrations(branch.databaseUrl);
    ownerClient = new Client({ connectionString: branch.databaseUrl });
    ownerClient.on("error", (error) => console.error("pg Client error in test helper:", error));
    await ownerClient.connect();
  }, 60_000);

  afterAll(async () => {
    await ownerClient?.end();
    if (branch) await deleteEphemeralBranch(branch.branchId);
  });

  async function captureAll() {
    const schema = await describeSchema(ownerClient, DEMO_ORG_ID);
    const questions: Record<string, unknown> = {};
    for (const question of BUSINESS_QUESTIONS) {
      questions[question] = await runBusinessQuestion(ownerClient, question, DEMO_ORG_ID, 25);
    }
    // A high limit so every one of the demo company's orders fits on this
    // one page -- the point is to compare the whole result, not just the
    // first page's edge.
    const orders = await listOrders(ownerClient, DEMO_ORG_ID, {}, undefined, 200);
    const summaries: Record<string, unknown> = {};
    for (const groupBy of SALES_SUMMARY_GROUPINGS) {
      summaries[groupBy] = await getSalesSummary(ownerClient, DEMO_ORG_ID, groupBy, {}, 25);
    }
    return { schema, questions, orders, summaries };
  }

  it("every query's result for the demo company is unchanged once another company has a full copy of the same data", async () => {
    const before = await captureAll();
    await seedCompany(branch.databaseUrl, OTHER_ORG_ID);
    const after = await captureAll();
    expect(after).toEqual(before);
  }, 60_000);
});
