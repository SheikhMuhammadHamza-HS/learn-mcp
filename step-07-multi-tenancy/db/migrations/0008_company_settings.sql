-- Per-company settings: one row per company, in the company's own database
-- (shared or dedicated, whichever the tenant router picks). A company with
-- no row uses the defaults in src/settings.ts, so a new company needs no
-- setup step.
create table company_settings (
  org_id text primary key,
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month integer not null check (fiscal_year_start_month between 1 and 12),
  sales_threshold numeric(14, 2) not null check (sales_threshold >= 0),
  updated_at timestamptz not null default now(),
  updated_by text not null
);

-- Same pattern as every business table (migration 0006): the company is
-- set per transaction, FORCE applies the policy to the owner too, and an
-- unset company fails closed to zero rows.
alter table company_settings enable row level security;
alter table company_settings force row level security;

create policy tenant_isolation on company_settings
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- No delete: settings are changed, never removed. No truncate, as in 0006.
grant select, insert, update on company_settings to connector;
revoke truncate on company_settings from connector;
