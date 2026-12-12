// npm run eval:products: measures find_products on evals/products.json.
//
//   npm run eval:products                                    test embedder: no token, no network
//   npm run eval:products -- --embedder workers-ai           bge-m3 (WORKERS_AI_API_TOKEN, WORKERS_AI_ACCOUNT_ID)
//   ... --threshold 0.55                                     try another threshold for this run
//
// The eight sample products and their descriptions are read from migration 009, the sentences
// npm run embed loads, so the eval can't drift from the catalogue. Each product is one "passage"
// (document = its name as a slug, line 1) in one company, "catalogue", and the same evaluate()
// and sweep() as the policy eval rank them by cosine similarity, cut to the top three and apply
// the threshold rule the tool uses. No database, nothing written, nothing secret printed.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  checkQuestionsAgainstCorpus, evaluate, parseQuestionSet, sweep, type CorpusPassage,
} from "./retrieval-eval.ts";
import { ABSTAIN_THRESHOLDS, EMBEDDING_MODEL, TEST_EMBEDDING_MODEL, testEmbed, type EmbeddingModel } from "../src/vectors.ts";
import { embedRemote } from "./workers-ai.ts";

const MIGRATION = "db/migrations/009_policy_search.sql";

const { values } = parseArgs({
  options: {
    embedder: { type: "string", default: "test" },
    threshold: { type: "string" },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (values.embedder !== "test" && values.embedder !== "workers-ai") fail("--embedder must be test or workers-ai.");
const model: EmbeddingModel = values.embedder === "test" ? TEST_EMBEDDING_MODEL : EMBEDDING_MODEL;
const threshold = values.threshold === undefined ? ABSTAIN_THRESHOLDS[model].product : Number(values.threshold);
if (!Number.isFinite(threshold) || threshold < -1 || threshold > 1) fail("--threshold must be a number from -1 to 1.");

// ---------- Read the catalogue and the questions ----------
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
let sql = "";
try {
  sql = readFileSync(MIGRATION, "utf8");
} catch {
  fail(`Can't read ${MIGRATION}. Run this from the step folder.`);
}
// update products set description = '<text>'\n where name = '<name>';  ('' is an escaped quote)
const corpus: CorpusPassage[] = [...sql.matchAll(/set description = '((?:[^']|'')*)'\s+where name = '((?:[^']|'')*)'/g)]
  .map((m) => ({ company: "catalogue", document: slug(m[2].replaceAll("''", "'")), line: 1, content: m[1].replaceAll("''", "'") }));
if (corpus.length !== 8) fail(`Expected the 8 sample products in ${MIGRATION}, found ${corpus.length}.`);

const questions = parseQuestionSet(JSON.parse(readFileSync("evals/products.json", "utf8")));
const problems = checkQuestionsAgainstCorpus(questions, corpus);
if (problems.length > 0) fail(`The product question set doesn't match the catalogue:\n  ${problems.join("\n  ")}`);

// ---------- Embed everything with one model ----------
const texts = [...corpus.map((p) => p.content), ...questions.map((q) => q.question)];
let vectors: number[][];
try {
  vectors = model === TEST_EMBEDDING_MODEL ? texts.map(testEmbed) : await embedRemote(texts);
} catch (e) {
  fail(`Embedding failed: ${e instanceof Error ? e.message : String(e)}`);
}
const corpusVectors = vectors.slice(0, corpus.length);
const questionVectors = vectors.slice(corpus.length);

// ---------- Measure ----------
const report = evaluate(questions, corpus, corpusVectors, questionVectors, threshold);
console.log(`Product eval: ${model}, threshold ${threshold}, ${corpus.length} products, ${questions.length} questions\n`);
for (const r of report.results) {
  const want = r.expect === "abstain" ? "abstain" : r.expect.document;
  const got = r.abstained ? "abstained" : r.rank ? `found at rank ${r.rank}` : "missed";
  const top = r.top.map((t) => `${t.document} ${t.similarity.toFixed(3)}`).join(", ");
  console.log(`  ${r.ok ? "PASS" : "MISS"} ${r.id.padEnd(14)} want ${want.padEnd(19)} ${got.padEnd(16)} nearest: ${top}`);
}
console.log(`\nFound in the top three: ${report.foundInTop3}/${report.answerable} (abstained wrongly on ${report.falseAbstentions})`);
console.log(`Correct abstentions:    ${report.correctAbstentions}/${report.offTopic}`);

// The two numbers that bound the safe band: the best off-topic score and the worst right answer.
const offTopicBest = Math.max(...report.results.filter((r) => r.expect === "abstain").map((r) => r.top[0]?.similarity ?? -1));
const rightScores = report.results.flatMap((r) => {
  if (r.expect === "abstain") return [];
  const { document } = r.expect;
  return r.top.filter((t) => t.document === document).map((t) => t.similarity);
});
const rightWorst = rightScores.length > 0 ? Math.min(...rightScores) : NaN;
console.log(`Highest off-topic similarity: ${offTopicBest.toFixed(3)}   lowest right-product similarity (in top 3): ${rightWorst.toFixed(3)}`);

console.log("\nThreshold sweep (same vectors):");
console.log("  threshold  found-in-top-3  wrong-abstentions  correct-abstentions");
const steps = Array.from({ length: 15 }, (_, i) => Math.round((0.1 + i * 0.05) * 100) / 100);
for (const row of sweep(questions, corpus, corpusVectors, questionVectors, steps)) {
  const mark = row.threshold === threshold ? " <- this run" : "";
  console.log(`  ${row.threshold.toFixed(2).padStart(9)}  ${`${row.foundInTop3}/${report.answerable}`.padStart(14)}  ${String(row.falseAbstentions).padStart(17)}  ${`${row.correctAbstentions}/${report.offTopic}`.padStart(19)}${mark}`);
}
