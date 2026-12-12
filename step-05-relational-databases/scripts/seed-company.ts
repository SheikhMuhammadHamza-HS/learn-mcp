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
 *   wrangler d1 execute learn-mcp-step-05-auth --remote \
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
  const fromDevVars = parseDotEnv(join(__dirname, "..", ".dev.vars")).DATABASE_URL;
  if (fromDevVars) return fromDevVars;
  throw new Error("DATABASE_URL is not set. Export it or add it to .dev.vars.");
}

/** Exported so tests (or a future onboarding tool) can call it directly. */
export async function seedCompany(databaseUrl: string, targetOrgId: string): Promise<void> {
  if (targetOrgId === DEMO_ORG_ID) {
    throw new Error("TARGET_ORG_ID must not be the demo company's own id.");
  }
  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (error) => console.error("pg Client error:", error));
  await client.connect();
  try {
    await client.query("begin");
    // Parent tables first, so every foreign key the later inserts rely
    // on already exists under the new org_id.
    await client.query(
      `insert into customers (org_id, customer_id, name, email, city)
       select $1, customer_id, name, email, city from customers where org_id = $2
       on conflict (org_id, customer_id) do nothing`,
      [targetOrgId, DEMO_ORG_ID],
    );
    await client.query(
      `insert into categories (org_id, category_id, name)
       select $1, category_id, name from categories where org_id = $2
       on conflict (org_id, category_id) do nothing`,
      [targetOrgId, DEMO_ORG_ID],
    );
    await client.query(
      `insert into products (org_id, product_id, category_id, name, price)
       select $1, product_id, category_id, name, price from products where org_id = $2
       on conflict (org_id, product_id) do nothing`,
      [targetOrgId, DEMO_ORG_ID],
    );
    await client.query(
      `insert into orders (org_id, order_id, customer_id, order_date)
       select $1, order_id, customer_id, order_date from orders where org_id = $2
       on conflict (org_id, order_id) do nothing`,
      [targetOrgId, DEMO_ORG_ID],
    );
    await client.query(
      `insert into order_items (org_id, order_id, product_id, quantity, unit_price)
       select $1, order_id, product_id, quantity, unit_price from order_items where org_id = $2
       on conflict (org_id, order_id, product_id) do nothing`,
      [targetOrgId, DEMO_ORG_ID],
    );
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
