-- Search by meaning (book lessons 19.13 to 19.16): sales policies split into
-- one passage per rule, each stored with its document and line so every
-- answer can cite where it came from, and product descriptions, both with a
-- 1,024-number embedding from @cf/baai/bge-m3.
--
-- Everything lives in the company's own database (shared or dedicated), in
-- the same tables and under the same row-level security as the rest of the
-- business data: no separate vector database, no second copy of a company's
-- documents. scripts/migrate-all.ts applies this file to every tenant
-- database, so each one gets the extension and the tables.
--
-- No vector index here on purpose. With a dozen passages per company the
-- planner scans the table anyway; the HNSW index comes in its own migration
-- once EXPLAIN shows when it is used (step 8, prompt 8).

-- Per database, not per Neon project: every tenant database needs its own.
create extension if not exists vector;

-- One row per policy document of a company. document_id is a short slug
-- ("discounts"), unique only within the company.
create table policy_documents (
  org_id text not null,
  document_id text not null check (document_id ~ '^[a-z0-9-]{1,40}$'),
  title text not null check (length(title) between 1 and 120),
  updated_at timestamptz not null default now(),
  updated_by text not null,
  primary key (org_id, document_id)
);

-- One row per rule. The company sits on the same row as the embedding, not
-- only on the parent document: a search filtered after a join lets an index
-- pick its candidates from every company first (book lesson 19.13).
--
-- embedding_model records which model made the vector, so a search compares
-- a question only with passages from the same model, and a model change is
-- reported instead of silently returning nonsense.
create table policy_passages (
  org_id text not null,
  document_id text not null,
  line integer not null check (line > 0),
  content text not null check (length(content) between 1 and 1000),
  embedding vector(1024) not null,
  embedding_model text not null,
  primary key (org_id, document_id, line),
  -- Replacing a document deletes it and its passages together.
  foreign key (org_id, document_id) references policy_documents (org_id, document_id) on delete cascade
);

-- Product descriptions for find_products. Both columns may be empty: a
-- company created on the server has products with no description until
-- scripts/seed-company.ts fills it, and no embedding until npm run embed.
alter table products
  add column description text check (description is null or length(description) between 1 and 500),
  add column description_embedding vector(1024),
  add column description_embedding_model text,
  -- An embedding is never stored without the model that made it.
  add constraint products_embedding_has_model
    check ((description_embedding is null) = (description_embedding_model is null));

-- Same pattern as every business table (migration 0006): FORCE applies the
-- policy to the owner too, USING and WITH CHECK are both written out, and an
-- unset company fails closed to zero rows. products already has its policy.
do $$
declare
  owner_role text := current_user;
  business_table text;
begin
  foreach business_table in array array['policy_documents', 'policy_passages']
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

  -- TRUNCATE ignores row security, so revoking it is the defense (as 0006).
  execute format('revoke truncate on policy_documents, policy_passages from %I, connector', owner_role);
end
$$;

-- The connector reads passages for search_sales_policy, and writes them for
-- the admin-only add_policy_document (the admin check is in the tool; RLS
-- keeps every write inside the caller's company). The new products columns
-- are covered by the grant on products in migration 0005.
grant select, insert, update, delete on policy_documents, policy_passages to connector;

-- The demo company's product descriptions, one plain sentence each. products
-- has FORCE row level security (0006), so even the owner running this file
-- sees no rows until the company is set for this transaction. Real companies
-- get these copied by scripts/seed-company.ts.
select set_config('app.tenant_id', '11111111-1111-1111-1111-111111111111', true);

update products p
set description = d.description
from (values
  ('Ballpoint Pen', 'A smooth blue ballpoint pen for everyday writing on paper and forms.'),
  ('Binder Clip', 'A steel binder clip that holds a thick stack of loose papers together.'),
  ('Desk Organizer', 'A desk tray with compartments that keeps pens, clips and notes in one place.'),
  ('Highlighter', 'A bright yellow highlighter for marking important lines in printed text.'),
  ('Notebook', 'A lined paper notebook for meeting notes, lists and handwritten records.'),
  ('Stapler', 'A desktop stapler that fastens up to twenty sheets of paper at once.'),
  ('Sticky Notes', 'A pad of small sticky paper notes for quick reminders on desks and screens.'),
  ('Whiteboard Marker', 'A dry-erase marker for writing on whiteboards that wipes off cleanly.')
) as d (name, description)
where p.org_id = '11111111-1111-1111-1111-111111111111'
  and p.name = d.name;
