# TENANCY.md: how Stockroom keeps companies apart

Decision record for step 7. It says which isolation model each kind of company gets, why, and where the server must carry the tenant context.

Sources: [Neon: multitenancy](https://neon.com/docs/guides/multitenancy), book lessons [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/) and [19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/).

## Decision

- **Default (tier `shared`):** every company starts in shared tables with row-level security (RLS) forced on every business table. This serves most companies.
- **Enterprise (tier `dedicated`):** a company that insists on its own database gets a dedicated Neon database, reached through its own Hyperdrive config.
- **Not used:** schema per tenant. Neon does not recommend it for SaaS, and it gives neither the cheap onboarding of shared tables nor the isolation of a separate database.
- **Moving a company** from shared to dedicated needs a written reason (a contract, data residency, a size that slows others, its own backup schedule). It never happens automatically.

## Comparison

| Criterion | Shared schema + RLS | Schema per tenant | Database (or Neon project) per tenant |
|---|---|---|---|
| Isolation | A policy on every row, forced for the table owner, with the company set per transaction. A forgotten `WHERE` still returns only the caller's rows. | Only the connection's `search_path` keeps companies apart. A wrong path reads another company. | Strongest. A connection to another company's data does not exist. |
| Cost per extra company | A few rows. | A set of tables. | A database or project. Scale-to-zero makes idle ones close to free. |
| Migrations | Run once. | Run once per schema. | Run once per database, so a fleet runner is needed. |
| Noisy neighbours | A real risk: one heavy query slows everyone. | Same compute, same risk. | Separate compute, so none. |
| Backups and restore | Whole database. One company is restored by exporting its `org_id` rows. | Dump one schema. No instant per-company point-in-time recovery. | Per-company point-in-time recovery, without touching others. |
| Compliance and region | Hard to promise one region or separate keys for one company. | Same region as the rest. | Own region, own export and delete, an easy audit story. |
| Limits that bite | Large shared tables need tuning. | Thousands of schemas strain the catalog. | Connection limits, a project quota (Neon: Launch 100, Scale 1,000) and a bill per database. |
| Best for | Most companies. | Rarely. | The enterprise tier. |

Neon implements "database per tenant" as one Neon project per tenant. This step keeps the enterprise tier to one dedicated Neon database per company.

## Rules that follow

1. The company comes only from the verified token, chosen when the user connects. There is no switch-company tool.
2. Membership and role are re-read from the database on every request, so removal or demotion works on the next call.
3. Every tool call runs in one transaction that sets `set_config('app.tenant_id', $1, true)` (transaction-local), as the book's lesson 19.9 requires.
4. The connector role has no `BYPASSRLS`, and Hyperdrive query caching is off.
5. No tool, resource or prompt takes a company or user ID as input.
6. Only the tenant router picks a database. Tools never know the tier.
7. Migrations run against every tenant database with the same numbered files.
8. An invitation is accepted only by a signed-in user whose verified email matches it. The server sends no email. (Confirmed when prompt 5 is built.)

## How routing works (prompt 4)

- The `tenants` table (migration 0007) lives in the shared database: `org_id`, `tier`, `database_binding`. A company with no row is on the shared tier. A dedicated company's row names a Hyperdrive binding such as `HYPERDRIVE_ENTERPRISE`.
- A company reads only its own row (row-level security, set per transaction). The owner role used by migrations can list every row.
- On every request, after the membership check, `lookupTenantRoute` reads that row and the tier goes into the tenant context. If the lookup fails, the request fails with 503. It never defaults to shared.
- `forTenant(ctx, fn)` in `src/db.ts` is the router. It picks the shared `HYPERDRIVE` binding or the company's own, then runs the same transaction and `set_config` on both. A dedicated company whose binding is missing or badly named gets an error, never the shared database.
- Tool code only calls `forTenant`. A test fails if tool code mentions the tier, a binding or Hyperdrive.
- A dedicated database is a separate Neon project, so its roles and compute are its own and the same numbered migrations apply unchanged. `npm run db:migrate:all` migrates the shared database and then every dedicated one listed in `tenants`, using `DATABASE_URL_<NAME>` from `.env.migrate`.
- Adding a dedicated company: create its Neon project, migrate it, add a Hyperdrive config (caching off) and a binding in `wrangler.jsonc`, insert its `tenants` row, then deploy. Bindings are fixed at deploy time, so a new dedicated company needs a deploy.

## Companies, members and settings (prompt 5)

**Choosing the company.** A user who belongs to one company goes straight to consent. A user who belongs to several is sent to `/select-company` after sign-in and picks one. It is stamped into the token as the consent's reference, and the token speaks for that company for its whole life. `list_my_companies` says which one this connection is in and tells the user to disconnect and connect again to work in another. No tool changes it.

**Settings.** `company_settings` (migration 0008) holds currency, fiscal year start month and the large-sale threshold, one row per company, in the company's own database with forced row-level security. `get_company_settings` is open to members, `update_company_settings` is admin-only. Reads are cached in Workers KV under `org:<orgId>:settings` for five minutes, and the entry is deleted after an update commits. KV is eventually consistent, so another location can serve the old value for up to about a minute after an update.

**Members.** Better Auth's organization endpoints expect a browser session, so `invite_member` and `remove_member` write through Better Auth's database adapter and check the caller's admin role themselves. People are named by email, never by user ID. Removing a member takes effect on their next call because membership is re-read on every request. The last admin and yourself cannot be removed.

**The invitation limit.** The server sends no email. `invite_member` returns a link, `/accept-invitation?id=<invitationId>`, which the admin passes to the person. The invitation is accepted only by a signed-in user whose email matches the invitation and is verified (`emailVerified`). Anyone can sign up with any address, so accepting on an unverified match would let a stranger take another person's invitation. The consequence: with email and password sign-up, which sends no verification email, no one can accept an invitation until their address is verified some other way. A single sign-on provider that verifies email (prompt 6) is the intended way. The invitation ID is a bearer secret, so an admin should send it only to the person invited. An invitation lasts seven days.

## Where this server touches company data, and the plan

| # | Place | Today | Plan |
|---|---|---|---|
| 1 | `/mcp` entry (`requireMcpAuth` callback in `src/index.ts`) | Reads `orgId` from the token, looks up the role in D1 on every request, builds `CallerContext`. | A `tenant` module resolves `{ orgId, userId, role, tier }` once. The tier comes from the `tenants` table. A removed member gets 403. |
| 2 | Token claim (`customAccessTokenClaims` in `src/auth.ts`) | Takes the user's oldest membership. | The user picks the company when connecting. A token speaks for one company for its whole life. |
| 3 | `forTenant` and `withDb` (`src/db.ts`) | One `HYPERDRIVE` binding, a new client per call, `set_config` per transaction. | Becomes the tenant router: takes the context, picks the shared or dedicated binding by tier, same transaction and `set_config` on both. |
| 4 | Tools `describe_schema`, `answer_business_question`, `list_orders`, `get_sales_summary`, `create_order` | Call `forTenant(caller, ...)` and pass `caller.orgId` into SQL. | Receive the tenant context, call the router, never see the tier. The `org_id` filter stays as a second guard. |
| 5 | Tool `compare_designs` | Normalized half through `forTenant`, flat half through `withDb` on shared `staging.flat_sales`. | The flat half stays on the shared database for every tier. It is the one non-tenant read (teaching data with no `org_id`). A test checks it holds no company data. |
| 6 | Tool `list_company_members` | Queries D1 with `caller.orgId`, admin check inline. | Same query through the tenant context. The admin check moves to one `requireAdmin(ctx)` helper. |
| 7 | New tools `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member` | Do not exist. | Context only from the module, admin checks through the helper, no `org_id` or `user_id` input. Invite and remove write through Better Auth's database adapter inside the tenant context. |
| 8 | Resources | None registered. | A resource resolves the company from the context, never from its URI. The cross-tenant suite still probes guessed URIs. |
| 9 | Prompts | None registered. | No prompt takes a company argument. |
| 10 | Workers KV | No binding yet. | Add one (done: `SETTINGS`). Every key is built with `tenantKey(ctx, ...parts)`, giving `org:<orgId>:...`. First use: `org:<orgId>:settings`, cleared on update. Never a key built from tool input. |
| 11 | Durable Objects, queues, Workflows, tasks, events | Not present yet. | Define `tenantObjectName(ctx)` and `TenantEnvelope { orgId, userId, requestId }` now for steps 11 to 15. A handler re-checks membership before touching data. |
| 12 | Logs (`console.error` in `src/db.ts` and `create_order`) | Free text with no company field. | One log helper adds `org:<orgId>` and `requestId`. Never log SQL, connection strings or row values. |
| 13 | Auth database (D1) | Auth data only, keyed by organization ID. | Stays the one source of membership and roles for both tiers. A dedicated company gets no D1 of its own. |
| 14 | Migrations and seed scripts | Run against one database from `.env.migrate`. | A new npm script loops over every database listed in `tenants`. |
| 15 | Tests | `test/tenancy.test.ts`, `test/tenancy-matrix.test.ts`, `test/db/*`. | Done: `test/tenancy/` has two companies (one shared, one dedicated) and every attempt from prompt 7. See the results section below. |
| 16 | Queue `learn-mcp-step-12-order-imports` and its dead-letter queue (step 12) | Not present before step 12. | `bulk_import_orders` (admin only) records the import under the caller's company and user, then sends rows in `tenantEnvelope(caller)`. The consumer (`src/import-consumer.ts`) takes the company and user only from the envelope, re-reads the user's role in D1 before every message and refuses the import if they are no longer an admin, reaches Neon only through `forTenant` (so row-level security applies on both tiers), and ignores a message whose import isn't that company's and that user's. `get_import_status` filters on both the company and `created_by`, so another company's or another user's import reads as not found. Tests: `test/import-status.test.ts`, `test/import-consumer.test.ts`, plus `bulk_import_orders` in `test/tenancy/isolation.test.ts` and `test/tenancy/membership.test.ts`. |

## Left open on purpose

- Optional per-company single sign-on (prompt 6).
- Closing a company: export, then delete in its tier.
- The Neon branch name of the dedicated database and which company gets it.

## Cross-tenant test results

The suite is in `test/tenancy/` and runs with `npm test`. It has two companies:

| | Company A (the attacker) | Company B (the target) |
|---|---|---|
| Tier | shared | dedicated (own Neon database, `HYPERDRIVE_ENTERPRISE`) |
| Id | random, from a fresh sign-up | fixed, from `test/tenancy/fixture.ts` (one per test file) |
| Data | one customer, product and order (`Alpha-A ...`) | one customer, product and three orders (`Zephyr-B ...`, dated 2031) |

A is always the one attacking. B's data has markers, so any leak is easy to see: a result that contains one fails the test.

### Set up once (a dedicated company cannot be created from a Worker)

The connector role can only read the `tenants` table, on purpose, so a test cannot move a company to the dedicated tier. The owner adds the rows:

1. `npm run db:seed-tenancy-fixture` adds the three fixed test companies to `tenants` (needs the owner `DATABASE_URL`, as for `db:migrate`).
2. `npm run db:migrate:all` now also migrates the dedicated database, because `tenants` lists it.
3. `npm test`.

If a step was skipped, the suite stops at the start with a message that says which one.

### Every attempt, and what must happen

| Attempt (as company A) | File | Must happen |
|---|---|---|
| Each of the 12 tools, with B's company and user ids added to the input | `isolation.test.ts` | No marker of B in the result. A guard fails the suite if a tool is added without an attempt. |
| Guessed ids: B's customer, product and order ids in `list_orders` and `create_order` | `isolation.test.ts` | No order found, `create_order` refused, B's orders unchanged |
| B's own pagination cursor handed to A | `isolation.test.ts` | Only A's orders, or an error |
| `invite_member` and `remove_member` with B's id or B's admin email | `isolation.test.ts` | The invitation lands in A's company, B's admin stays a member and keeps working |
| Settings: read and update with B's id | `isolation.test.ts` | A gets A's settings, B's settings and B's KV entry stay as they were |
| KV keys: guessed key, tricky ids with `:` or empty parts, every key in the namespace | `isolation.test.ts` | `tenantKey` refuses them, every key starts `org:<orgId>:`, A's prefix holds only A's keys |
| Resources: seven guessed URIs (`org://`, `notes://`, `ui://`, `orders://`, `postgres://`, `file://`) | `isolation.test.ts` | None is listed, every read fails |
| Prompts: four guessed names with B's company as an argument | `isolation.test.ts` | None is listed, every call fails |
| No token, or a made-up one | `isolation.test.ts` | 401 |
| Raw SQL with the WHERE clause removed on all five business tables, `company_settings` and `tenants` | `rls.test.ts` | Only A's rows come back |
| Raw SQL that asks for B's rows by company id or order id, or joins to B's customer | `rls.test.ts` | Nothing |
| Update, delete or move B's rows; insert a row that claims B | `rls.test.ts` | 0 rows changed, the insert is rejected by the policy |
| No company set at all | `rls.test.ts` | The connector sees no rows |
| A's id sent to the dedicated database, B's id sent to the shared one | `rls.test.ts` | Nothing of the other company on either |
| A dedicated company with a missing or wrong binding | `rls.test.ts` | Refused, never sent to the shared database |
| Switching to B: connect as B, set B active in the session, a token that names B for a non-member | `membership.test.ts` | No token for B is ever issued (refused, or a token for A's own company), set-active refused, the token check gives 403 |
| A tool that switches company | `membership.test.ts` | None exists; `list_my_companies` shows only A |
| Removed member: the old token, every tool, connecting again, replaying the old invitation | `membership.test.ts` | 403 on the very next call, every tool refused, A's own company still works |

Each file also has positive controls (A sees its own rows, B sees its own three orders, B's rows are in the dedicated database and not the shared one), so a bug that hides everything cannot pass as isolation.

### Results

The suite was run by hand (it needs the git-ignored `.dev.vars` and live Neon databases), on 2026-12-22, with company A on the shared database and company B on the dedicated one.

| Suite | Files | Tests | Result |
|---|---|---|---|
| Workers runtime (`test/*.test.ts` and `test/tenancy/`) | 10 | 140 | All passed (326 s) |
| Plain Node (`test/db/`) | 11 | 76 | All passed |

Every attempt in the table above failed, as required: no marker of company B reached company A, no row of B was visible or changed, and a removed member was refused on the very next call. A first run found one wrong test, not a leak: two tests expected `connectAsCompany(A, B)` to throw, but a user with a single company never sees the company page, so the connection succeeds and the token is for A's own company. The tests now assert the real rule, that no token for B is ever issued. The same run also showed two older tests that the new fixture rows or a tie in a query's order had made fail (a migration test inherited the fixture companies from its parent branch, and `customers_by_city` had no tie-break); both are fixed and the full `npm test` now passes.

### Limits to know

- **The Neon owner role bypasses row-level security** (it has `BYPASSRLS`, checked with `select rolbypassrls from pg_roles where rolname = current_user`), even with `FORCE ROW LEVEL SECURITY`. Only the `connector` role, which the Worker uses, is held to the policies. So any SQL typed in the Neon console or run by a script with the owner string sees and changes every company's rows: always write `where org_id = ...` yourself, and never rely on `set_config` to narrow an owner session. A cleanup run without a `WHERE` once deleted every company's rows on both databases while setting up the deployed test; the demo company was rebuilt from the staging tables.
- The fixed test companies stay in `tenants` in the shared database. They are harmless (no members, no data between runs), but they are test rows.
- `company_settings` rows are not deleted by the suite (the connector has no `delete` on that table, on purpose), so each run leaves one row for company A's random id.
- A connector session could, with raw SQL, call `set_config` and name another company. No tool runs SQL from the caller, so this is not reachable through the server, but it is the reason tools must never build SQL from input.

## Deployed test (prompt 8)

> Step 12 note: this section records the step 7 deploy (`learn-mcp-step-07`). Step 12 runs on its own Worker (`learn-mcp-step-12`), D1 (`learn-mcp-step-12-auth`), KV (`learn-mcp-step-12-settings`) and `UserState` Durable Object, but like step 11 it reuses step 10's two Hyperdrive configs, and so step 10's Neon branches, because of the free plan's Hyperdrive limit. So step 12's migrations may only add things. The `step-12` Neon branches are for local work only. The hand-run test below has not been repeated against `learn-mcp-step-12`.

Deployed as `learn-mcp-step-07` at `https://learn-mcp-step-07.hamza-mcp.workers.dev` (secret `BETTER_AUTH_SECRET` set with `wrangler secret put`, auth migrations already on the remote D1, Hyperdrive and KV bindings from `wrangler.jsonc`). Tested by hand on 2026-12-22 with Claude and ChatGPT, using three real sign-ups on the deployed server.

| User | Client | Company | Tier |
|---|---|---|---|
| Ali | Claude | Alpha (own company, admin) | shared |
| Bilal | ChatGPT | Beta (own company, admin) | dedicated (`HYPERDRIVE_ENTERPRISE`) |
| Chand | Claude | Gamma (own company, admin) and Beta (member, by invitation) | shared and dedicated |

Setup done by hand: Beta's row in `tenants` (tier `dedicated`, binding `HYPERDRIVE_ENTERPRISE`) in the shared database, the sample data copied into Alpha (shared database) and Beta (enterprise database) with `npm run db:seed-company`, and Chand's `emailVerified` set in the remote D1 (the invitation limit above).

What was tried, and the result reported after the run:

| Try | Result |
|---|---|
| List orders as Ali and as Bilal | Both work. The two companies hold the same copy of the sample data, so the answers look alike; that is expected, not a leak. |
| Bilal creates an order dated 2031-03-15; Ali asks for orders in that range, for that date, and for Beta's company id | Ali sees nothing of it and no tool takes a company id. |
| Settings: Ali (admin) changes them; Bilal reads his own | Allowed for the admin; Bilal still has his own settings. |
| Chand as a member of Beta tries to change settings | Refused (403, admin-only). As admin of Gamma the same change works. |
| Reconnect as a different company, and Chand (two companies) picks Beta, Gamma and Beta in turn on the deployed server | The company picker worked each time, with no loop. |
| Bilal removes Chand | Chand's Beta connection is refused on the next call; Gamma keeps working. |

### Confirming which database a company's queries reached

1. **The tenants row.** In the Neon SQL Editor of the shared database: `select org_id, tier, database_binding from tenants;` shows where each company is routed (no row means shared).
2. **The row itself.** Run `select org_id, order_id, order_date from orders where org_id = '<company id>' and order_date = '2031-03-15';` in each database. The order Bilal created is in the enterprise project and not in the shared one. Always add the `where org_id` yourself (see the owner role note above).
3. **Hyperdrive metrics.** In the Cloudflare dashboard, the `HYPERDRIVE_ENTERPRISE` config's query count rises only for Beta. The shared config rises for every request, because each request reads `tenants` there first.
