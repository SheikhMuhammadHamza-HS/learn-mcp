-- A least-privilege role the Worker connects as through Hyperdrive,
-- created with SQL rather than the Neon Console, CLI or API: a role made
-- there joins neon_superuser and inherits BYPASSRLS, which would skip
-- every row-level security policy this step adds later (see the step's
-- Neon roles docs link). NOBYPASSRLS is explicit and checked by a test.
--
-- No PASSWORD clause here on purpose -- a committed migration file is
-- source code, read by every fork of this repo, and a security review
-- is right to flag any credential-shaped string inside one even if it's
-- meant as a throwaway: it's still committed, still in history forever,
-- and (as happened once while building this step) tooling that reviews
-- the diff can echo it right back out. The role is created with NO
-- password at all -- password authentication fails outright until one
-- is set out of band, which happens immediately after this migration
-- runs, via Neon's reset-password API (see NOTES.md): a real,
-- Neon-generated password that is never typed into SQL and never
-- committed anywhere. Login itself is enabled by a separate, manual
-- ALTER ROLE ... LOGIN, done by hand after that reset is confirmed --
-- see NOTES.md for why.
create role connector
  nologin
  nobypassrls
  nocreatedb
  nocreaterole
  nosuperuser;

-- current_database(), not a hardcoded name: this migration runs
-- unchanged against whichever database the branch's connection string
-- points at.
do $$
begin
  execute format('grant connect on database %I to connector', current_database());
end
$$;

grant usage on schema public to connector;
grant usage on schema staging to connector;

-- Exactly the five business tables -- no DDL rights, no TRUNCATE (section
-- 6's migration revokes it explicitly once row-level security is in
-- place, as a defense-in-depth reminder that TRUNCATE bypasses RLS).
grant select, insert, update, delete on
  customers, categories, products, orders, order_items
  to connector;

-- Read-only: compare_designs reads this shared teaching table, but never
-- writes it, and it carries no org_id to scope writes to anyway.
grant select on staging.flat_sales to connector;

-- create_order's own id source: one global sequence, not per-company --
-- nextval() is race-free under concurrency with no locking of its own,
-- and a value that's globally unique trivially satisfies the per-company
-- uniqueness (org_id, order_id) needs. Started well above every id the
-- seed scripts ever assign by hand (row_number() tops out around 128 in
-- db/migrations/0004_sales_3nf.sql, repeated per company in
-- scripts/seed-company.ts), so a tool-created order can never collide
-- with seeded demo rows in any company.
create sequence orders_order_id_seq start with 1000000;
grant usage on sequence orders_order_id_seq to connector;
