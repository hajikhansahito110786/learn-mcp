// The ONE place in the Worker that turns text into embeddings. test/architecture.spec.ts fails if
// any other file in src/ uses the AI binding, so passages and questions can never be embedded by
// two different models.
//
// Which embedder runs is chosen by the EMBEDDER variable:
//   - not set, or "workers-ai": bge-m3 on Workers AI, through the AI binding (production);
//   - "test": the deterministic test embedder (src/vectors.ts), for unit tests and CI. It is set
//     ONLY in vitest.config.ts, never in wrangler.jsonc (a test checks that).
// Anything else throws: an unknown embedder is refused, not guessed.
import {
  EMBEDDING_MODEL, EmbeddingError, TEST_EMBEDDING_MODEL, checkVectors, testEmbed, type EmbeddingModel,
} from "./vectors";

export type Embedded = { model: EmbeddingModel; vectors: number[][] };

// Texts per Workers AI call. Small batches keep each call well inside the model's limits.
const BATCH_SIZE = 50;

export function embedderMode(env: Env): "workers-ai" | "test" {
  // EMBEDDER is not declared in wrangler.jsonc on purpose, so it is not on the generated Env type.
  const raw = (env as unknown as Record<string, unknown>).EMBEDDER;
  if (raw === undefined || raw === "" || raw === "workers-ai") return "workers-ai";
  if (raw === "test") return "test";
  throw new EmbeddingError("EMBEDDER must be workers-ai or test; refusing to guess an embedder");
}

// The model that will embed the next text: the search compares only vectors made by it.
export function currentModel(env: Env): EmbeddingModel {
  return embedderMode(env) === "test" ? TEST_EMBEDDING_MODEL : EMBEDDING_MODEL;
}

// Embeds every text with the same model and fails loudly unless each vector has 1,024 finite
// numbers (checkVectors). Never returns a partial result.
export async function embed(env: Env, texts: string[]): Promise<Embedded> {
  if (texts.length === 0) return { model: currentModel(env), vectors: [] };
  if (texts.some((t) => typeof t !== "string" || t.trim() === "")) {
    throw new EmbeddingError("can't embed an empty text");
  }

  if (embedderMode(env) === "test") {
    return { model: TEST_EMBEDDING_MODEL, vectors: checkVectors(texts.map(testEmbed), texts.length) };
  }

  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    // truncate_inputs: false: a text too long for the model is an error, never silently cut
    // (a cut passage would be cited for words the model never read).
    let result: unknown;
    try {
      result = await env.AI.run(EMBEDDING_MODEL, { text: batch, truncate_inputs: false });
    } catch (e) {
      // Only the error's kind: a model error can quote the input text.
      throw new EmbeddingError(`Workers AI call failed (${e instanceof Error ? e.name : "unknown error"})`);
    }
    const data = (result as { data?: unknown }).data;
    vectors.push(...checkVectors(data, batch.length));
  }
  return { model: EMBEDDING_MODEL, vectors };
}
