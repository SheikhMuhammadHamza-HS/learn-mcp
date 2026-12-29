Live mcp url: https://learn-mcp-step-12.hamza-mcp.workers.dev/mcp

# Step 12 notes: background work with Queues

## What I built

A bulk order import. The tool takes a CSV, puts its rows on a queue and answers at once. The same Worker then writes the orders in the background.

| Part | Where |
| --- | --- |
| Tool `bulk_import_orders` (admins only) | `src/index.ts` |
| Tool `get_import_status` (your own imports only) | `src/index.ts` |
| CSV parser, limits, messages of 50 rows | `src/imports.ts` |
| Queue consumer and dead-letter consumer | `src/import-consumer.ts` |
| Tables `imports` and `import_rows` with row-level security | `db/migrations/0012_order_imports.sql` |
| Queues `learn-mcp-step-12-order-imports` and `-dlq` | `wrangler.jsonc` |
| Sample CSV with 4 bad rows | `samples/order-import-sample.csv` |

| Tool | Read-only | Destructive | Idempotent |
| --- | --- | --- | --- |
| `bulk_import_orders` | no | no | no |
| `get_import_status` | yes | no | yes |

## How an import works

1. The tool checks the header, the row count (1 to 2,000) and the field lengths. A problem here queues nothing.
2. It records the import and sends the rows with the company, user and request ID.
3. The consumer reads the user's role again. Someone removed or no longer an admin gets the import refused.
4. Each row runs under its own savepoint. A bad row fails with a reason and the good rows are still saved.
5. A temporary error retries the whole message. After 3 retries it goes to the dead-letter queue, whose consumer marks the missing rows as failed.

## Setup: copied from step 11

This step has its own Worker (`learn-mcp-step-12`), D1 sign-in database, settings KV namespace, Durable Object, two queues and `BETTER_AUTH_SECRET`.

**It does not have its own database for the deployed server.** Like step 11, it reuses step 10's two Hyperdrive configs, because the free Cloudflare plan allows only 10.

- Migration `0012` only adds tables, because step 10's live server uses the same database.
- The D1 database is new, so Alpha was signed up again and seeded with the sample data.

## Decisions

- **Admins only.** A bulk import writes many orders, so the role is checked in the tool and again before every message.
- **One row is one order with one product.** Orders with several lines would have to stay together in one message.
- **A message can arrive twice.** `import_rows` has the key `(org_id, import_id, row_number)`, so a row already handled is skipped and no order is made twice.
- **One connection per message.** A connection for every row would open up to 50 for one message.
- **One message at a time.** Batch size and concurrency are 1, to stay within the free plan's limits.
- **10 retries on the dead-letter queue.** It has no dead-letter queue of its own, so a message lost there would leave its import running for ever.
- **A finished import stays finished.** A late or repeated message can't turn it into a refused one.

## Known limitation

Imported old orders are priced at today's catalog price. The CSV has no price column.

## Tenant isolation

Every message carries the tenant envelope. The consumer reaches Neon only through `forTenant`, so row-level security applies, and it ignores a message whose import belongs to another company or user. `get_import_status` filters on both the company and the user who started the import.

## Tests

| Test file | Tests | What it checks |
| --- | --- | --- |
| `test/imports.test.ts` | 16 | CSV parsing, limits, message splitting |
| `test/bulk-import-orders.test.ts` | 6 | admin only, what gets queued, a failed send |
| `test/import-consumer.test.ts` | 14 | bad rows, repeated delivery, retries, removal and demotion mid-run, dead-letter queue |
| `test/import-status.test.ts` | 9 | counts, failed-row pages, own imports only |

- The full Workers suite passed 304 of 304 before two last fixes to `get_import_status`. After them only `test/import-status.test.ts` was run again (9 of 9).
- The database test files passed, and `migrate-all` passed 5 of 5.
- Authority at run time: two tests remove or demote the user after the first message, and the next message is refused and writes nothing.

## Client results (tested by hand on 2026-12-30)

| Client | Company | Result |
| --- | --- | --- |
| Claude | Alpha (shared database) | 15 rows: 11 done, 4 failed (rows 5, 8, 11, 14). Finished by the second status check. |
| ChatGPT | Alpha (shared database) | The first answer still said `queued`. A second status check showed 11 done, 4 failed, the same rows. |

Screenshots:

- `claude.png`: the import being started, then its status with the failed rows
- `chatgpt-2.png`: the import being started
- `chatgpt.png`: the finished status
- `chatgpt-1.png`: all four failed rows

## Problems I hit

| Problem | Solution |
| --- | --- |
| The internet dropped during a test run, and many tests failed with connection errors. | Ran the tests again once the connection was back. They passed. |
| The dropped run left temporary test branches behind, which filled Neon's limit of 10. | Deleted the leftover branches. `migrate-all` then passed 5 of 5. |
| With only 3 retries, a database outage of a few minutes could leave an import running for ever. | Gave the dead-letter consumer 10 retries, about 27 minutes in all. |
| Rows that failed the same way with different values were counted as separate reasons. | `topReasons` now shows the value as `...` and counts them together. |
| The text answer of `get_import_status` did not show which rows failed. | It now lists each failed row's number and reason. |
| Other names in the sample CSV are not customers, so three more rows would have failed. | Put the demo customers' emails back before importing. |
| D1 shows migration `0001` as pending although its tables exist. | Did not apply migrations to the remote D1. Sign-up works as it is. |

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 C, 5 D, 6 B, 7 A, 8 C, 9 D, 10 A, 11 B, 12 A, 13 B, 14 D, 15 C

Score: 15/15

## Reflection

- **What I learned:** a queue lets a tool answer at once while the rows are imported in the background. A message can arrive more than once, so every row has to be safe to run twice, and the consumer checks the user's role again before it writes.
- **What was hard and how I got past it:** my internet dropped in the middle of a test run, so many database tests failed, and leftover test branches filled Neon's free limit of 10. I removed the leftover branches and ran the tests again.
- **What I will learn next on my own:** I will import a file with more than 50 rows, so it splits into several messages, and watch them move through the queue in the Cloudflare dashboard.
