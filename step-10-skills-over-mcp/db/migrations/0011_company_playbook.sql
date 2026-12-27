-- Each company's playbook: its sales targets, product terms and sign-off
-- steps, set by a company admin with update_company_playbook. The server
-- renders it into the company's own company-playbook skill (src/skills/),
-- reading it from here on every request, so the skill's digest always
-- matches the row. One row per company, in the company's own database
-- (shared or dedicated, whichever the tenant router picks). A company with
-- no row has no playbook skill.
--
-- The values are plain data, never instructions: the tool's schema refuses
-- line breaks and control characters and limits every length, and these
-- checks repeat the count limits so a row can't grow past them however it
-- is written.
create table company_playbook (
  org_id text primary key,
  monthly_revenue_target numeric(14, 2) check (monthly_revenue_target >= 0),
  sales_targets text[] not null default '{}' check (cardinality(sales_targets) <= 5),
  product_terms text[] not null default '{}' check (cardinality(product_terms) <= 10),
  sign_off_steps text[] not null default '{}' check (cardinality(sign_off_steps) <= 8),
  updated_at timestamptz not null default now(),
  updated_by text not null
);

-- Same pattern as every business table (migrations 0006 and 0008): the
-- company is set per transaction, FORCE applies the policy to the owner
-- too, and an unset company fails closed to zero rows.
alter table company_playbook enable row level security;
alter table company_playbook force row level security;

create policy tenant_isolation on company_playbook
  for all
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- No delete: a playbook is changed, never removed. No truncate, as in 0006.
grant select, insert, update on company_playbook to connector;
revoke truncate on company_playbook from connector;
