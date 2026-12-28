import type { Client } from "pg";
import { BGE_M3_MODEL, TEST_MODEL, toVectorLiteral } from "./embeddings.ts";
// policy_documents / policy_passages writes live here too, beside the reads,
// so every query on these tables is in one file with its org_id filter.

// Search by meaning (book lessons 19.13 to 19.15). Every query here runs on a
// client from forTenant, so the company is already set for the transaction
// and row-level security is in force; each query also filters by org_id
// itself, so a missing policy could never widen it (book lesson 19.8).
//
// Each query orders by the distance operator itself (embedding <=> $2),
// nearest first, with a LIMIT: the only shape a vector index can serve
// later. similarity is 1 - cosine distance, so 1 is the same meaning.

/** The policy search, shared with scripts/explain-search.ts so EXPLAIN shows the real query. */
export const POLICY_SEARCH_SQL = `select p.document_id, d.title, p.line, p.content,
            1 - (p.embedding <=> $2::vector) as similarity
     from policy_passages p
     join policy_documents d on d.org_id = p.org_id and d.document_id = p.document_id
     where p.org_id = $1 and p.embedding_model = $3
     order by p.embedding <=> $2::vector
     limit $4`;

/** How many passages search_sales_policy returns at most. */
export const POLICY_RESULT_LIMIT = 3;

/**
 * The lowest similarity a result may have, per model. Below it the search
 * abstains instead of offering the closest wrong passage. The test
 * embedder's value only proves the pipeline; bge-m3's starting value (from
 * the book) is tuned with the question set in evals/retrieval.json.
 */
export const SIMILARITY_THRESHOLDS: Record<string, number> = {
  [TEST_MODEL]: 0.3,
  // Tuned with evals/retrieval.json on 2026-12-25: every expected rule scored
  // 0.629 or more, every off-topic top hit 0.424 or less, so 0.53 sits near
  // the middle with room on both sides. Re-run npm run eval:retrieval after
  // any change to the policies, the passage split or the model.
  [BGE_M3_MODEL]: 0.53,
};

export function thresholdFor(model: string): number {
  const threshold = SIMILARITY_THRESHOLDS[model];
  if (threshold === undefined) throw new Error(`No similarity threshold is set for ${model}.`);
  return threshold;
}

/**
 * Lets an HNSW index (migration 0010) keep scanning until enough of this
 * company's rows pass the org_id filter, instead of stopping at its first 40
 * candidates from every company. strict_order keeps results in exact distance
 * order. Local to the transaction. Has no effect when the planner scans the
 * table instead, as it does at today's size.
 */
async function useIterativeIndexScan(client: Client): Promise<void> {
  await client.query("select set_config('hnsw.iterative_scan', 'strict_order', true)");
}

export interface PolicyPassageHit {
  documentId: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export type PolicySearchResult =
  | { abstained: false; passages: PolicyPassageHit[]; threshold: number }
  | { abstained: true; passages: []; threshold: number; reason: "not_close_enough" | "no_policies" | "other_model"; storedModel?: string };

const round = (value: number) => Math.round(value * 1000) / 1000;

/** The nearest passages of this company's policies, or an abstention. */
export async function searchPolicyPassages(
  client: Client,
  orgId: string,
  questionVector: number[],
  model: string,
  // Only the eval script passes this, to see raw scores while tuning; the tool never does.
  threshold: number = thresholdFor(model),
): Promise<PolicySearchResult> {
  await useIterativeIndexScan(client);
  const { rows } = await client.query<{
    document_id: string;
    title: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    POLICY_SEARCH_SQL,
    [orgId, toVectorLiteral(questionVector), model, POLICY_RESULT_LIMIT],
  );

  if (rows.length === 0) {
    // Nothing from this model: say whether there are no policies at all, or
    // policies embedded with another model (comparing those would be noise).
    const { rows: stored } = await client.query<{ embedding_model: string }>(
      "select embedding_model from policy_passages where org_id = $1 limit 1",
      [orgId],
    );
    return stored[0]
      ? { abstained: true, passages: [], threshold, reason: "other_model", storedModel: stored[0].embedding_model }
      : { abstained: true, passages: [], threshold, reason: "no_policies" };
  }

  const passages = rows
    .filter((row) => Number(row.similarity) >= threshold)
    .map((row) => ({
      documentId: row.document_id,
      title: row.title,
      line: row.line,
      content: row.content,
      similarity: round(Number(row.similarity)),
    }));
  return passages.length > 0
    ? { abstained: false, passages, threshold }
    : { abstained: true, passages: [], threshold, reason: "not_close_enough" };
}

/**
 * Replaces one policy document of this company with a new version: the old
 * document and its passages go (on delete cascade) and the new ones are
 * written. Run inside forTenant, whose single transaction makes the swap all
 * or nothing: a search sees either the old version or the new one, never a
 * half. The vectors are made before this is called, outside the transaction.
 */
export async function replacePolicyDocument(
  client: Client,
  orgId: string,
  document: {
    documentId: string;
    title: string;
    updatedBy: string;
    passages: { line: number; content: string; vector: number[] }[];
  },
  model: string,
): Promise<{ replaced: boolean }> {
  const { rowCount } = await client.query(
    "delete from policy_documents where org_id = $1 and document_id = $2",
    [orgId, document.documentId],
  );
  await client.query(
    "insert into policy_documents (org_id, document_id, title, updated_by) values ($1, $2, $3, $4)",
    [orgId, document.documentId, document.title, document.updatedBy],
  );
  for (const passage of document.passages) {
    await client.query(
      `insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       values ($1, $2, $3, $4, $5::vector, $6)`,
      [orgId, document.documentId, passage.line, passage.content, toVectorLiteral(passage.vector), model],
    );
  }
  return { replaced: (rowCount ?? 0) > 0 };
}

export interface ProductHit {
  productId: number;
  name: string;
  category: string;
  price: number;
  description: string;
  similarity: number;
}

export interface ProductSearchResult {
  abstained: boolean;
  products: ProductHit[];
  threshold: number;
  /** Products with a description that has no embedding from this model yet, so search cannot see them. */
  notIndexed: number;
}

/** This company's products whose descriptions are nearest the request, above the threshold. */
export async function searchProducts(
  client: Client,
  orgId: string,
  requestVector: number[],
  model: string,
  limit: number,
  threshold: number = thresholdFor(model),
): Promise<ProductSearchResult> {
  await useIterativeIndexScan(client);
  const { rows } = await client.query<{
    product_id: number;
    name: string;
    category: string;
    price: string;
    description: string;
    similarity: number;
  }>(
    `select p.product_id, p.name, c.name as category, p.price, p.description,
            1 - (p.description_embedding <=> $2::vector) as similarity
     from products p
     join categories c on c.org_id = p.org_id and c.category_id = p.category_id
     where p.org_id = $1 and p.description_embedding_model = $3
     order by p.description_embedding <=> $2::vector
     limit $4`,
    [orgId, toVectorLiteral(requestVector), model, limit],
  );
  const { rows: counts } = await client.query<{ not_indexed: number }>(
    `select count(*)::int as not_indexed from products
     where org_id = $1 and description is not null and description_embedding_model is distinct from $2`,
    [orgId, model],
  );
  const products = rows
    .filter((row) => Number(row.similarity) >= threshold)
    .map((row) => ({
      productId: row.product_id,
      name: row.name,
      category: row.category,
      price: Number(row.price),
      description: row.description,
      similarity: round(Number(row.similarity)),
    }));
  return { abstained: products.length === 0, products, threshold, notIndexed: counts[0]?.not_indexed ?? 0 };
}
