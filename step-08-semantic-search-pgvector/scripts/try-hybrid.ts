// npm run try:hybrid: does search by words help beside search by meaning? (book lesson 19.14)
//
//   npm run try:hybrid                              test embedder: no token, no network
//   npm run try:hybrid -- --embedder workers-ai     bge-m3 (WORKERS_AI_API_TOKEN, WORKERS_AI_ACCOUNT_ID)
//
// In memory, over the eight sample products, with their names and descriptions read from
// migration 009 (the text find_products searches). For each question in evals/product-codes.json
// it ranks the products three ways and reports how often the expected product comes FIRST:
//   - by meaning: cosine similarity to the description's embedding (what find_products does);
//   - by words: how many of the question's words appear in the name or description, the way
//     Postgres full-text search with the 'simple' configuration matches them (lowercased, no
//     stemming), so "10kg" matches only "10kg";
//   - hybrid: the two rankings merged by reciprocal rank fusion (1 / (60 + rank), summed).
// Add hybrid search to find_products only if it helps the code questions WITHOUT hurting the
// meaning questions, with the real model. Record the result in RETRIEVAL.md.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { EMBEDDING_MODEL, TEST_EMBEDDING_MODEL, cosineSimilarity, testEmbed } from "../src/vectors.ts";
import { embedRemote } from "./workers-ai.ts";

const { values } = parseArgs({ options: { embedder: { type: "string", default: "test" } } });
if (values.embedder !== "test" && values.embedder !== "workers-ai") {
  console.error("--embedder must be test or workers-ai.");
  process.exit(1);
}

// The catalogue, from the migration's own statements.
const sql = readFileSync("db/migrations/009_policy_search.sql", "utf8");
const products = [...sql.matchAll(/update products set description = '((?:[^']|'')*)'\s*\n?\s*where name = '((?:[^']|'')*)';/g)]
  .map((m) => ({ name: m[2].replaceAll("''", "'"), description: m[1].replaceAll("''", "'") }));
if (products.length !== 8) {
  console.error(`expected 8 product descriptions in migration 009, found ${products.length}`);
  process.exit(1);
}

type Q = { question: string; expect: string };
const set = JSON.parse(readFileSync("evals/product-codes.json", "utf8")) as { codeQuestions: Q[]; meaningQuestions: Q[] };
const all = [...set.codeQuestions, ...set.meaningQuestions];
for (const q of all) {
  if (!products.some((p) => p.name === q.expect)) {
    console.error(`"${q.question}": no product named ${q.expect}`);
    process.exit(1);
  }
}

const texts = [...products.map((p) => p.description), ...all.map((q) => q.question)];
const vectors = values.embedder === "test" ? texts.map(testEmbed) : await embedRemote(texts);
const productVectors = vectors.slice(0, products.length);

const words = (t: string) => new Set(t.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 0));

function ranks(q: Q, i: number) {
  const qv = vectors[products.length + i];
  const meaning = products
    .map((p, k) => ({ name: p.name, score: cosineSimilarity(qv, productVectors[k]) }))
    .sort((a, b) => b.score - a.score);
  const qWords = words(q.question);
  const byWords = products
    .map((p) => ({ name: p.name, score: [...words(`${p.name} ${p.description}`)].filter((w) => qWords.has(w)).length }))
    .filter((p) => p.score > 0) // full-text search returns only rows that match
    .sort((a, b) => b.score - a.score);
  const fused = new Map<string, number>();
  for (const list of [meaning, byWords]) list.forEach((p, r) => fused.set(p.name, (fused.get(p.name) ?? 0) + 1 / (60 + r + 1)));
  const hybrid = [...fused.entries()].map(([name, score]) => ({ name, score })).sort((a, b) => b.score - a.score);
  return { meaning: meaning[0]?.name ?? "-", words: byWords[0]?.name ?? "(no match)", hybrid: hybrid[0]?.name ?? "-" };
}

const model = values.embedder === "test" ? TEST_EMBEDDING_MODEL : EMBEDDING_MODEL;
console.log(`Hybrid trial: ${model}, ${products.length} products\n`);
const tally = { code: { meaning: 0, words: 0, hybrid: 0 }, meaning: { meaning: 0, words: 0, hybrid: 0 } };
all.forEach((q, i) => {
  const kind = i < set.codeQuestions.length ? "code" : "meaning";
  const r = ranks(q, i);
  for (const m of ["meaning", "words", "hybrid"] as const) if (r[m] === q.expect) tally[kind][m]++;
  const cell = (m: "meaning" | "words" | "hybrid") => `${r[m] === q.expect ? "+" : "-"} ${r[m]}`.padEnd(20);
  console.log(`  [${kind.padEnd(7)}] ${q.question.slice(0, 34).padEnd(34)} want ${q.expect.padEnd(17)} meaning ${cell("meaning")} words ${cell("words")} hybrid ${cell("hybrid")}`);
});
const n = { code: set.codeQuestions.length, meaning: set.meaningQuestions.length };
console.log("\nFirst result right:   by meaning   by words   hybrid");
for (const kind of ["code", "meaning"] as const) {
  const t = tally[kind];
  console.log(`  ${`${kind} questions`.padEnd(18)}  ${`${t.meaning}/${n[kind]}`.padStart(9)}  ${`${t.words}/${n[kind]}`.padStart(9)}  ${`${t.hybrid}/${n[kind]}`.padStart(7)}`);
}
console.log("\nAdd hybrid search only if it wins the code questions and loses nothing on the meaning questions, with --embedder workers-ai.");
