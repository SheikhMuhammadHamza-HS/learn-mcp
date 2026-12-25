/**
 * Measures retrieval with the fixed question set in evals/retrieval.json
 * (book lesson 19.16), using the same search function as search_sales_policy:
 *
 * - found in the top three: for each answerable question, is the expected
 *   rule (document and line) among the passages returned above the threshold?
 * - abstained when it should: for each off-topic question, did the search
 *   return nothing above the threshold?
 *
 * Usage:
 *   npm run eval:retrieval                     with the embedder in .env.embed (bge-m3)
 *   EMBEDDINGS=test npm run eval:retrieval     with the test embedder (CI)
 *   npm run eval:retrieval -- --threshold=0.55 try another threshold
 *   npm run eval:retrieval -- --words          also compare search by words on product lookups
 *
 * Exits with an error when either number is below the baseline for the
 * model in evals/retrieval-baseline.json, so CI fails when retrieval gets
 * worse. The test embedder only checks the pipeline; quality and the real
 * threshold are measured with bge-m3.
 *
 * Databases: each company's own database, found as `npm run embed` finds it
 * (.env.migrate and the tenants table). EVAL_DATABASE_URL, if set, is used
 * for every company instead (CI, connecting as the connector role so
 * row-level security is in force). Every query runs in a transaction with
 * the company set, like forTenant in the Worker.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";
import { POLICY_RESULT_LIMIT, searchPolicyPassages, searchProducts, thresholdFor } from "../src/search.ts";
import { embedSettings, ownerUrlFor, parseEmbedOrgs, scriptEmbedder } from "./embed.ts";
import { parseDotEnv } from "./migrate.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STEP_DIR = join(__dirname, "..");
// Below every possible cosine similarity (-1), so the raw top three come back for tuning.
const NO_THRESHOLD = -2;

type Expect = { document: string; line: number } | "abstain";
interface Question {
  id: string;
  company: string;
  question: string;
  expect: Expect;
}
interface ProductLookup {
  company: string;
  question: string;
  expect: string;
}
interface QuestionSet {
  questions: Question[];
  productLookups?: { questions: ProductLookup[] };
}
type Baseline = Record<string, { foundInTop3: number; abstainedCorrectly: number }>;

interface Raw {
  question: Question;
  hits: { documentId: string; line: number; similarity: number }[];
}

/** Scores the raw results at one threshold. Pure, so the CI number and the tuning table agree. */
export function score(results: Raw[], threshold: number) {
  const rows = results.map(({ question, hits }) => {
    const kept = hits.filter((hit) => hit.similarity >= threshold);
    if (question.expect === "abstain") {
      return { question, kept, ok: kept.length === 0, expectedSimilarity: undefined as number | undefined };
    }
    const target = question.expect;
    const match = (hit: { documentId: string; line: number }) => hit.documentId === target.document && hit.line === target.line;
    return { question, kept, ok: kept.some(match), expectedSimilarity: hits.find(match)?.similarity };
  });
  const answerable = rows.filter((row) => row.question.expect !== "abstain");
  const offTopic = rows.filter((row) => row.question.expect === "abstain");
  return {
    rows,
    foundInTop3: answerable.filter((row) => row.ok).length,
    answerable: answerable.length,
    abstainedCorrectly: offTopic.filter((row) => row.ok).length,
    offTopic: offTopic.length,
  };
}

/** Runs fn in a transaction with the company set, like forTenant in the Worker. */
async function asCompany<T>(url: string, orgId: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  client.on("error", (error) => console.error("pg Client error:", error));
  await client.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

/** Search by words with Postgres full-text search, for the product-lookup comparison only. */
async function productsByWords(client: Client, orgId: string, text: string): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(
    `select name from products
     where org_id = $1
       and to_tsvector('english', name || ' ' || coalesce(description, '')) @@ plainto_tsquery('english', $2)
     order by ts_rank(to_tsvector('english', name || ' ' || coalesce(description, '')), plainto_tsquery('english', $2)) desc, name
     limit 3`,
    [orgId, text],
  );
  return rows.map((row) => row.name);
}

/** Reciprocal rank fusion (field guide F4): 1 / (60 + place) from each list, summed. */
function hybrid(byMeaning: string[], byWords: string[]): string[] {
  const scores = new Map<string, number>();
  for (const list of [byMeaning, byWords]) {
    list.forEach((name, index) => scores.set(name, (scores.get(name) ?? 0) + 1 / (60 + index + 1)));
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const thresholdArg = args.find((arg) => arg.startsWith("--threshold="));
  const set = JSON.parse(readFileSync(join(STEP_DIR, "evals", "retrieval.json"), "utf8")) as QuestionSet;
  const baseline = JSON.parse(readFileSync(join(STEP_DIR, "evals", "retrieval-baseline.json"), "utf8")) as Baseline;

  const values = embedSettings();
  const companies = new Map(parseEmbedOrgs(values.EMBED_ORGS).map((company) => [company.folder, company.orgId]));
  const embedder = scriptEmbedder(values);
  const threshold = thresholdArg ? Number(thresholdArg.split("=")[1]) : thresholdFor(embedder.model);
  if (!Number.isFinite(threshold)) throw new Error("--threshold must be a number, e.g. --threshold=0.55.");

  const migrateEnv = parseDotEnv(join(STEP_DIR, ".env.migrate"));
  const sharedUrl = process.env.EVAL_DATABASE_URL ?? process.env.DATABASE_URL ?? migrateEnv.DATABASE_URL;
  if (!sharedUrl) throw new Error("Set EVAL_DATABASE_URL, or DATABASE_URL in .env.migrate.");
  const urls = new Map<string, string>();
  for (const [folder, orgId] of companies) {
    urls.set(folder, process.env.EVAL_DATABASE_URL ?? (await ownerUrlFor(orgId, sharedUrl, migrateEnv)));
  }
  const orgOf = (company: string): string => {
    const orgId = companies.get(company);
    if (!orgId) throw new Error(`The question set names company "${company}", which is not in EMBED_ORGS.`);
    return orgId;
  };

  // Which engine the numbers came from (no host, no credentials).
  for (const [folder, url] of urls) {
    await asCompany(url, orgOf(folder), async (client) => {
      const { rows } = await client.query<{ pg: string; vector: string }>(
        "select current_setting('server_version') as pg, (select extversion from pg_extension where extname = 'vector') as vector",
      );
      console.log(`${folder}: Postgres ${rows[0].pg}, pgvector ${rows[0].vector}`);
    });
  }

  const vectors = await embedder.embed(set.questions.map((question) => question.question));
  const results: Raw[] = [];
  for (const [index, question] of set.questions.entries()) {
    const orgId = orgOf(question.company);
    const found = await asCompany(urls.get(question.company)!, orgId, (client) =>
      searchPolicyPassages(client, orgId, vectors[index], embedder.model, NO_THRESHOLD),
    );
    if (found.abstained) {
      throw new Error(`${question.company} has no passages from ${embedder.model} (${found.reason}). Run npm run embed first.`);
    }
    results.push({ question, hits: found.passages });
  }

  const report = score(results, threshold);
  console.log(`\nModel ${embedder.model}, threshold ${threshold}, top ${POLICY_RESULT_LIMIT}\n`);
  for (const row of report.rows) {
    const expect = row.question.expect === "abstain" ? "abstain" : `${row.question.expect.document}:${row.question.expect.line}`;
    const top = results.find((r) => r.question === row.question)!.hits[0];
    const expected = row.expectedSimilarity === undefined ? "" : ` expected-sim ${row.expectedSimilarity}`;
    console.log(
      `${row.ok ? "PASS" : "FAIL"}  ${row.question.id.padEnd(28)} expect ${expect.padEnd(16)} top ${top.documentId}:${top.line} sim ${top.similarity}${expected}`,
    );
  }

  // Tuning: the threshold must sit below every expected rule and above every off-topic top hit.
  const lowestExpected = Math.min(...report.rows.flatMap((row) => (row.expectedSimilarity === undefined ? [] : [row.expectedSimilarity])));
  const highestOffTopic = Math.max(
    ...results.filter((r) => r.question.expect === "abstain").map((r) => r.hits[0]?.similarity ?? -1),
  );
  console.log(`\nLowest similarity of an expected rule (in the raw top ${POLICY_RESULT_LIMIT}): ${lowestExpected}`);
  console.log(`Highest similarity of an off-topic question's top hit: ${highestOffTopic}`);
  console.log(
    lowestExpected > highestOffTopic
      ? `A threshold between ${highestOffTopic} and ${lowestExpected} separates them.`
      : "No threshold separates them: an off-topic question scores as high as a real answer.",
  );

  console.log(`\nFound in the top three: ${report.foundInTop3} of ${report.answerable}`);
  console.log(`Abstained when it should: ${report.abstainedCorrectly} of ${report.offTopic}`);

  if (args.includes("--words") && set.productLookups) {
    console.log("\nProduct lookups: top result by meaning / by words / hybrid");
    const lookups = set.productLookups.questions;
    const lookupVectors = await embedder.embed(lookups.map((lookup) => lookup.question));
    const tally = { meaning: 0, words: 0, hybrid: 0 };
    for (const [index, lookup] of lookups.entries()) {
      const orgId = orgOf(lookup.company);
      const { meaning, words } = await asCompany(urls.get(lookup.company)!, orgId, async (client) => ({
        meaning: (await searchProducts(client, orgId, lookupVectors[index], embedder.model, 3, threshold)).products.map((p) => p.name),
        words: await productsByWords(client, orgId, lookup.question),
      }));
      const merged = hybrid(meaning, words);
      tally.meaning += meaning[0] === lookup.expect ? 1 : 0;
      tally.words += words[0] === lookup.expect ? 1 : 0;
      tally.hybrid += merged[0] === lookup.expect ? 1 : 0;
      console.log(`  "${lookup.question}" -> ${meaning[0] ?? "(none)"} / ${words[0] ?? "(none)"} / ${merged[0] ?? "(none)"}  expect ${lookup.expect}`);
    }
    console.log(`  Top result right: meaning ${tally.meaning}, words ${tally.words}, hybrid ${tally.hybrid} of ${lookups.length}`);
  }

  const floor = baseline[embedder.model];
  if (!floor) {
    console.error(`\nNo baseline for ${embedder.model} in evals/retrieval-baseline.json.`);
    process.exitCode = 1;
    return;
  }
  if (report.foundInTop3 < floor.foundInTop3 || report.abstainedCorrectly < floor.abstainedCorrectly) {
    console.error(
      `\nRetrieval got worse than the baseline (${floor.foundInTop3} found, ${floor.abstainedCorrectly} abstained).`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(`\nAt or above the baseline (${floor.foundInTop3} found, ${floor.abstainedCorrectly} abstained).`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
