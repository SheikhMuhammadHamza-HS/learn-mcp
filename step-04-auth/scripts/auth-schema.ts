/**
 * Schema-generation-only config for the Better Auth CLI (`npx auth generate`
 * / `npx auth migrate`). Never imported by the Worker itself.
 *
 * The CLI loads `src/auth.ts` with jiti outside the Workers runtime, so
 * `cloudflare:workers`'s `env` resolves to an inert stub proxy, not real
 * string values — fine for options the CLI never reads, but mcp()'s
 * `resource` option is read eagerly and validated as a string the moment the
 * plugin is constructed, so the stub fails that check immediately (Better
 * Auth's CLI stubs `cloudflare:workers` for exactly this situation; see its
 * own `cloudflare-virtual-modules.ts` comment). This file mirrors
 * src/auth.ts's plugin list with placeholder strings instead, purely so the
 * CLI can read off the schema those plugins need. It is never connected to a
 * real database — run with --adapter kysely --dialect sqlite so the CLI
 * doesn't need one either.
 *
 * Keep this file's plugin list in sync with src/auth.ts by hand; nothing
 * enforces that automatically.
 */
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";

export const auth = betterAuth({
  // A throwaway in-memory SQLite database (Node's built-in node:sqlite, no
  // extra dependency) — real enough for Better Auth's Kysely adapter to
  // introspect and generate against, never touched by the actual Worker.
  database: new DatabaseSync(":memory:"),
  baseURL: "http://localhost:8787",
  secret: "schema-generation-only-not-a-real-secret",
  emailAndPassword: { enabled: true },
  plugins: [
    organization({ creatorRole: "admin" }),
    jwt({ disableSettingJwtHeader: true }),
    mcp({
      loginPage: "/sign-in",
      consentPage: "/consent",
      resource: "http://localhost:8787/mcp",
      allowDynamicClientRegistration: true,
    }),
    cimd({
      // The CLI never calls this; a dummy satisfies the required option.
      fetchClientMetadataResource: fetch,
      metadataProfile: "mcp-2026-07-28",
    }),
  ],
});
