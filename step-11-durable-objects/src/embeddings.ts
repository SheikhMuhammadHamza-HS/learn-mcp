/**
 * Embeddings: text in, 1,024 numbers out, so that texts with similar meaning
 * get similar numbers (book lessons 19.13 and 19.14, field guide F4).
 *
 * This file is plain TypeScript with no Workers import, so the Worker
 * (through the AI binding) and scripts/embed.ts (through the Workers AI REST
 * API, on the learner's machine) share one implementation and one check.
 *
 * Two embedders:
 * - "workers-ai": the real model, @cf/baai/bge-m3. Used by the deployed
 *   Worker and by `npm run embed` / `npm run eval:retrieval`.
 * - "test": test-lexicon-v1, a deterministic stand-in for unit tests and CI.
 *   It is NOT a model. It only proves the pipeline works (company filter,
 *   citations, threshold, abstain, dimensions). Search quality and the real
 *   threshold are measured with bge-m3 only.
 *
 * A question and the passages it is compared with must come from the same
 * model: each model places meanings in its own space, so a bge-m3 vector and
 * a test-lexicon vector are not comparable at all. Every stored vector keeps
 * the name of the model that made it (embedding_model) for that reason.
 */

export const EMBEDDING_DIMENSIONS = 1024;
export const BGE_M3_MODEL = "@cf/baai/bge-m3";
export const TEST_MODEL = "test-lexicon-v1";

// How many texts go to Workers AI in one call. The bge-m3 page gives no
// batch limit, so stay small; the policies are a few dozen rules.
const BATCH_SIZE = 50;

export type EmbeddingsMode = "workers-ai" | "test";

export interface Embedder {
  /** The model name stored next to every vector this embedder makes. */
  readonly model: string;
  /** One vector of exactly EMBEDDING_DIMENSIONS numbers per input text, in order. */
  embed(texts: string[]): Promise<number[][]>;
}

/** Thrown when a model returns something that is not one 1,024-number vector per text. */
export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

/**
 * Fails loudly unless there is exactly one vector per text and every vector
 * has 1,024 finite numbers. A wrong length would not fit the vector(1024)
 * column, and a silently wrong vector would make every search meaningless.
 */
export function checkVectors(vectors: unknown, expectedCount: number, model: string): number[][] {
  if (!Array.isArray(vectors)) {
    throw new EmbeddingError(`${model} returned no list of vectors.`);
  }
  if (vectors.length !== expectedCount) {
    throw new EmbeddingError(`${model} returned ${vectors.length} vectors for ${expectedCount} texts.`);
  }
  return vectors.map((vector, index) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      const length = Array.isArray(vector) ? vector.length : "no";
      throw new EmbeddingError(
        `${model} returned ${length} numbers for text ${index + 1}; expected exactly ${EMBEDDING_DIMENSIONS}.`,
      );
    }
    if (!vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
      throw new EmbeddingError(`${model} returned a vector with a value that is not a number for text ${index + 1}.`);
    }
    return vector as number[];
  });
}

/**
 * Takes the vectors out of a bge-m3 result. The Cloudflare page does not show
 * the response shape, so this accepts the embeddings-model shape
 * ({ data: number[][] }) and otherwise says which keys it got instead.
 */
export function vectorsFromBgeM3Result(result: unknown): unknown {
  if (result && typeof result === "object" && "data" in result) {
    return (result as { data: unknown }).data;
  }
  const keys = result && typeof result === "object" ? Object.keys(result).join(", ") || "none" : typeof result;
  throw new EmbeddingError(`${BGE_M3_MODEL} returned an unexpected result (keys: ${keys}); expected a "data" list.`);
}

function rejectEmptyTexts(texts: string[]): void {
  if (texts.some((text) => text.trim().length === 0)) {
    throw new EmbeddingError("Cannot embed an empty text.");
  }
}

/** Splits texts into batches, embeds each with `run`, and checks every batch. */
async function embedInBatches(
  texts: string[],
  model: string,
  run: (batch: string[]) => Promise<unknown>,
): Promise<number[][]> {
  rejectEmptyTexts(texts);
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += BATCH_SIZE) {
    const batch = texts.slice(start, start + BATCH_SIZE);
    vectors.push(...checkVectors(vectorsFromBgeM3Result(await run(batch)), batch.length, model));
  }
  return vectors;
}

/** The part of the Worker's AI binding this file needs. */
export interface AiRunner {
  run(model: string, inputs: { text: string[] }): Promise<unknown>;
}

/** bge-m3 through the Worker's AI binding. */
export function bindingEmbedder(ai: AiRunner): Embedder {
  return {
    model: BGE_M3_MODEL,
    embed: (texts) => embedInBatches(texts, BGE_M3_MODEL, (batch) => ai.run(BGE_M3_MODEL, { text: batch })),
  };
}

/**
 * bge-m3 through the Workers AI REST API, for scripts on the learner's
 * machine. The token never appears in an error message.
 */
export function restEmbedder(options: {
  accountId: string;
  apiToken: string;
  fetch?: typeof fetch;
}): Embedder {
  const doFetch = options.fetch ?? fetch;
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}/ai/run/${BGE_M3_MODEL}`;
  return {
    model: BGE_M3_MODEL,
    embed: (texts) =>
      embedInBatches(texts, BGE_M3_MODEL, async (batch) => {
        const response = await doFetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${options.apiToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const body = (await response.json().catch(() => null)) as {
          success?: boolean;
          result?: unknown;
          errors?: { message?: string }[];
        } | null;
        if (!response.ok || !body || body.success === false) {
          const reasons = body?.errors?.map((error) => error.message).filter(Boolean).join("; ") || "no details";
          throw new EmbeddingError(`Workers AI refused the request (HTTP ${response.status}): ${reasons}.`);
        }
        return body.result;
      }),
  };
}

// ---------------------------------------------------------------------------
// test-lexicon-v1: a deterministic stand-in for tests and CI. Not a model.
//
// Each concept below owns one dimension; words and phrases that mean the
// same thing in these policies map to the same concept, so "money back"
// lands near "refund". Any other word is hashed into the upper dimensions
// with a smaller weight, so an off-topic question shares almost nothing with
// a policy. The same text always gives the same numbers, with no network.
// ---------------------------------------------------------------------------

const CONCEPTS: Record<string, string[]> = {
  discount: ["discount", "discounted", "off", "reduction", "markdown", "cheaper", "deal", "price cut"],
  percent: ["percent", "%"],
  limit: ["limit", "maximum", "max", "most", "cap", "up to", "highest", "biggest"],
  new_customer: ["new customer", "first order", "first time", "first-time", "new client", "new buyer"],
  repeat_customer: ["repeat", "existing", "regular", "loyal", "returning customer"],
  bulk: ["bulk", "large order", "big order", "wholesale", "volume"],
  approval: ["approval", "approve", "approved", "manager", "sign off", "permission", "allowed"],
  return: ["return", "returned", "send back", "bring back", "give back"],
  refund: ["refund", "refunded", "money back", "reimburse", "paid back"],
  exchange: ["exchange", "swap", "replace", "replacement"],
  opened: ["opened", "unsealed", "used", "open box"],
  damaged: ["damaged", "broken", "faulty", "defective", "arrived broken"],
  days: ["day", "week", "month", "within", "deadline", "how long"],
  receipt: ["receipt", "proof of purchase", "invoice number"],
  credit: ["credit", "on account", "pay later", "buy now pay later"],
  terms: ["term", "net", "due", "payment term"],
  invoice: ["invoice", "bill", "statement"],
  payment: ["pay", "payment", "paid", "settle"],
  late: ["late", "overdue", "past due", "missed payment", "unpaid"],
  fee: ["fee", "interest", "charge", "penalty", "surcharge"],
  hold: ["hold", "stop", "suspend", "block", "on hold"],
  writing: ["pen", "write", "writing", "ink", "ballpoint"],
  paper: ["paper", "sheet", "page", "notebook", "notes", "note"],
  marking: ["highlight", "highlighter", "mark", "marker", "whiteboard", "dry-erase"],
  fastening: ["staple", "stapler", "clip", "binder", "fasten", "hold together"],
  organizing: ["organizer", "organise", "organize", "tidy", "tray", "compartment"],
  sticky: ["sticky", "reminder", "post-it"],
  cold: ["cold", "cool", "freezer", "fridge", "refrigerated", "vaccine", "temperature"],
};

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "is", "are", "be", "it", "its",
  "do", "does", "we", "our", "us", "i", "my", "you", "your", "they", "their", "this", "that",
  "with", "at", "by", "from", "what", "which", "who", "how", "if", "any", "all", "than", "as",
  "there", "has", "have", "will", "should", "would", "get", "give", "s",
]);

const CONCEPT_NAMES = Object.keys(CONCEPTS);
const BIAS_DIMENSION = 0;
const CONCEPT_OFFSET = 1;
const HASHED_START = 256;

// Longest phrases first, so "first order" wins over "order".
const PHRASES = Object.entries(CONCEPTS)
  .flatMap(([concept, words]) => words.filter((word) => /[\s-]/.test(word)).map((phrase) => ({ phrase, concept })))
  .sort((a, b) => b.phrase.length - a.phrase.length);

const SINGLE_WORDS = new Map<string, string>();
for (const [concept, words] of Object.entries(CONCEPTS)) {
  for (const word of words) if (!/[\s-]/.test(word)) SINGLE_WORDS.set(word, concept);
}

/** Very small stemming: "returns" -> "return", "days" -> "day". Enough for this lexicon. */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith("es") && !word.endsWith("ses")) return word.slice(0, -1);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** FNV-1a, so a word always lands in the same hashed dimension. */
function hashWord(word: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    hash ^= word.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return HASHED_START + (hash % (EMBEDDING_DIMENSIONS - HASHED_START));
}

/** test-lexicon-v1 for one text: deterministic, unit length, 1,024 numbers. */
export function testLexiconVector(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  // A small constant keeps the vector from ever being all zeros (cosine
  // distance is undefined for a zero vector), without making unrelated
  // texts look similar.
  vector[BIAS_DIMENSION] = 0.1;

  let rest = ` ${text.toLowerCase().replace(/[^a-z0-9%\s-]/g, " ")} `;
  for (const { phrase, concept } of PHRASES) {
    const pattern = ` ${phrase} `;
    while (rest.includes(pattern)) {
      vector[CONCEPT_OFFSET + CONCEPT_NAMES.indexOf(concept)] += 1;
      rest = rest.replace(pattern, " ");
    }
  }
  for (const raw of rest.replace(/%/g, " % ").split(/[\s-]+/)) {
    if (!raw || STOPWORDS.has(raw) || /^\d+$/.test(raw)) continue;
    const word = stem(raw);
    const concept = SINGLE_WORDS.get(raw) ?? SINGLE_WORDS.get(word);
    if (concept) vector[CONCEPT_OFFSET + CONCEPT_NAMES.indexOf(concept)] += 1;
    else vector[hashWord(word)] += 0.5;
  }

  const length = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return vector.map((value) => value / length);
}

/** The deterministic test embedder. Checked like the real one, so tests exercise the same guard. */
export function testEmbedder(): Embedder {
  return {
    model: TEST_MODEL,
    embed: async (texts) => {
      rejectEmptyTexts(texts);
      return checkVectors(texts.map(testLexiconVector), texts.length, TEST_MODEL);
    },
  };
}

/**
 * Picks the embedder from the EMBEDDINGS setting. Anything other than
 * "workers-ai" or "test" is refused, so a typo never silently switches a
 * deployed server to the test embedder.
 */
export function parseEmbeddingsMode(value: string | undefined): EmbeddingsMode {
  if (value === "workers-ai" || value === "test") return value;
  throw new EmbeddingError(`EMBEDDINGS must be "workers-ai" or "test", not ${value === undefined ? "unset" : `"${value}"`}.`);
}

/** Cosine similarity, 1 minus pgvector's <=> distance. Used by tests and the eval report. */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** A vector as pgvector's text form, "[0.1,0.2,...]", for a $n::vector parameter. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
