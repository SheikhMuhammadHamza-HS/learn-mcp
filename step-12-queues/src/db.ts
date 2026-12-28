import { Client } from "pg";
import { env } from "cloudflare:workers";
import type { TenantContext, TenantRoute } from "./tenant";

// The tenant router. This file is the only place that decides which
// database a company's queries go to; tools just call forTenant(ctx, fn)
// and never see the tier or a binding name (see TENANCY.md).

/** The Hyperdrive connection a company's queries must use. Throws, never falls back to the shared one. */
export function hyperdriveFor(
  tenant: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
  bindings: object,
): Hyperdrive {
  const named = (name: string): Hyperdrive | undefined => {
    const value = (bindings as Record<string, unknown>)[name];
    if (value && typeof value === "object" && typeof (value as Hyperdrive).connectionString === "string") {
      return value as Hyperdrive;
    }
    return undefined;
  };

  if (tenant.tier === "shared") {
    const shared = named("HYPERDRIVE");
    if (!shared) throw new Error("The shared database (HYPERDRIVE) is not configured.");
    return shared;
  }

  // A dedicated company that cannot reach its own database must fail, not
  // quietly use the shared one: that would put its data in the wrong place.
  const name = tenant.databaseBinding;
  if (!name || !/^HYPERDRIVE_[A-Z0-9_]+$/.test(name)) {
    throw new Error("This company's dedicated database is not set up correctly.");
  }
  const dedicated = named(name);
  if (!dedicated) throw new Error("This company's dedicated database is not available on this server.");
  return dedicated;
}

async function openClient(hyperdrive: Hyperdrive): Promise<Client> {
  const client = new Client({ connectionString: hyperdrive.connectionString });
  // Without this listener, node-postgres throws an unhandled "error" event
  // when Neon drops the connection (idle timeout, restart), crashing the
  // whole request instead of letting the tool return a clean error.
  client.on("error", (error) => {
    console.error("pg Client error:", error);
  });
  await client.connect();
  return client;
}

/**
 * Opens one pg.Client on the shared database for the duration of fn, then
 * always closes it. One client per call, not a module-level pool: Workers
 * isolates are stateless between requests (book lesson 17.4), so a
 * hand-rolled pool held in module scope here would just be a worse version
 * of what Hyperdrive already does. Connects through Hyperdrive, as the
 * "connector" role (migration 0005), not the project's owner role.
 *
 * Only for data that belongs to no company (staging.flat_sales) and for the
 * tenants lookup below. Company data always goes through forTenant.
 */
export async function withDb<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = await openClient(hyperdriveFor({ orgId: "", tier: "shared", databaseBinding: null }, env));
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * For every tool that touches a business table (anything carrying org_id):
 * picks the company's database (shared, or its own dedicated one), wraps fn
 * in one transaction and sets the row-level security policies' tenant
 * context from the verified orgId before fn runs. set_config's third
 * argument (true) scopes the setting to this transaction only, so it can
 * never leak to the next request on a pooled connection. The same
 * transaction and the same set_config run on both tiers, so a dedicated
 * database is also protected if a migration ever put two companies in it.
 */
export async function forTenant<T>(ctx: TenantContext, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = await openClient(hyperdriveFor(ctx, env));
  try {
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
  } finally {
    await client.end();
  }
}

/**
 * Which database a company uses, from the tenants table in the shared
 * database. A company with no row is on the shared tier. The company is set
 * for this one transaction, so the row-level policy lets it see only its
 * own row. A failure here throws (the request fails) instead of defaulting
 * to shared, so a dedicated company is never routed to the wrong place.
 */
export async function lookupTenantRoute(orgId: string): Promise<TenantRoute> {
  const client = await openClient(hyperdriveFor({ orgId, tier: "shared", databaseBinding: null }, env));
  try {
    await client.query("begin");
    try {
      await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
      const { rows } = await client.query<{ tier: "shared" | "dedicated"; database_binding: string | null }>(
        "select tier, database_binding from tenants where org_id = $1",
        [orgId],
      );
      await client.query("commit");
      const row = rows[0];
      return row ? { tier: row.tier, databaseBinding: row.database_binding } : { tier: "shared", databaseBinding: null };
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  } finally {
    await client.end();
  }
}
