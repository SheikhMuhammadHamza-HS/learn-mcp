import { env } from "cloudflare:workers";
import { bindingEmbedder, parseEmbeddingsMode, testEmbedder, type AiRunner, type Embedder } from "./embeddings";

/**
 * The Worker's embedder, chosen by the EMBEDDINGS setting: bge-m3 through
 * the AI binding when deployed ("workers-ai"), the deterministic test
 * embedder in tests ("test", set in vitest.config.ts).
 */
export function workerEmbedder(): Embedder {
  if (parseEmbeddingsMode(env.EMBEDDINGS) === "test") return testEmbedder();
  // The AI binding's run() is typed per model; bge-m3 takes { text: string[] }.
  const ai: AiRunner = {
    run: (model, inputs) => env.AI.run(model as "@cf/baai/bge-m3", inputs),
  };
  return bindingEmbedder(ai);
}

/** Embeds texts for the Worker, failing loudly unless every vector has 1,024 numbers. */
export function embed(texts: string[]): Promise<number[][]> {
  return workerEmbedder().embed(texts);
}
