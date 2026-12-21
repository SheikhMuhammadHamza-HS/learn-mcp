import { Client } from "pg";
import { env } from "cloudflare:workers";
import type { TenantContext } from "./tenant";

/**
 * Opens one pg.Client for the duration of fn, then always closes it. One
 * client per call, not a module-level pool: Workers isolates are stateless
 * between requests (book lesson 17.4), so a hand-rolled pool held in module
 * scope here would just be a worse version of what Hyperdrive already does.
 * Connects through Hyperdrive, as the "connector" role (migration 0005),
 * not the project's owner role — creating a client per request is cheap
 * because Hyperdrive, not this client, holds the real connection pool.
 */
export async function withDb<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  // Without this listener, node-postgres throws an unhandled "error" event
  // when Neon drops the connection (idle timeout, restart), crashing the
  // whole request instead of letting the tool return a clean error.
  client.on("error", (error) => {
    console.error("pg Client error:", error);
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * Like withDb, but for every tool that touches a business table (anything
 * carrying org_id): wraps fn in one transaction and sets the row-level
 * security policies' tenant context from the caller's own verified orgId
 * before fn runs. set_config's third argument (true) scopes the setting
 * to this transaction only, so it can never leak to the next request on a
 * pooled connection (Hyperdrive, or Neon's own pooler) — see the step's
 * Neon connection-pooling docs. Takes the whole TenantContext, not a bare
 * orgId, so a future check that also needs ctx.userId or ctx.role doesn't
 * mean changing every call site's signature again.
 */
export async function forTenant<T>(ctx: TenantContext, fn: (client: Client) => Promise<T>): Promise<T> {
  return withDb(async (client) => {
    await client.query("begin");
    try {
      await client.query("select set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      const result = await fn(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}
