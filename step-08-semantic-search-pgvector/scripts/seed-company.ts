/**
 * Copies the bundled demo company's sample sales data into a real
 * company, so a brand-new signed-in company isn't empty. Reuses the
 * same local ids (customer_id, product_id, ...) under the new org_id --
 * every primary key here is (org_id, local_id), so that's always safe,
 * and on conflict do nothing makes a repeat run harmless.
 *
 * Usage: TARGET_ORG_ID=<your company's id> npm run db:seed-company
 *
 * Find your own company's id by signing in once through this server
 * (Claude, ChatGPT, or the MCP Inspector), then reading it from Better
 * Auth's D1 database, e.g.:
 *   wrangler d1 execute learn-mcp-step-08-auth --remote \
 *     --command "select id, name from organization"
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Must match the id the 3NF migration (0004_sales_3nf.sql) loaded the
// sample data under.
const DEMO_ORG_ID = "11111111-1111-1111-1111-111111111111";

function parseDotEnv(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const vars: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    vars[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return vars;
}

function resolveDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  // The Worker holds no Postgres connection string at all from step 7 on
  // (it reaches Neon only through Hyperdrive) -- so the owner connection
  // string used by scripts lives in its own git-ignored .env.migrate, not
  // in .dev.vars, which wrangler dev also injects into the Worker's env.
  const fromEnvMigrate = parseDotEnv(join(__dirname, "..", ".env.migrate")).DATABASE_URL;
  if (fromEnvMigrate) return fromEnvMigrate;
  throw new Error("DATABASE_URL is not set. Export it or add it to .env.migrate.");
}

/** Exported so tests (or a future onboarding tool) can call it directly. */
/**
 * A company id is a short token of letters, digits, "-" and "_" (Better
 * Auth's ids, or the demo company's uuid). Anything else is refused, so a
 * connection string or other pasted text can never become a company id. The
 * error never repeats the value: it may be a secret.
 */
export function assertLooksLikeCompanyId(value: string): void {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(value)) {
    throw new Error(
      "TARGET_ORG_ID does not look like a company id (8 to 64 letters, digits, - or _). " +
        "Copy the org_id of the company from the auth database, not a connection string. The value is not shown here on purpose.",
    );
  }
}

export async function seedCompany(databaseUrl: string, targetOrgId: string): Promise<void> {
  assertLooksLikeCompanyId(targetOrgId);
  if (targetOrgId === DEMO_ORG_ID) {
    throw new Error("TARGET_ORG_ID must not be the demo company's own id.");
  }
  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (error) => console.error("pg Client error:", error));
  await client.connect();
  try {
    await client.query("begin");

    // Row-level security (migration 0006) forces every business-table
    // read and write through app.tenant_id, even for this script's own
    // owner-role connection -- and a single transaction can only have
    // one tenant_id set at a time. This script spans two: the demo
    // company's rows, being copied FROM, and the target company, being
    // copied TO. So every table is read in full first, under the demo
    // company's own tenant context, then set_config switches once to
    // the target company before anything is written -- an INSERT ...
    // SELECT straight from one org's rows into another's, the way this
    // used to work, can no longer see across that switch in one
    // statement once RLS is on.
    await client.query("select set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);
    const { rows: customers } = await client.query<{ customer_id: number; name: string; email: string; city: string }>(
      "select customer_id, name, email, city from customers where org_id = $1",
      [DEMO_ORG_ID],
    );
    const { rows: categories } = await client.query<{ category_id: number; name: string }>(
      "select category_id, name from categories where org_id = $1",
      [DEMO_ORG_ID],
    );
    const { rows: products } = await client.query<{
      product_id: number;
      category_id: number;
      name: string;
      price: string;
      description: string | null;
    }>(
      "select product_id, category_id, name, price, description from products where org_id = $1",
      [DEMO_ORG_ID],
    );
    const { rows: orders } = await client.query<{ order_id: number; customer_id: number; order_date: string }>(
      "select order_id, customer_id, order_date::text as order_date from orders where org_id = $1",
      [DEMO_ORG_ID],
    );
    const { rows: orderItems } = await client.query<{
      order_id: number;
      product_id: number;
      quantity: number;
      unit_price: string;
    }>("select order_id, product_id, quantity, unit_price from order_items where org_id = $1", [DEMO_ORG_ID]);

    // Parent tables first, so every foreign key the later inserts rely
    // on already exists under the new org_id.
    await client.query("select set_config('app.tenant_id', $1, true)", [targetOrgId]);
    for (const row of customers) {
      await client.query(
        `insert into customers (org_id, customer_id, name, email, city) values ($1, $2, $3, $4, $5)
         on conflict (org_id, customer_id) do nothing`,
        [targetOrgId, row.customer_id, row.name, row.email, row.city],
      );
    }
    for (const row of categories) {
      await client.query(
        `insert into categories (org_id, category_id, name) values ($1, $2, $3)
         on conflict (org_id, category_id) do nothing`,
        [targetOrgId, row.category_id, row.name],
      );
    }
    for (const row of products) {
      await client.query(
        // Migration 0009 added descriptions. A company seeded before it has
        // its products but no descriptions, so a repeat run fills only an
        // empty description and changes nothing else. Embeddings are not
        // copied: npm run embed makes them for each company.
        `insert into products (org_id, product_id, category_id, name, price, description) values ($1, $2, $3, $4, $5, $6)
         on conflict (org_id, product_id) do update set description = excluded.description
         where products.description is null`,
        [targetOrgId, row.product_id, row.category_id, row.name, row.price, row.description],
      );
    }
    for (const row of orders) {
      await client.query(
        `insert into orders (org_id, order_id, customer_id, order_date) values ($1, $2, $3, $4)
         on conflict (org_id, order_id) do nothing`,
        [targetOrgId, row.order_id, row.customer_id, row.order_date],
      );
    }
    for (const row of orderItems) {
      await client.query(
        `insert into order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, $3, $4, $5)
         on conflict (org_id, order_id, product_id) do nothing`,
        [targetOrgId, row.order_id, row.product_id, row.quantity, row.unit_price],
      );
    }

    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const targetOrgId = process.env.TARGET_ORG_ID;
  if (!targetOrgId) {
    console.error("Set TARGET_ORG_ID to the company id to seed, e.g.:");
    console.error("  TARGET_ORG_ID=<your-company-id> npm run db:seed-company");
    process.exitCode = 1;
  } else {
    seedCompany(resolveDatabaseUrl(), targetOrgId)
      .then(() => console.log(`Seeded company ${targetOrgId} with the demo sample data.`))
      .catch((error) => {
        console.error(error);
        process.exitCode = 1;
      });
  }
}
