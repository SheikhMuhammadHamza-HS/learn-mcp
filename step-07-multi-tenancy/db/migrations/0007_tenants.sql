-- Which database each company's data lives in. The tenant router
-- (src/db.ts) reads one row per request: a company with no row is on the
-- shared tier, and a dedicated company's row names the Hyperdrive binding
-- that reaches its own Neon database (the binding is declared in
-- wrangler.jsonc, so it is a name here, never a connection string).
--
-- The table is created in every tenant database so the same numbered
-- files apply everywhere, but only the shared database's copy is read.
create table tenants (
  org_id text primary key,
  tier text not null default 'shared' check (tier in ('shared', 'dedicated')),
  database_binding text,
  created_at timestamptz not null default now(),
  -- A dedicated company must name a database, and a shared one must not.
  constraint tenants_binding_matches_tier check ((tier = 'dedicated') = (database_binding is not null)),
  -- The router looks the binding up by name in the Worker's env, so only a
  -- Hyperdrive-shaped name is accepted (never AUTH_DB or anything else).
  constraint tenants_binding_shape check (database_binding is null or database_binding ~ '^HYPERDRIVE_[A-Z0-9_]+$')
);

-- A company can read only its own row, set per transaction like every
-- other table. ENABLE without FORCE on purpose: the owner role, which the
-- migration scripts use, must be able to list every dedicated database
-- (scripts/migrate-all.ts). The connector role is not the owner, so the
-- policy applies to it, and it can only SELECT.
alter table tenants enable row level security;

create policy own_row on tenants
  for select
  using (org_id = current_setting('app.tenant_id', true));

grant select on tenants to connector;
