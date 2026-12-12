import { Client } from "pg";
import { env } from "cloudflare:workers";

/**
 * Opens one pg.Client for the duration of fn, then always closes it. One
 * client per call, not a module-level pool: Workers isolates are stateless
 * between requests (book lesson 17.4), so a hand-rolled pool held in module
 * scope here would just be a worse version of what Hyperdrive adds properly
 * in step 6. See db-plan.md for the full reasoning.
 */
export async function withDb<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL });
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
