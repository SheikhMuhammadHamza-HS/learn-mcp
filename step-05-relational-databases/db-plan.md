# Plan: Add Neon Postgres as step-05's business database

## Context

`step-05-relational-databases/` is a copy of step-04: auth in D1, KV-backed notes tools. This plan covers only connecting the Worker to Neon, a migration runner, and a real-database test strategy. It does **not** touch the notes tools or design the sales schema/tools — those are later prompts.

The Neon project (`step-05-ccdv-bootcamp`) has a `step-05` branch (this step's, the root) and a `dev` branch (its child, to experiment on).

## 0. First: prove `pg` can reach Neon from inside a Worker

Before building anything on top of it, add one throwaway Workers-pool test (`test/db-smoke.test.ts`) that opens a `pg.Client` with `DATABASE_URL` (pointed at the `dev` branch via `.dev.vars`, same way `BETTER_AUTH_SECRET` already flows into tests) and runs `SELECT 1`. This is the one real unknown in this plan: whether `pg`'s raw TCP wire protocol works over a Workers outbound socket without Hyperdrive in the way the Neon-Cloudflare guide describes.

**If it fails:** switch to Neon's serverless driver (`@neondatabase/serverless`), which talks to Neon over HTTP/WebSocket instead of a raw socket and is guaranteed to work in any edge runtime, and note the trade-off: step 6 (Hyperdrive) needs a standard wire-protocol driver, so that fallback would mean switching back to `pg` at that point. Don't build `db.ts`, the migration runner, or anything else until this check passes.

## Decisions, and why

### 1. `pg`, connecting directly to Neon — no Hyperdrive yet

Hyperdrive is step 6. `src/db.ts` exports `withDb<T>(fn): Promise<T>`: opens one `pg.Client` per call, attaches `client.on("error", ...)` before connecting (so a dropped connection is logged, not an unhandled crash), always `client.end()`s in `finally`. One client per request, not a module pool — Workers isolates are stateless between requests, and a hand-rolled pool would just be a worse version of what Hyperdrive adds in step 6.

### 2. `DATABASE_URL` in `.dev.vars` / Wrangler secret only

Same pattern as `BETTER_AUTH_SECRET`: `wrangler secret put DATABASE_URL` for the deployed Worker (pointed at the `step-05` branch), `.dev.vars` (git-ignored, pointed at `dev`) for `wrangler dev`, placeholder in `.dev.vars.example`. Nothing else goes in `.dev.vars`.

### 3. Notes tools stay as they are — for now

`list_notes`/`get_note`/`create_note`/`delete_note`, the `note://` resource, `summarize_notes`, the `NOTES` binding, and their tests are untouched in this change. They're removed in the same change that adds the sales tools (prompt 6), not before — so the server is never left without a working set of tools mid-step.

### 4. A migration runner: `db/migrations/*.sql` + `scripts/migrate.ts`

A small script, not a framework — AGENTS.md wants migrations as committed SQL files, and the step is teaching numbered migrations directly (lesson 19.6).

- `db/migrations/0001_*.sql`, … — plain forward-only SQL, numbered like the D1 auth migration already is.
- `schema_migrations(filename text primary key, applied_at timestamptz not null default now())`, created if missing.
- `scripts/migrate.ts` exports `runMigrations(databaseUrl: string): Promise<void>` (so tests call it directly) plus a CLI entry point reading `DATABASE_URL` from `process.env` (so `DATABASE_URL=<branch-url> npm run db:migrate` targets any branch).
- Each pending file's SQL + its tracking insert run in one `BEGIN…COMMIT`; stops at the first failure.
- **Run with plain `node scripts/migrate.ts`** (`"db:migrate"` in `package.json`) — no `tsx`/`ts-node`. This needs a Node version with built-in TypeScript type-stripping enabled by default: **Node 23.6+ (unflagged)**; older Node needs `--experimental-strip-types` or doesn't support it at all. Checked: this machine's `node -v` is `v24.22.1`, and a plain `.ts` file with a type annotation ran directly with no flag — confirmed working.

### 5. Tests: migration/SQL tests in plain Node, tool tests stay in the Workers pool

- `test/db/neon-branch.ts`: creates an ephemeral Neon branch (child of `step-05`) via Neon's REST API for each test run, using `NEON_API_KEY`/`NEON_PROJECT_ID`; deletes it in `afterAll`, even on failure.
- These two secrets live in a **separate git-ignored file, `.env.test`** (with a committed `.env.test.example` placeholder) — **not** `.dev.vars`, because `wrangler dev` passes `.dev.vars` into the Worker, and these are test-harness-only credentials the Worker itself must never see. `.gitignore` has `!.env.test.example` added so that placeholder can still be committed.
- `vitest.config.ts` gets a second project (plain Node environment) for `test/db/*.test.ts` — these test `runMigrations` and raw SQL directly against the ephemeral branch, nothing Workers-specific. **Every other test file** (the existing `tenancy.test.ts`, `cimd-fetch.test.ts`, the notes tests, and later the sales-tool tests) **stays in the `@cloudflare/vitest-plugin` Workers pool**, unchanged.

## Files touched (this plan's scope)

- `test/db-smoke.test.ts` (new, §0 — may be deleted once `db.ts` has real coverage)
- `src/db.ts` (new)
- `.dev.vars` / `.dev.vars.example` — add `DATABASE_URL`
- `.env.test` / `.env.test.example` (new) — `NEON_API_KEY`, `NEON_PROJECT_ID`
- `.gitignore` — add `!.env.test.example`
- `db/migrations/` (new, empty — prompt 4 adds the first file)
- `scripts/migrate.ts` (new)
- `package.json` — add `"db:migrate"` script
- `test/db/neon-branch.ts`, `test/db/migrate.test.ts` (new)
- `vitest.config.ts` — add the second (plain Node) project

**Not touched:** `src/index.ts`, `wrangler.jsonc`'s `kv_namespaces`, any notes test file.

## Verification

- `npm run db:migrate` against `dev` applies cleanly on an empty database, is a no-op on a second run.
- `npm test` runs the smoke test and the migration suite against a fresh branch it creates and deletes itself (confirmed via the Neon console/API: no stray branches after a run, including a deliberately failed one), and the existing Workers-pool tests (notes, tenancy, cimd-fetch) still pass untouched.
- `npm run typecheck` passes with `src/db.ts` and `scripts/migrate.ts` added.
