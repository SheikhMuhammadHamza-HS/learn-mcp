/**
 * Loads each company's sales policies as one passage per rule, with an
 * embedding for every passage, and embeds any product description that has
 * no embedding yet (or one from another model).
 *
 * Usage: npm run embed
 *
 * Runs on your machine, not in the Worker. It reads two git-ignored files:
 * - .env.embed (see .env.embed.example):
 *     EMBEDDINGS             "workers-ai" (bge-m3, the default) or "test"
 *     WORKERS_AI_ACCOUNT_ID  your Cloudflare account id
 *     WORKERS_AI_API_TOKEN   a token with Workers AI Read and Edit only
 *     EMBED_ORGS             folder:company id pairs, e.g. alpha:<id>,beta:<id>
 *   The token is deliberately not called CLOUDFLARE_API_TOKEN: Wrangler
 *   picks that name up for deploys too, and this token must only embed.
 * - .env.migrate: the owner connection strings, DATABASE_URL for the shared
 *   database and DATABASE_URL_<NAME> for each dedicated one.
 *
 * Each company's policies are read from policies/<folder>/*.md, and the file
 * name is the document id (returns.md -> "returns"). A company is written to
 * its own database, found the same way the Worker's tenant router finds it
 * (the tenants table in the shared database), and always with its company
 * set for the transaction, because row-level security is forced even for
 * the owner. Re-running replaces each document with its current version.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";
import {
  parseEmbeddingsMode,
  restEmbedder,
  testEmbedder,
  toVectorLiteral,
  type Embedder,
} from "../src/embeddings.ts";
import { DOCUMENT_ID_PATTERN, splitIntoRules, type SplitDocument } from "../src/policies.ts";
import { parseDotEnv } from "./migrate.ts";
import { ownerUrlVariable } from "./migrate-all.ts";
import { assertLooksLikeCompanyId } from "./seed-company.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STEP_DIR = join(__dirname, "..");
const POLICIES_DIR = join(STEP_DIR, "policies");
const UPDATED_BY = "script:npm run embed";

export interface CompanyToEmbed {
  folder: string;
  orgId: string;
}

/** "alpha:<id>,beta:<id>" -> [{ folder: "alpha", orgId: "<id>" }, ...]. Never echoes an id it refuses. */
export function parseEmbedOrgs(value: string | undefined): CompanyToEmbed[] {
  if (!value || !value.trim()) {
    throw new Error("Set EMBED_ORGS in .env.embed, for example EMBED_ORGS=alpha:<company id>,beta:<company id>.");
  }
  const companies = value.split(",").map((pair) => {
    const [folder, orgId, extra] = pair.trim().split(":");
    if (!folder || !orgId || extra !== undefined || !/^[a-z0-9-]{1,40}$/.test(folder)) {
      throw new Error('Each EMBED_ORGS entry must look like "folder:company id", for example alpha:<company id>.');
    }
    assertLooksLikeCompanyId(orgId);
    return { folder, orgId };
  });
  if (new Set(companies.map((company) => company.orgId)).size !== companies.length) {
    throw new Error("EMBED_ORGS names the same company twice.");
  }
  return companies;
}

/** Every policies/<folder>/*.md file, split into one passage per rule. */
export function readPolicyFolder(folder: string): { documentId: string; document: SplitDocument }[] {
  const dir = join(POLICIES_DIR, folder);
  if (!existsSync(dir)) throw new Error(`No policy folder policies/${folder}/.`);
  const files = readdirSync(dir).filter((name) => name.endsWith(".md")).sort();
  if (files.length === 0) throw new Error(`policies/${folder}/ has no .md files.`);
  return files.map((file) => {
    const documentId = file.slice(0, -".md".length);
    if (!DOCUMENT_ID_PATTERN.test(documentId)) {
      throw new Error(`policies/${folder}/${file}: the file name must be lowercase letters, digits and "-".`);
    }
    try {
      return { documentId, document: splitIntoRules(readFileSync(join(dir, file), "utf8")) };
    } catch (error) {
      throw new Error(`policies/${folder}/${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

export function embedSettings(): Record<string, string | undefined> {
  const fromFile = parseDotEnv(join(STEP_DIR, ".env.embed"));
  const pick = (name: string): string | undefined => process.env[name] ?? fromFile[name];
  return {
    EMBEDDINGS: pick("EMBEDDINGS") ?? "workers-ai",
    WORKERS_AI_ACCOUNT_ID: pick("WORKERS_AI_ACCOUNT_ID"),
    WORKERS_AI_API_TOKEN: pick("WORKERS_AI_API_TOKEN"),
    EMBED_ORGS: pick("EMBED_ORGS"),
  };
}

/** The embedder named by EMBEDDINGS. A missing account id or token is named, never shown. */
export function scriptEmbedder(values: Record<string, string | undefined>): Embedder {
  if (parseEmbeddingsMode(values.EMBEDDINGS) === "test") return testEmbedder();
  const accountId = values.WORKERS_AI_ACCOUNT_ID;
  const apiToken = values.WORKERS_AI_API_TOKEN;
  if (!accountId || !apiToken) {
    throw new Error("Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env.embed (see .env.embed.example).");
  }
  return restEmbedder({ accountId, apiToken });
}

/** The owner connection string of a company's own database, chosen as the tenant router chooses it. */
export async function ownerUrlFor(orgId: string, sharedUrl: string, env: Record<string, string>): Promise<string> {
  const client = new Client({ connectionString: sharedUrl });
  client.on("error", (error) => console.error("pg Client error:", error));
  await client.connect();
  try {
    // tenants is ENABLE (not FORCE) row level security, so the owner sees every row (migration 0007).
    const { rows } = await client.query<{ tier: string; database_binding: string | null }>(
      "select tier, database_binding from tenants where org_id = $1",
      [orgId],
    );
    const row = rows[0];
    if (!row || row.tier === "shared") return sharedUrl;
    const variable = ownerUrlVariable(row.database_binding ?? "");
    const url = process.env[variable] ?? env[variable];
    if (!url) throw new Error(`This company is on a dedicated database; set ${variable} in .env.migrate.`);
    return url;
  } finally {
    await client.end();
  }
}

export async function embedCompany(
  databaseUrl: string,
  company: CompanyToEmbed,
  embedder: Embedder,
): Promise<{ documents: number; passages: number; products: number }> {
  const documents = readPolicyFolder(company.folder);
  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (error) => console.error("pg Client error:", error));
  await client.connect();
  try {
    // 1. Read which products still need an embedding, in a short transaction.
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [company.orgId]);
    const { rows: products } = await client.query<{ product_id: number; description: string }>(
      `select product_id, description from products
       where org_id = $1 and description is not null
         and description_embedding_model is distinct from $2
       order by product_id`,
      [company.orgId, embedder.model],
    );
    await client.query("commit");

    // 2. Embed outside any transaction: a slow network call must not hold one open.
    const passageTexts = documents.flatMap(({ document }) => document.passages.map((passage) => passage.content));
    const vectors = await embedder.embed([...passageTexts, ...products.map((product) => product.description)]);
    const passageVectors = vectors.slice(0, passageTexts.length);
    const productVectors = vectors.slice(passageTexts.length);

    // 3. Write everything for this company in one transaction, so a failure leaves the old version.
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [company.orgId]);
    let next = 0;
    for (const { documentId, document } of documents) {
      // Deleting the document deletes its passages too (on delete cascade).
      await client.query("delete from policy_documents where org_id = $1 and document_id = $2", [company.orgId, documentId]);
      await client.query(
        "insert into policy_documents (org_id, document_id, title, updated_by) values ($1, $2, $3, $4)",
        [company.orgId, documentId, document.title, UPDATED_BY],
      );
      for (const passage of document.passages) {
        await client.query(
          `insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model)
           values ($1, $2, $3, $4, $5::vector, $6)`,
          [company.orgId, documentId, passage.line, passage.content, toVectorLiteral(passageVectors[next++]), embedder.model],
        );
      }
    }
    for (const [index, product] of products.entries()) {
      await client.query(
        `update products set description_embedding = $3::vector, description_embedding_model = $4
         where org_id = $1 and product_id = $2`,
        [company.orgId, product.product_id, toVectorLiteral(productVectors[index]), embedder.model],
      );
    }
    await client.query("commit");
    return { documents: documents.length, passages: passageTexts.length, products: products.length };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const values = embedSettings();
  const companies = parseEmbedOrgs(values.EMBED_ORGS);
  const embedder = scriptEmbedder(values);
  const migrateEnv = parseDotEnv(join(STEP_DIR, ".env.migrate"));
  const sharedUrl = process.env.DATABASE_URL ?? migrateEnv.DATABASE_URL;
  if (!sharedUrl) throw new Error("DATABASE_URL is not set. Add it to .env.migrate.");

  console.log(`Embedding with ${embedder.model}.`);
  for (const company of companies) {
    const url = await ownerUrlFor(company.orgId, sharedUrl, migrateEnv);
    const result = await embedCompany(url, company, embedder);
    console.log(
      `${company.folder}: ${result.documents} documents, ${result.passages} passages, ${result.products} product descriptions embedded.`,
    );
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
