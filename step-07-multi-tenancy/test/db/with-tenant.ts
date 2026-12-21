import type { Client } from "pg";

/**
 * Runs fn inside one transaction with app.tenant_id set to orgId, then
 * commits -- the same shape src/db.ts's forTenant uses for every real MCP
 * tool call. Needed here too, from migration 0006 on: FORCE ROW LEVEL
 * SECURITY applies to every role, this test file's owner-role connection
 * included, so a business-table read or write with no tenant context set
 * now sees (or writes) nothing at all, regardless of org_id. These tests
 * open their own pg.Client directly rather than going through the Worker
 * (there is no env.HYPERDRIVE here), so they need their own copy of this
 * helper instead of importing forTenant, which depends on it.
 */
export async function withTenant<T>(client: Client, orgId: string, fn: () => Promise<T>): Promise<T> {
  await client.query("begin");
  try {
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn();
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}
