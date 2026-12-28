Live server: https://learn-mcp-step-11.hamza-mcp.workers.dev/mcp

# Step 11 notes: per-user state with Durable Objects

## What I built

| Part | Where |
| --- | --- |
| `UserState` Durable Object (SQLite storage), one per user per company | `src/user-state.ts` |
| Binding `USER_STATE` and migration `v1` | `wrangler.jsonc` |
| Draft tools `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft` | `src/index.ts` |
| The order of steps in a submit | `src/drafts.ts` |
| Saving an order only once (`createOrderOnce`, `reserveOrderId`, `findOrder`) | `src/sql.ts` |
| Rate limit on all nine write tools | `src/index.ts`, `src/user-state.ts` |
| Alarm that clears a draft left untouched for 24 hours | `src/user-state.ts` |

| Tool | Read-only | Destructive | Idempotent |
| --- | --- | --- | --- |
| `add_to_draft` | no | no | no |
| `view_draft` | yes | no | yes |
| `clear_draft` | no | yes | yes |
| `submit_draft` | no | no | yes |

## Setup: copied from step 10

This step has its own Worker (`learn-mcp-step-11`), D1 sign-in database, settings KV namespace, Durable Object and `BETTER_AUTH_SECRET`.

**It does not have its own database for the deployed server.** The free Cloudflare plan allows 10 Hyperdrive configs, 9 were in use, and this step needed 2. I did not want to delete an earlier step's config while it waits to be graded, so the step 11 Worker reuses step 10's two Hyperdrive configs, and therefore step 10's Neon branches. This is an exception to the rule that each step has its own resources.

- This step adds no Neon migration. Any later one may only add things, because step 10's live server uses the same database.
- The `step-11` Neon branches are for local work only (`.dev.vars`).
- The D1 database is new, so Alpha and Beta were signed up again and seeded with the sample data. Their new company IDs keep their rows apart from step 10's under row-level security.

## Decisions

- **Why a Durable Object.** A draft and a call count must be exact between two calls. KV can be briefly out of date, and Neon is for business records.
- **The `/mcp` handler stays stateless.** `createMcpHandler` still builds a new server for every request. The object is a store the tools call. It is not an MCP session, unlike the old `McpAgent` pattern.
- **One submit, one order.** `submit_draft` reserves an order ID, stores it with the draft, and saves the order under that ID. A retry or a second submit gets the same ID back, and the database's `(org_id, order_id)` key stops a second row.
- **The draft is frozen during a submit.** The same object call that claims the submit also reads the draft, so the order is made from exactly what was claimed. `add_to_draft` and `clear_draft` are refused until it finishes.
- **An empty draft is not a success.** The tool says nothing new was created and gives the last order number.
- **Rate limit.** At most 20 write calls per user per 60 seconds, as a sliding window. Refused calls are not counted. If the object cannot be reached, the write is refused.
- **Alarm.** It decides from the draft's last change time, so running it twice does no harm. It also removes an unfinished submit.

## Tenant isolation

Every object is named `org:<orgId>:user:<userId>` from the verified token, never from tool input. The object also records its owner and refuses any other caller. The tenancy suites now cover the four draft tools: one company cannot see or change the other's draft, and a removed member is refused by all four.

## Tests

| Test file | Tests | What it checks |
| --- | --- | --- |
| `test/user-state.test.ts` | 5 | the same user ID in two companies gives two objects |
| `test/drafts.test.ts` | 16 | draft rules, retry, two submits at once, validation failure |
| `test/rate-limit.test.ts` | 8 | 20 allowed, truly simultaneous calls, every write tool limited |
| `test/draft-alarm.test.ts` | 6 | the 24 hour clean-up |
| `test/db/create-order-once.test.ts` | 3 | the same order ID on real Postgres saves one order |

- Before the deploy, both tenancy files passed (100 of 100) and the typecheck passed.
- The full Workers suite last ran before the rate limit and the alarm were added: 228 of 231 passed. Two failures were the new tools missing from the tenancy suites (fixed), and one was a slow-network timeout that passed with a longer limit.

## Client results (tested by hand on 2026-12-28)

| Client | Company | Result |
| --- | --- | --- |
| Claude | Alpha (shared database) | Draft built over several messages, submitted as order #1000094 (total 380.00). A second submit created nothing. The rate limit stopped call 29 of 40, and the draft held exactly 28 units. |
| ChatGPT | Beta (dedicated database) | Draft built and submitted as order #1000006 (total 380.00). The rate limit refused the third call of a follow-up message. |

Why 28 calls passed in Claude: the calls ran one after another, so the earliest had left the 60 second window before the 29th. The unit test proves the limit with simultaneous calls.

Screenshots:

- `claude-1.png` and `chatgpt-1.png`: the draft being built, message by message
- `claude.png`: the draft, then the submit
- `claude-2.png`: the second submit creating nothing, then the rate-limit request
- `claude-3.png`: the rate-limit error and the cleared draft
- `chatgpt.png`: the draft
- `chatgpt-2.png`: the submitted order
- `chatgpt-3.png`: the rate-limit error

## Problems I hit

- **Hyperdrive limit.** Solved by reusing step 10's configs (see Setup).
- **A retry could have created a second order.** The first plan cleared the draft after saving, with nothing to stop a retry or two submits at once. Fixed before writing the code, with the reserved order ID.
- **The tenancy suites failed for the new tools.** Their coverage check lists every tool, so I added real attack and removal checks for the four draft tools.
- **ChatGPT would not reach the limit in one message.** It stops after about 20 tool calls in one reply, so I sent a second message straight after the first.

## Practice questions

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 D, 7 A, 8 B, 9 C, 10 C, 11 D, 12 B, 13 A, 14 C, 15 D

Score: 15/15

## Reflection

- **What I learned:** A stateless server can still remember things when each kind of data has the right home. Orders stay in Neon, but a half-built draft and a per-minute call count belong in a Durable Object, one for each user in each company. Because that object handles one step at a time, 25 calls sent together still gave exactly 20 writes.
- **What was hard, and how I got past it:** Making one draft give exactly one order. Clearing the draft after saving was not enough, because a retry or two submits at once could order twice. Reserving the order ID before saving, and freezing the draft until the submit finished, solved it: a second submit created nothing. The free plan's Hyperdrive limit was the other hurdle, and I reused step 10's database instead of deleting an earlier step.
- **What I will learn next on my own:** how to use Workers logs to follow one order from the tool call to its row in the database, so I can find a failure on the live server and not only in tests.
