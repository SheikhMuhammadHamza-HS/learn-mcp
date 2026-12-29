-- Bulk order imports (step 12, PLAN.md). bulk_import_orders records one
-- imports row per CSV and puts its rows on the order-imports queue; the
-- queue consumer writes one import_rows row per CSV row, done or failed.
--
-- Additive only: this step shares step 10's database (the deployed Worker
-- reaches it through step 10's Hyperdrive configs), so nothing that step 10
-- or step 11 uses is changed or dropped here.

create table imports (
  org_id text not null,
  import_id uuid not null,
  -- The user who started the import. get_import_status shows a user only
  -- their own imports (org_id and created_by), and the consumer re-checks
  -- this user's membership and role before each message.
  created_by text not null,
  label text check (label is null or char_length(label) between 1 and 100),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'done', 'refused', 'failed')),
  total_rows integer not null check (total_rows between 1 and 2000),
  -- Why an import was refused or failed, in words the user can act on.
  reason text,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  primary key (org_id, import_id)
);

create table import_rows (
  org_id text not null,
  import_id uuid not null,
  -- The row's line number in the CSV (the header is line 1).
  row_number integer not null check (row_number >= 2),
  status text not null check (status in ('done', 'failed')),
  order_id integer,
  error text,
  -- The primary key is what makes the consumer idempotent: a redelivered
  -- message's insert on (org_id, import_id, row_number) does nothing.
  primary key (org_id, import_id, row_number),
  foreign key (org_id, import_id) references imports (org_id, import_id),
  foreign key (org_id, order_id) references orders (org_id, order_id),
  -- A done row points at its order; a failed row has a reason and no order.
  check (
    (status = 'done' and error is null)
    or (status = 'failed' and order_id is null and error is not null)
  )
);

-- Same pattern as every business table (migrations 0006 and 0008): the
-- company is set per transaction, FORCE applies the policy to the owner
-- too, and an unset company fails closed to zero rows.
alter table imports enable row level security;
alter table imports force row level security;
create policy tenant_isolation on imports
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table import_rows enable row level security;
alter table import_rows force row level security;
create policy tenant_isolation on import_rows
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- No delete: an import's record is kept. No truncate, as in 0006.
grant select, insert, update on imports, import_rows to connector;
revoke truncate on imports, import_rows from connector;
