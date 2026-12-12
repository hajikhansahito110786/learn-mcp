// Vectors: the pure part of search by meaning, shared by the Worker (src/embed.ts, src/policy.ts),
// the owner scripts (scripts/embed.ts, scripts/eval-retrieval.ts) and the seeds.
//
// It imports nothing and uses only plain TypeScript (no enums, no namespaces), so Node can run it
// straight from the scripts and the Worker can bundle it. It never calls a model itself: only
// src/embed.ts (Worker) and scripts/embed.ts (REST, on your machine) do.

// The model the book uses (field guide F4). Its vectors have 1,024 numbers, which is why the
// columns in migration 009 are vector(1024).
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

// The deterministic test embedder's name, stored in embedding_model like a real model's. A search
// only compares vectors made by the same model, so test vectors and bge-m3 vectors never mix.
export const TEST_EMBEDDING_MODEL = "test-embedder-v1";

export type EmbeddingModel = typeof EMBEDDING_MODEL | typeof TEST_EMBEDDING_MODEL;

// The lowest similarity (1 - cosine distance) a search accepts, per model and per search. Below
// it, the tool abstains. Similarities from different models live on different scales, so each
// model has its own. Tuned with npm run eval:retrieval on evals/retrieval.json; see RETRIEVAL.md.
// - bge-m3: STARTING VALUES, not yet measured. Run the real-model eval, pick the policy threshold
//   from its sweep, record it in RETRIEVAL.md and NOTES.md, then --write-baseline.
// - test embedder: 0.15, from its sweep (the highest that still abstains on both off-topic
//   questions while finding 8/10). It guards the plumbing in CI; it says nothing about meaning.
// The product thresholds have no question set of their own yet: keep them at or below the
// policy threshold, and check find_products by hand in Claude and ChatGPT.
export const ABSTAIN_THRESHOLDS: Record<EmbeddingModel, { policy: number; product: number }> = {
  [EMBEDDING_MODEL]: { policy: 0.5, product: 0.45 },
  [TEST_EMBEDDING_MODEL]: { policy: 0.15, product: 0.15 },
};

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

// Fails loudly unless there is exactly one vector per text and every vector has exactly 1,024
// finite numbers. A wrong-sized vector would be refused by Postgres anyway, but a vector of NaN
// or a missing one must never reach the database or a comparison.
export function checkVectors(vectors: unknown, expectedCount: number): number[][] {
  if (!Array.isArray(vectors)) throw new EmbeddingError("the model returned no list of vectors");
  if (vectors.length !== expectedCount) {
    throw new EmbeddingError(`expected ${expectedCount} vectors, got ${vectors.length}`);
  }
  vectors.forEach((v: unknown, i) => {
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS) {
      const got = Array.isArray(v) ? v.length : typeof v;
      throw new EmbeddingError(`vector ${i} has ${got} numbers, expected ${EMBEDDING_DIMENSIONS}`);
    }
    if (!v.every((x: unknown) => typeof x === "number" && Number.isFinite(x))) {
      throw new EmbeddingError(`vector ${i} contains a value that is not a finite number`);
    }
  });
  return vectors as number[][];
}

// pgvector's text form, sent as a query parameter and cast with ::vector.
export function toPgVector(v: number[]): string {
  return `[${v.join(",")}]`;
}

// Cosine similarity, the same number the SQL computes as 1 - (a <=> b). Used by the retrieval
// eval, which ranks passages in memory exactly as pgvector's exact (sequential) scan does.
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) throw new EmbeddingError("vectors of different lengths can't be compared");
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

// ---------- The deterministic test embedder ----------
//
// For unit tests and CI only: no network, no Cloudflare login, the same vector every time. Each
// word (lowercased, lightly stemmed, common words dropped) is hashed to one of the 1,024 slots,
// and the vector is scaled to length 1. Texts that share words get similar vectors, so it can
// check the plumbing (splitting, storing, ranking, citing, abstaining, tenant isolation). It
// knows nothing about meaning: "PO" and "purchase order" share no words, so it can't match them.
// Only the real model measures meaning (npm run eval:retrieval -- --embedder workers-ai).
const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does", "for", "from", "i", "if", "in",
  "is", "it", "its", "me", "my", "of", "on", "or", "our", "so", "that", "the", "their", "this", "to",
  "us", "we", "what", "when", "which", "who", "will", "with", "you", "your",
]);

function stem(word: string): string {
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (word.length > suffix.length + 3 && word.endsWith(suffix)) return word.slice(0, -suffix.length);
  }
  return word;
}

// FNV-1a, 32 bits: a small, stable hash, so the same word always lands in the same slot.
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function testEmbed(text: string): number[] {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== "" && !STOP_WORDS.has(w));
  for (const word of words) {
    const h = fnv1a(stem(word));
    v[h % EMBEDDING_DIMENSIONS] += (h >>> 16) & 1 ? 1 : -1;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  // A text with no words left (for example "is it?") still gets a valid unit vector, along one
  // fixed slot, so it is close to almost nothing and the search abstains.
  if (norm === 0) {
    v[EMBEDDING_DIMENSIONS - 1] = 1;
    return v;
  }
  return v.map((x) => x / norm);
}
