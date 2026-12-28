import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { workerEmbedder } from "../src/embed";
import {
  BGE_M3_MODEL,
  EMBEDDING_DIMENSIONS,
  EmbeddingError,
  TEST_MODEL,
  bindingEmbedder,
  checkVectors,
  cosineSimilarity,
  parseEmbeddingsMode,
  restEmbedder,
  testEmbedder,
  testLexiconVector,
  toVectorLiteral,
} from "../src/embeddings";
import { splitIntoRules } from "../src/policies";
import { POLICY_FILES } from "./policy-files";

const vector = (length = EMBEDDING_DIMENSIONS, value = 0.01) => new Array<number>(length).fill(value);

describe("checkVectors fails loudly unless every vector has 1,024 numbers", () => {
  it("accepts one 1,024-number vector per text", () => {
    expect(checkVectors([vector(), vector()], 2, "m")).toHaveLength(2);
  });

  it("refuses a vector of the wrong length, the wrong count, or a value that is not a number", () => {
    expect(() => checkVectors([vector(1023)], 1, "m")).toThrow(/1023 numbers.*1024/);
    expect(() => checkVectors([vector()], 2, "m")).toThrow(/1 vectors for 2 texts/);
    expect(() => checkVectors([[...vector(1023), Number.NaN]], 1, "m")).toThrow(EmbeddingError);
    expect(() => checkVectors("nope", 1, "m")).toThrow(EmbeddingError);
  });
});

describe("bindingEmbedder (bge-m3 through the AI binding)", () => {
  it("sends the texts in batches and checks every batch", async () => {
    const calls: string[][] = [];
    const embedder = bindingEmbedder({
      run: async (model, inputs) => {
        expect(model).toBe(BGE_M3_MODEL);
        calls.push(inputs.text);
        return { shape: [inputs.text.length, EMBEDDING_DIMENSIONS], data: inputs.text.map(() => vector()) };
      },
    });
    const texts = Array.from({ length: 60 }, (_, i) => `text ${i}`);
    const vectors = await embedder.embed(texts);
    expect(vectors).toHaveLength(60);
    expect(calls.map((batch) => batch.length)).toEqual([50, 10]);
    expect(embedder.model).toBe(BGE_M3_MODEL);
  });

  it("fails when the model returns the wrong number of dimensions or an unexpected shape", async () => {
    const short = bindingEmbedder({ run: async () => ({ data: [vector(768)] }) });
    await expect(short.embed(["a"])).rejects.toThrow(/768 numbers/);
    const odd = bindingEmbedder({ run: async () => ({ response: [] }) });
    await expect(odd.embed(["a"])).rejects.toThrow(/keys: response/);
  });
});

describe("restEmbedder (bge-m3 from a script)", () => {
  it("unwraps the REST result and never puts the token in an error", async () => {
    const ok = restEmbedder({
      accountId: "acct",
      apiToken: "secret-token-value",
      fetch: async (url, init) => {
        expect(String(url)).toContain("/accounts/acct/ai/run/@cf/baai/bge-m3");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer secret-token-value");
        return Response.json({ success: true, result: { data: [vector()] } });
      },
    });
    expect(await ok.embed(["a"])).toHaveLength(1);

    const refused = restEmbedder({
      accountId: "acct",
      apiToken: "secret-token-value",
      fetch: async () => Response.json({ success: false, errors: [{ message: "Authentication error" }] }, { status: 403 }),
    });
    const error = (await refused.embed(["a"]).then(
      () => new Error("expected a refusal"),
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toContain("HTTP 403");
    expect(error.message).not.toContain("secret-token-value");
  });
});

describe("the test embedder (test-lexicon-v1) only checks the pipeline", () => {
  it("is selected in tests by EMBEDDINGS=test, so no test calls Workers AI", () => {
    expect(env.EMBEDDINGS).toBe("test");
    expect(workerEmbedder().model).toBe(TEST_MODEL);
  });

  it("is deterministic and gives unit-length 1,024-number vectors", async () => {
    const [a, b] = await testEmbedder().embed(["Opened items can be returned", "Opened items can be returned"]);
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(a).toEqual(b);
    expect(cosineSimilarity(a, a)).toBeCloseTo(1, 6);
    await expect(testEmbedder().embed([" "])).rejects.toThrow(/empty text/);
  });

  it("puts a question nearest the rule that answers it, and far from everything when off-topic", () => {
    const alpha = POLICY_FILES.filter((file) => file.folder === "alpha").flatMap(({ documentId, text }) =>
      splitIntoRules(text).passages.map((passage) => ({ documentId, ...passage, v: testLexiconVector(passage.content) })),
    );
    const top = (question: string) => {
      const q = testLexiconVector(question);
      return alpha
        .map((passage) => ({ ...passage, similarity: cosineSimilarity(q, passage.v) }))
        .sort((x, y) => y.similarity - x.similarity)[0];
    };

    const money = top("Can a customer get their money back for something they opened?");
    expect([money.documentId, money.line]).toEqual(["returns", 4]);
    const discount = top("What is the biggest discount for a first-time buyer?");
    expect([discount.documentId, discount.line]).toEqual(["discounts", 3]);
    const overdue = top("What happens when an invoice is overdue and unpaid?");
    expect(overdue.documentId).toBe("credit-terms");

    // The test embedder's own threshold is 0.3 (plan.md). bge-m3's is set from the question set.
    expect(top("What is the capital of France?").similarity).toBeLessThan(0.3);
  });
});

describe("helpers", () => {
  it("refuses an unknown EMBEDDINGS value instead of silently picking one", () => {
    expect(parseEmbeddingsMode("workers-ai")).toBe("workers-ai");
    expect(() => parseEmbeddingsMode("workers_ai")).toThrow(/must be/);
    expect(() => parseEmbeddingsMode(undefined)).toThrow(/unset/);
  });

  it("writes a vector in pgvector's text form", () => {
    expect(toVectorLiteral([0.5, -1, 2])).toBe("[0.5,-1,2]");
  });
});
