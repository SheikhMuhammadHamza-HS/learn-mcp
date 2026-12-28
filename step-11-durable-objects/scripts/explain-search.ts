/**
 * Shows how Postgres runs search_sales_policy's query (EXPLAIN ANALYZE), and
 * how much space the passages take, for each company in EMBED_ORGS.
 *
 * Usage: npm run explain:search
 *        npm run explain:search -- --no-seqscan   also show the plan with
 *                                                 sequential scans discouraged,
 *                                                 to prove the index can serve it
 *
 * Read-only: every statement runs in a transaction that is rolled back. The
 * question vector is one of the company's own stored passage vectors, so no
 * Workers AI call is made. Connection strings come from .env.migrate, as for
 * npm run embed, and are never printed.
 */
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";
import { POLICY_RESULT_LIMIT, POLICY_SEARCH_SQL } from "../src/search.ts";
import { embedSettings, ownerUrlFor, parseEmbedOrgs } from "./embed.ts";
import { parseDotEnv } from "./migrate.ts";

const STEP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

async function explainCompany(url: string, folder: string, orgId: string, noSeqscan: boolean): Promise<void> {
  const client = new Client({ connectionString: url });
  client.on("error", (error) => console.error("pg Client error:", error));
  await client.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows: sample } = await client.query<{ embedding: string; embedding_model: string }>(
      "select embedding::text as embedding, embedding_model from policy_passages where org_id = $1 order by document_id, line limit 1",
      [orgId],
    );
    if (!sample[0]) throw new Error(`${folder} has no passages. Run npm run embed first.`);
    const params = [orgId, sample[0].embedding, sample[0].embedding_model, POLICY_RESULT_LIMIT];

    const show = async (label: string) => {
      const { rows } = await client.query<{ "QUERY PLAN": string }>(`explain (analyze, costs off, timing off, summary off) ${POLICY_SEARCH_SQL}`, params);
      console.log(`\n${folder}: ${label}`);
      for (const row of rows) console.log(`  ${row["QUERY PLAN"].replace(/'\[[^\]]{200,}\]'/g, "'[1024 numbers]'")}`);
    };
    await show("plan as the server runs it");
    if (noSeqscan) {
      await client.query("set local enable_seqscan = off");
      await show("plan with sequential scans discouraged (enable_seqscan = off)");
    }

    const { rows: sizes } = await client.query<{
      passages: number;
      avg_vector_bytes: number;
      avg_text_chars: number;
      table_bytes: string;
      index_bytes: string | null;
    }>(
      `select count(*)::int as passages,
              round(avg(pg_column_size(embedding)))::int as avg_vector_bytes,
              round(avg(length(content)))::int as avg_text_chars,
              pg_total_relation_size('policy_passages')::text as table_bytes,
              (select pg_relation_size(indexrelid)::text from pg_index i join pg_class c on c.oid = i.indexrelid
               where i.indrelid = 'policy_passages'::regclass and c.relname = 'policy_passages_embedding_hnsw') as index_bytes
       from policy_passages where org_id = $1`,
      [orgId],
    );
    const s = sizes[0];
    console.log(
      `\n${folder}: ${s.passages} passages, vector ${s.avg_vector_bytes} bytes each, rule text ${s.avg_text_chars} characters on average; ` +
        `policy_passages in this database ${s.table_bytes} bytes with its indexes, HNSW index ${s.index_bytes ?? "not created yet"}${s.index_bytes ? " bytes" : ""}`,
    );
  } finally {
    await client.query("rollback").catch(() => undefined);
    await client.end();
  }
}

async function main(): Promise<void> {
  const noSeqscan = process.argv.includes("--no-seqscan");
  const companies = parseEmbedOrgs(embedSettings().EMBED_ORGS);
  const migrateEnv = parseDotEnv(join(STEP_DIR, ".env.migrate"));
  const sharedUrl = process.env.DATABASE_URL ?? migrateEnv.DATABASE_URL;
  if (!sharedUrl) throw new Error("DATABASE_URL is not set. Add it to .env.migrate.");
  for (const company of companies) {
    await explainCompany(await ownerUrlFor(company.orgId, sharedUrl, migrateEnv), company.folder, company.orgId, noSeqscan);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
