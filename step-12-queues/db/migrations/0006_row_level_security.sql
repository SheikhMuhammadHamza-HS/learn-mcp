-- Row-level security: every business table enforces its own tenant
-- isolation at the database layer, not only in application code (book
-- lesson 19.9/19.10). FORCE ROW LEVEL SECURITY also applies the policy
-- below to the table's owner -- normally exempt from its own tables'
-- policies -- so from this migration on, scripts/migrate.ts's own seed
-- insert (0004_sales_3nf.sql) and scripts/seed-company.ts (both connect
-- as the owner role) must set app.tenant_id before touching a business
-- table too, same as every MCP tool already does through forTenant.
--
-- current_setting('app.tenant_id', true) (the missing_ok flag) returns
-- NULL, not an error, when nothing set it for this transaction -- and
-- "org_id = NULL" is never true in SQL, so an unset tenant context fails
-- closed to zero visible/writable rows, never to every row.
--
-- WITH CHECK is written out explicitly on every policy below, even
-- though PostgreSQL would fall back to USING's own expression if WITH
-- CHECK were left off a FOR ALL policy -- writing both out makes "what
-- you can read" and "what you can write" equally visible to a reader,
-- rather than relying on that fallback silently.
--
-- staging.flat_sales is deliberately left alone: shared, pre-tenancy
-- teaching data with no org_id column at all (see its own migration's
-- comment), not a business table this policy could even apply to.
--
-- No function or view is created here, so there is nothing to check for
-- SECURITY DEFINER or a missing security_invoker (book lesson 19.10) --
-- noted because that is exactly the kind of thing to double check on any
-- future migration that does add one.

do $$
declare
  owner_role text := current_user;
  business_table text;
begin
  foreach business_table in array array['customers', 'categories', 'products', 'orders', 'order_items']
  loop
    execute format('alter table %I enable row level security', business_table);
    execute format('alter table %I force row level security', business_table);
    execute format(
      'create policy tenant_isolation on %I ' ||
      'for all ' ||
      'using (org_id = current_setting(''app.tenant_id'', true)) ' ||
      'with check (org_id = current_setting(''app.tenant_id'', true))',
      business_table
    );
  end loop;

  -- TRUNCATE is explicitly exempt from row security (PostgreSQL's own
  -- row-security docs), so FORCE above does nothing to stop it -- this
  -- revoke is the actual defense. Taken from both roles: the owner's
  -- implicit grant at CREATE TABLE time is a real, revocable ACL entry,
  -- not an unrevocable superpower, and connector was never granted
  -- TRUNCATE in migration 0005 either way (belt and suspenders).
  execute format(
    'revoke truncate on customers, categories, products, orders, order_items from %I, connector',
    owner_role
  );
end
$$;
