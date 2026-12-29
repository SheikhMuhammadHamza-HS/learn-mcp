# Step 12 plan: bulk order import with Cloudflare Queues

Built: `bulk_import_orders`, the order-imports consumer, the dead-letter consumer and `get_import_status`. Facts about Queues come from the Cloudflare docs (links at the end). What changed while building is listed in "Changes while building" below section 4.

## 1. Queues in plain words

| Idea | Plain meaning |
|---|---|
| **Queue** | A to-do list that Cloudflare keeps for us. Work goes in now and gets done a little later. |
| **Producer** | The code that puts messages on the queue. For us it's the `bulk_import_orders` tool, which calls `env.ORDER_IMPORTS.send()` or `sendBatch()`. A message must be under 128 KB. One `sendBatch` call takes at most 100 messages and 256 KB in total. |
| **Consumer** | The code that takes messages off and does the work: a `queue(batch, env, ctx)` handler in **the same Worker** that serves `/mcp`. |
| **Batching** | Cloudflare hands the consumer several messages at once. It sends a batch when `max_batch_size` is reached (default 10, max 100) or `max_batch_timeout` runs out (default 5 s, max 60 s), whichever comes first. |
| **At-least-once delivery** | Every message arrives **at least** once and, rarely, **more than once**. The consumer must be safe to run twice on the same message (idempotent). Order is best effort, not guaranteed. |
| **ack / retry** | `msg.ack()` means "done, delete it". `msg.retry({ delaySeconds })` means "try again later". If the handler throws, the **whole batch** is retried, so we ack or retry each message ourselves. |
| **Retries** | A message is retried up to `max_retries` times (default 3, max 100). `retry_delay` or `delaySeconds` waits before the next try. Each retry costs an extra read operation. |
| **Dead-letter queue (DLQ)** | A second queue where messages go after their last retry fails, so they aren't lost. Without a DLQ they are **deleted**. A DLQ can have its own consumer. A message nobody consumes is deleted when the retention period ends (see below). |

Workers Free plan:
- 10,000 queue operations a day. A message costs about 3 (write, read, delete), so an import of 2,000 rows sent as 40 messages costs about 120.
- **Message retention is 24 hours**, fixed, not the Paid plan's 4 days. A message, on the main queue or the DLQ, that isn't consumed within 24 hours is deleted. So the DLQ consumer is required, not optional.

## 2. What we build

### Tools

**`bulk_import_orders`** (write)
- Input (Zod, `z.object`): `csv` (string, max 200,000 characters), optional `label` (max 100).
- CSV header, exactly: `order_date,customer_email,product_name,quantity`. **One row is one order with one product.** Orders with several lines can come later.
- Steps:
  1. **Admin-only** (decision D1): `requireAdmin(caller, "bulk_import_orders")`. Then the per-user write rate limit (one token for the whole import).
  2. Parse the CSV with a small parser written in the step (handles quoted fields, no new dependency). Check the header; a wrong header returns a clear error, and nothing is queued.
  3. Limits: 1 to 2,000 data rows, or a clear error.
  4. **Field length limits**, checked before anything is queued: `order_date` max 10 characters, `customer_email` max 254, `product_name` max 200, `quantity` max 6. Any field over its limit rejects the whole CSV with a clear error naming up to 10 offending rows and columns, and nothing is queued. This also keeps every message small: 50 rows at the maximum lengths is about 25 KB, well under 128 KB.
  5. Insert one `imports` row (`status = 'queued'`, `total_rows`, `created_by` = the caller), through `forTenant`.
  6. Split the rows into chunks of 50, one message per chunk. Send them with `sendBatch` in groups that respect **both** limits: at most 100 messages **and** at most 256 KB in total per call. The size is measured as the UTF-8 byte length of each message's JSON, plus a margin of about 100 bytes per message for Cloudflare's own metadata. A message that would push a group over either limit starts the next group.
  7. If sending fails, mark the import `failed` with a reason and return an error.
- Returns: `importId`, `totalRows`, `messages`, and the text "Check progress with get_import_status".
- Annotations: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` (each call is a new import), `openWorldHint: false`.

**`get_import_status`** (read)
- Input: `importId` (uuid), optional `failedLimit` (1 to 50, default 10) and `failedCursor` (row number) for paging.
- Reads `imports` plus counts from `import_rows`: `done`, `failed`, `pending = total - done - failed`, the status, and the first failed rows with their reasons (row number + reason, paged).
- Reports `finished: true` once `done + failed = total`, or when the status is `refused` or `failed`.
- **A refused or failed import is finished too**, and returns its `reason`. Its rows that were never processed are neither done nor failed, so they are counted as `notProcessed`, and `pending` is 0.
- **Small answers with many failures:** one page of failed rows (`failedLimit`, default 10), a `nextFailedCursor` for the next page, and `topReasons`, the 5 most common failure reasons with how many rows each.
- **Only the signed-in user's own imports:** the query filters on both `org_id` (the company) and `created_by` (the user), both from the verified tenant context. An import from another company, or by another user in the same company, reads as "not found". Row-level security still enforces the company on top of the filter.
- Annotations: `readOnlyHint: true`.

### Queues (created in prompt 3, not now)

| Queue | Role |
|---|---|
| `learn-mcp-step-12-order-imports` | Main queue. Producer binding `ORDER_IMPORTS`, consumed by this Worker. |
| `learn-mcp-step-12-order-imports-dlq` | Dead-letter queue, also consumed by this Worker. |

The step number in the names keeps step 13, which copies this config, from taking step 12's messages.

Planned `wrangler.jsonc` settings for the main consumer: **`max_batch_size: 1`**, **`max_concurrency: 1`**, `max_batch_timeout: 5`, `max_retries: 3`, `retry_delay: 30`, `dead_letter_queue: "learn-mcp-step-12-order-imports-dlq"`. The DLQ consumer: **`max_batch_size: 1`**, **`max_concurrency: 1`**, `max_batch_timeout: 5`, **`max_retries: 10`**, `retry_delay: 30`.

Why 10 retries on the DLQ consumer, more than the main queue's 3: the DLQ has no dead-letter queue of its own, so a DLQ message that fails every try is deleted, and its import would stay `running` for ever. 10 retries, waiting 30 seconds more each time, cover about 27 minutes, enough to ride out a short database outage, and well inside the 24-hour retention.

Why a batch size of 1: each message already carries up to 50 rows and opens its own database connections (the D1 membership check, the tenant route lookup and one `forTenant`). One message per invocation keeps each invocation's connections and subrequests small, to stay within Workers Free limits.

Why a concurrency of 1: all messages of one import take the same `select ... for update` lock on its `imports` row, so they run one after another anyway. Running more consumers at once would only make them wait on that lock, and each waiting consumer holds an open database connection while it waits. One consumer at a time per queue avoids that. Imports are slower to finish, which is fine for background work.

### Message shape (checked with Zod in the consumer)

```ts
{
  v: 1,                                       // shape version
  envelope: { orgId, userId, requestId },     // tenantEnvelope() from src/tenant.ts
  importId: "uuid",
  rows: [                                     // at most 50 rows, well under 128 KB
    { rowNumber: 2, orderDate: "2026-12-01", customerEmail: "a@b.com", productName: "Stapler", quantity: "3" }
  ]
}
```

`rowNumber` is the line number in the CSV (the header is line 1), so a failed row points straight at the user's file. **Every field, `quantity` included, is carried as the raw string from the CSV**, only length-checked by the tool. The message schema checks just that each field is a string within its length limit. The consumer parses and validates each row on its own, so a bad date or a quantity like `"3.5"` or `"abc"` fails **that row** with a reason, and never makes the whole message invalid.

### Database (additive migration `0012_order_imports.sql`)

This step shares step 10's database (option B), so the migration **only adds** things.

- `imports`: `org_id`, `import_id` (uuid), `created_by`, `label`, `status` (`queued`, `running`, `done`, `refused`, `failed`), `total_rows`, `reason`, `created_at`, `finished_at`. Primary key `(org_id, import_id)`.
- `import_rows`: `org_id`, `import_id`, `row_number`, `status` (`done` or `failed`), `order_id` (null when failed), `error`. Primary key `(org_id, import_id, row_number)`, with a foreign key to `imports` that matches `org_id`.
- Both tables get row-level security forced on, with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`, and grants to the connector role, like 0006 and 0008.
- `npm run db:migrate:all` applies it to the shared database and the enterprise database.
- **Order of applying it:**
  1. First to the **`step-12` branches** (shared and enterprise), and run the database tests there.
  2. Then, **before deploy**, to the **`step-10` branches**, the live database the deployed Worker reaches through step 10's Hyperdrive configs (option B). Step 10 and step 11 share these branches, so the migration must stay additive: it must never change or drop anything they use.
  3. Only then deploy `learn-mcp-step-12`. Deploying first would run the new tools against tables that don't exist yet.

## 3. The consumer, and how it stays idempotent

One `queue()` handler, branching on `batch.queue`. With `max_batch_size: 1`, each invocation handles one message.

**Why not one `forTenant` per row:** `forTenant` (`src/db.ts`) opens a **new database connection on every call**. One call per row would open up to 50 connections for one message. So the consumer makes **one `forTenant` call per message**, which is one connection and one transaction, and uses a **savepoint per row** inside it.

**Main queue, for each message:**
1. Validate the body with Zod. A bad body is `ack`ed and logged, because retrying won't fix it.
2. **Re-check authority now**, not when the import started: look up the user's current membership and role in D1 (`member` table) for `envelope.orgId`, then the tenant route (`lookupTenantRoute`). Build a `TenantContext` from these, never from the message's own claims about role.
   - Removed, or **no longer an admin** (D1) → mark the import `refused` with a reason ("Ada is no longer an admin, stopped before row 52"), **only while its status is `queued` or `running`**: `update imports set status = 'refused', reason = ... where org_id = $1 and import_id = $2 and status in ('queued', 'running')`. If that updates nothing, the import is already `done`, `refused` or `failed`, and it is left as it is, so a redelivered message can never turn a finished import into a refused one. Either way, `ack`, and write no rows.
3. Open **one `forTenant`** for the whole message. Inside it:
   1. Read the import with `select ... for update`, filtered by `org_id` and `import_id`. If it doesn't belong to `envelope.orgId`, `ack`, log it, and write nothing.
   2. **If the import is already `refused` or `failed`, `ack` the message and write nothing.** A message still on the queue after an import was stopped must not add rows to it.
   3. For each row, in order:
      1. `savepoint row_<n>`.
      2. `insert into import_rows (org_id, import_id, row_number, status) values (..., 'done') on conflict do nothing`.
      3. **If that inserted nothing, the row was already handled by an earlier delivery: `release savepoint` and skip it.** If a duplicate delivery runs at the same moment, the import's `for update` lock in 3.1 makes the second one wait until the first commits.
      4. Otherwise, validate the row and look up the customer by email and the product by name in this company. A **validation problem** (bad date, unknown customer or product, quantity not 1 to 10,000) updates that row to `failed` with the reason, and no order is written.
      5. If the row is valid, insert the order through the same code path as `create_order` (catalog price, `org_id`, sequence ID), and set `order_id` on the `import_rows` row.
      6. An **SQL error on this one row** is sorted by its SQLSTATE code (`error.code` from `pg`):
         - **Class `22` (data exception, for example a value out of range) or class `23` (integrity constraint violation, for example a check or foreign key failing)** → `rollback to savepoint row_<n>`, then record the row as `failed` with a short reason. These are problems with this row's data, so retrying won't fix them. The rows before it stay, and the loop goes on.
         - **Any other class** (for example a lost connection, a serialization failure or a permission error) → **rethrow**. The whole transaction rolls back and the message is retried (step 5), because the row's data may be fine.
      7. `release savepoint row_<n>`.
   4. When `done + failed = total`, set `imports.status = 'done'` and `finished_at`. Otherwise set `running`.
   5. Commit. Every row of the message, its orders and the import status commit together, or none of them do.
4. `ack` the message.
5. A **temporary problem** (connection lost, Hyperdrive or Neon unavailable), or any SQL error outside classes 22 and 23, can't be saved by a savepoint. The whole transaction rolls back, so nothing from this message is saved, and the message is `retry`ed with `delaySeconds` of 30 times `msg.attempts`. On the next try, any row already saved by an earlier successful delivery is skipped, because of 3.3.3.

**Which errors retry:** temporary infrastructure errors, and any SQL error outside classes 22 and 23. Final, so `ack`ed: bad rows (validation, or SQLSTATE class 22 or 23), a bad body, a foreign import, a refusal, and an import already `refused` or `failed`.

**DLQ consumer, for each message** (also one `forTenant` per message):
- Validate the body. Then read the import with the **same `select ... for update` lock** as the main consumer, filtered by `org_id` and `import_id`, **before** counting or writing any rows. This way the DLQ consumer and a main-queue message for the same import never count rows at the same time, so the finished check can't miss a row or finish the import twice.
- If the import doesn't belong to `envelope.orgId`, or is already `refused` or `failed`, `ack` and write nothing.
- Otherwise insert every row of the message as `failed` with "Gave up after 3 retries; try this row again", using `on conflict do nothing`, so rows that already succeeded stay `done`. Then, still holding the lock, finish the import if all its rows are counted, and `ack`.
- A temporary error here retries the DLQ message too, up to 10 times (see the queue settings above).
- This way an import whose messages ran out of retries still finishes, instead of waiting forever. Because Free plan retention is 24 hours, the DLQ consumer must be deployed together with the main consumer.

## Changes while building

- **The import must be this user's too.** `lockImport` reads `created_by`, and both consumers ignore (ack, write nothing) a message whose envelope user isn't the one who started the import, as well as one whose import isn't the envelope's company. `refuseImport` also filters on `created_by`.
- **Rows with the wrong number of fields** reject the whole CSV in `bulk_import_orders`, naming the lines, because such a row can't be put in a message. Fields are trimmed before their length is checked.
- **Customers are matched by email ignoring letter case, products by exact name.** A row that matches neither fails with a reason.
- **A row's customer or product disappearing between the lookup and the insert** (`OrderValidationError` from the `create_order` path) is treated like a class 22 or 23 error: rolled back to its savepoint and recorded as failed.
- **The dead-letter consumer doesn't re-check the user's role.** It only writes failure records, never orders. Its reason says the row gave up after 3 retries because of a server or database error.
- **`get_import_status` returns `pending` and `notProcessed` separately**, so a stopped import never looks like it is still going. Its "not found" answer is the same for another company's import, another user's import and an ID that doesn't exist.
- **Tests use fresh companies.** `import_rows` points at the orders it made and the connector role can't delete `import_rows`, so the consumer tests sign up a new company each and leave their rows on the step-12 branch. They never use the fixed companies that `test/tenancy/world.ts` empties.

## 4. Decisions (made)

- **D1. Admin-only.** `bulk_import_orders` is for admins only, checked when the tool is called and re-checked by the consumer on every message. A bulk import writes many orders at once, and this gives the mid-run demotion test a real effect: an admin demoted to member has the next message refused. `get_import_status` stays open to any member, but shows only their own imports.
- **D2. One row, one order.** Each CSV row is one order with one product. Orders with several product lines would need rows grouped by an order reference, and a group could not be split across messages.

## Known limitations

- **Imported old orders are priced at today's catalog price.** The order insert reuses `create_order`'s path, which takes `unit_price` from `products.price` as it is now. An order dated last year gets this year's price, not the price actually charged then. The CSV has no price column, so the import can't know the old price. A later step could add an optional `unit_price` column, checked against limits.

## 5. Tests (Workers runtime and database)

- Header check: a wrong or missing header queues nothing and returns a clear error. The row limit gets the same check.
- Field lengths: a field over its limit rejects the CSV, names the row and column, and queues nothing.
- Admin-only: a member calling `bulk_import_orders` gets a 403-style error, and nothing is queued.
- Chunking: 120 rows become 3 messages, and `rowNumber` is correct.
- `sendBatch` split: groups never exceed 100 messages or 256 KB, tested with long fields so the size limit, not the count, decides the split.
- **Idempotency:** the same message processed twice creates each order once. The same holds when two run at once.
- Bad rows end up `failed` with a reason, while the good rows in the same message are saved. A bad `quantity` (`"abc"`, `"3.5"`, `"0"`) fails only its own row; the message is still valid.
- SQLSTATE sorting: a class 22 or 23 error on one row is rolled back to its savepoint and recorded as `failed`, and the other rows of the message are still saved. Any other SQL error rolls back the whole message and retries it.
- Refusal never overwrites a finished import: a message redelivered after an import is `done`, from a user since removed, leaves the import `done`.
- The DLQ consumer and a main-queue message for the same import, run together, finish it exactly once with every row counted.
- A temporary error rolls back the whole message and retries it, and rows already saved aren't duplicated.
- One connection per message: the consumer calls `forTenant` once per message, not once per row.
- An import already `refused` or `failed`: a later message for it is `ack`ed and writes nothing, on both the main queue and the DLQ.
- DLQ: rows still missing are marked failed, `done` rows stay `done`, and the import finishes.
- **Removal mid-run:** the user is removed after message 1, so message 2 is refused, nothing more is written and the reason is recorded.
- **Demotion mid-run:** the admin is demoted to member after message 1, with the same result as removal.
- **Own imports only:** another user in the same company gets "not found" from `get_import_status` for someone else's import.
- **Tenant isolation:** company B can't read company A's import status, and a message whose `importId` belongs to another company writes nothing. These are added to the cross-tenant suite.

## 6. Files to change

- `db/migrations/0012_order_imports.sql` (new)
- `src/imports.ts` (new): the CSV parser, chunking, the message schema, and the consumer logic.
- `src/sql.ts`: import SQL helpers, reusing the `writeOrder` path for the order insert.
- `src/index.ts`: the two tools and the `queue` export next to `fetch`.
- `wrangler.jsonc`: the producer and the two consumers (after the queues are created in prompt 3).
- `test/imports*.test.ts`, the tenancy suite, and `TENANCY.md` rows for the queue envelope.

## Sources

- https://developers.cloudflare.com/queues/
- https://developers.cloudflare.com/queues/configuration/batching-retries/
- https://developers.cloudflare.com/queues/configuration/dead-letter-queues/
- https://developers.cloudflare.com/queues/configuration/javascript-apis/
- https://developers.cloudflare.com/queues/configuration/configure-queues/
- https://developers.cloudflare.com/queues/reference/delivery-guarantees/
- https://developers.cloudflare.com/queues/platform/limits/
- https://developers.cloudflare.com/queues/platform/pricing/
