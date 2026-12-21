/**
 * Applies the numbered SQL files in db/migrations/ to a Postgres database,
 * in order, once each — tracked in a schema_migrations table. Plain SQL
 * files and a small script, not a migration framework: AGENTS.md wants
 * Neon schema changes as committed migration files, and this step is
 * teaching numbered migrations directly (book lesson 19.6).
 *
 * Usage: DATABASE_URL=<connection string> npm run db:migrate
 * With no DATABASE_URL set, falls back to the value in .env.migrate, a
 * git-ignored file separate from .dev.vars -- the Worker reaches Neon only
 * through Hyperdrive from step 7 on and must never see the owner
 * connection string, but .dev.vars is also what `wrangler dev` injects
 * into the Worker's own env, so the owner string for this script lives
 * in its own file instead.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, "..", "db", "migrations");

export function parseDotEnv(path: string): Record<string, string> {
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
  const fromEnvMigrate = parseDotEnv(join(__dirname, "..", ".env.migrate")).DATABASE_URL;
  if (fromEnvMigrate) return fromEnvMigrate;
  throw new Error(
    "DATABASE_URL is not set. Export it (DATABASE_URL=... npm run db:migrate) " +
      "or add it to .env.migrate for a local run.",
  );
}

function pendingMigrations(migrationsDir: string, applied: ReadonlySet<string>): string[] {
  if (!existsSync(migrationsDir)) return [];
  return readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .filter((name) => !applied.has(name));
}

/**
 * Exported so tests can migrate a throwaway database directly, with no
 * subprocess, and point at a fixtures directory instead of the real
 * db/migrations/.
 */
export async function runMigrations(databaseUrl: string, migrationsDir: string = MIGRATIONS_DIR): Promise<void> {
  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (error) => console.error("pg Client error:", error));
  await client.connect();
  try {
    await client.query(
      `create table if not exists schema_migrations (
         filename text primary key,
         applied_at timestamptz not null default now()
       )`,
    );
    const { rows } = await client.query<{ filename: string }>("select filename from schema_migrations");
    const applied = new Set(rows.map((row) => row.filename));
    const pending = pendingMigrations(migrationsDir, applied);
    if (pending.length === 0) {
      console.log("No pending migrations.");
      return;
    }
    for (const filename of pending) {
      const sql = readFileSync(join(migrationsDir, filename), "utf8");
      console.log(`Applying ${filename}...`);
      try {
        await client.query("begin");
        await client.query(sql);
        await client.query("insert into schema_migrations (filename) values ($1)", [filename]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        console.error(`Migration ${filename} failed; stopping before any later file.`);
        throw error;
      }
    }
    console.log(`Applied ${pending.length} migration(s).`);
  } finally {
    await client.end();
  }
}

// CLI entry point: only runs when this file is executed directly
// (`node scripts/migrate.ts`), not when runMigrations is imported by a test.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runMigrations(resolveDatabaseUrl())
    .then(() => console.log("Done."))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
