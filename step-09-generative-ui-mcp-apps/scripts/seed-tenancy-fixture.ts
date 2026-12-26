/**
 * Adds the dedicated test companies of the cross-tenant suite
 * (test/tenancy/) to the tenants table of the shared database, so the
 * tenant router sends them to the dedicated database.
 *
 * Needs the OWNER connection string of the shared database: DATABASE_URL
 * in the environment or in .env.migrate (git-ignored), the same one
 * `npm run db:migrate` uses. Safe to run again: it updates the rows.
 *
 * Usage, in this order:
 *   npm run db:seed-tenancy-fixture   (adds the tenants rows)
 *   npm run db:migrate:all            (migrates the dedicated database too)
 *   npm test
 */
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";
import { DEDICATED_BINDING, DEDICATED_FIXTURES } from "../test/tenancy/fixture.ts";
import { parseDotEnv } from "./migrate.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

export async function seedTenancyFixture(sharedOwnerUrl: string): Promise<string[]> {
  const client = new Client({ connectionString: sharedOwnerUrl });
  client.on("error", (error) => console.error("pg Client error:", error));
  await client.connect();
  try {
    const orgIds = Object.values(DEDICATED_FIXTURES);
    for (const orgId of orgIds) {
      await client.query(
        `insert into tenants (org_id, tier, database_binding) values ($1, 'dedicated', $2)
         on conflict (org_id) do update set tier = excluded.tier, database_binding = excluded.database_binding`,
        [orgId, DEDICATED_BINDING],
      );
    }
    return orgIds;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const url = process.env.DATABASE_URL ?? parseDotEnv(join(__dirname, "..", ".env.migrate")).DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set. Export it or add it to .env.migrate.");
    process.exitCode = 1;
  } else {
    seedTenancyFixture(url)
      .then((orgIds) => console.log(`Dedicated test companies ready: ${orgIds.join(", ")}`))
      .catch((error) => {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
      });
  }
}
