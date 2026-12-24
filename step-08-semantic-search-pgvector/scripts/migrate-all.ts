/**
 * Applies db/migrations/ to the shared database and then to every dedicated
 * tenant database, so every company's database always has the same schema.
 *
 * The shared database lists the dedicated ones: each `tenants` row with tier
 * 'dedicated' names a Hyperdrive binding (HYPERDRIVE_<NAME>). This script
 * needs the owner connection string for each of them, found under the
 * matching name DATABASE_URL_<NAME> in the environment or in .env.migrate
 * (git-ignored), for example HYPERDRIVE_ENTERPRISE -> DATABASE_URL_ENTERPRISE.
 * The shared one is DATABASE_URL, as for `npm run db:migrate`.
 *
 * Usage: npm run db:migrate:all
 *
 * If a dedicated database has no connection string, or fails, the script
 * still migrates the others and then exits with an error naming each one,
 * so a missing database is never skipped silently.
 */
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";
import { parseDotEnv, runMigrations } from "./migrate.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface MigrateAllOptions {
  /** Owner connection string of the shared database (the one with the tenants table). */
  sharedUrl: string;
  /** Owner connection string for a dedicated database's binding name, or undefined if unknown. */
  ownerUrlFor: (binding: string) => string | undefined;
  /** Defaults to db/migrations/. Tests point it at a fixtures directory. */
  migrationsDir?: string;
}

/** HYPERDRIVE_ENTERPRISE -> DATABASE_URL_ENTERPRISE */
export function ownerUrlVariable(binding: string): string {
  return `DATABASE_URL_${binding.replace(/^HYPERDRIVE_/, "")}`;
}

async function listDedicatedBindings(sharedUrl: string): Promise<string[]> {
  const client = new Client({ connectionString: sharedUrl });
  client.on("error", (error) => console.error("pg Client error:", error));
  await client.connect();
  try {
    // The owner role is exempt from the tenants policy (ENABLE, not FORCE,
    // in migration 0007), so this sees every company's row.
    const { rows } = await client.query<{ database_binding: string }>(
      "select distinct database_binding from tenants where tier = 'dedicated' order by database_binding",
    );
    return rows.map((row) => row.database_binding);
  } finally {
    await client.end();
  }
}

export async function migrateAll(options: MigrateAllOptions): Promise<void> {
  console.log("Shared database:");
  await runMigrations(options.sharedUrl, options.migrationsDir);

  const failures: string[] = [];
  for (const binding of await listDedicatedBindings(options.sharedUrl)) {
    console.log(`Dedicated database ${binding}:`);
    const url = options.ownerUrlFor(binding);
    if (!url) {
      failures.push(`${binding}: no owner connection string (set ${ownerUrlVariable(binding)})`);
      continue;
    }
    try {
      await runMigrations(url, options.migrationsDir);
    } catch (error) {
      failures.push(`${binding}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`Some tenant databases were not migrated:\n- ${failures.join("\n- ")}`);
  }
}

function loadCliOptions(): MigrateAllOptions {
  const fromFile = parseDotEnv(join(__dirname, "..", ".env.migrate"));
  const lookup = (name: string) => process.env[name] ?? fromFile[name];
  const sharedUrl = lookup("DATABASE_URL");
  if (!sharedUrl) {
    throw new Error("DATABASE_URL is not set. Export it or add it to .env.migrate.");
  }
  return { sharedUrl, ownerUrlFor: (binding) => lookup(ownerUrlVariable(binding)) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  migrateAll(loadCliOptions())
    .then(() => console.log("Done."))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
