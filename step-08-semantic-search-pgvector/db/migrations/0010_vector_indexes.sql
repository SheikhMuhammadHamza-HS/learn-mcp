-- HNSW vector indexes for search by meaning (book lesson 19.13, field guide F4).
--
-- At today's size (15 passages and 8 products per company) EXPLAIN shows the
-- planner never needs them: it reads the company's rows through the primary
-- key and sorts them, which is exact and fast. They are built now because
-- building one later on a large table is slow, and because the planner starts
-- to prefer them by itself once a table holds many thousands of rows.
--
-- vector_cosine_ops matches the <=> (cosine distance) operator the searches
-- order by; an index for another operator would never be used.
--
-- Both indexes span every company in this database. When the planner does use
-- one, it picks its nearest candidates from all companies first and only then
-- applies the org_id filter (and row-level security), so a company could get
-- fewer than three results. src/search.ts turns on pgvector's iterative index
-- scan for each search, which keeps scanning until enough rows of the
-- company pass the filter. The question set in evals/retrieval.json checks it.
--
-- HNSW is approximate: on a large table it can rarely miss a near neighbour.
-- Defaults (m = 16, ef_construction = 64) are kept.

create index policy_passages_embedding_hnsw
  on policy_passages using hnsw (embedding vector_cosine_ops);

-- Products without a description embedding are simply not in the index.
create index products_description_embedding_hnsw
  on products using hnsw (description_embedding vector_cosine_ops);
