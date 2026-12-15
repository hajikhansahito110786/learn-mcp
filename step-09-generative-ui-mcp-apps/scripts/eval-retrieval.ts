// npm run eval:retrieval: measures retrieval on evals/retrieval.json.
//
//   npm run eval:retrieval                                   test embedder: no token, no network
//   npm run eval:retrieval -- --check                        ... and exit 1 if a number dropped (CI)
//   npm run eval:retrieval -- --embedder workers-ai          bge-m3 (WORKERS_AI_API_TOKEN, WORKERS_AI_ACCOUNT_ID)
//   npm run eval:retrieval -- --embedder workers-ai --check
//   ... --threshold 0.55                                     try another threshold for this run
//   ... --write-baseline                                     accept this run's numbers (on purpose!)
//
// It reads policies/<company>/*.md (the files npm run embed loads) and embeds them, and the
// questions, with ONE model. No database: each company's passages are ranked in memory by cosine
// similarity, which is exactly what pgvector's exact scan computes (see RETRIEVAL.md). It prints
// one line per question, the two numbers, and a threshold sweep for tuning. Nothing secret is
// printed. --write-baseline is the only thing that writes, and only evals/baseline.json.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  checkQuestionsAgainstCorpus, compareWithBaseline, corpusFrom, evaluate, parseQuestionSet, sweep,
  type Baseline,
} from "./retrieval-eval.ts";
import { ABSTAIN_THRESHOLDS, EMBEDDING_MODEL, TEST_EMBEDDING_MODEL, testEmbed, type EmbeddingModel } from "../src/vectors.ts";
import { embedRemote } from "./workers-ai.ts";

const BASELINE_FILE = "evals/baseline.json";

const { values } = parseArgs({
  options: {
    embedder: { type: "string", default: "test" },
    check: { type: "boolean", default: false },
    threshold: { type: "string" },
    "write-baseline": { type: "boolean", default: false },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (values.embedder !== "test" && values.embedder !== "workers-ai") fail("--embedder must be test or workers-ai.");
const model: EmbeddingModel = values.embedder === "test" ? TEST_EMBEDDING_MODEL : EMBEDDING_MODEL;
const threshold = values.threshold === undefined ? ABSTAIN_THRESHOLDS[model].policy : Number(values.threshold);
if (!Number.isFinite(threshold) || threshold < -1 || threshold > 1) fail("--threshold must be a number from -1 to 1.");

// ---------- Read the policies and the questions ----------
let policies: Record<string, string> = {};
try {
  for (const company of readdirSync("policies").sort()) {
    for (const f of readdirSync(`policies/${company}`).filter((n) => n.endsWith(".md")).sort()) {
      policies[`${company}/${f}`] = readFileSync(`policies/${company}/${f}`, "utf8");
    }
  }
} catch {
  fail("Can't read policies/. Run this from the step folder.");
}
const questions = parseQuestionSet(JSON.parse(readFileSync("evals/retrieval.json", "utf8")));
const corpus = corpusFrom(policies);
const problems = checkQuestionsAgainstCorpus(questions, corpus);
if (problems.length > 0) fail(`The question set doesn't match the policies:\n  ${problems.join("\n  ")}`);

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
console.log(`Retrieval eval: ${model}, threshold ${threshold}, ${corpus.length} passages, ${questions.length} questions\n`);
for (const r of report.results) {
  const want = r.expect === "abstain" ? "abstain" : `${r.expect.document}:${r.expect.line}`;
  const got = r.abstained ? "abstained" : r.rank ? `found at rank ${r.rank}` : "missed";
  const top = r.top.map((t) => `${t.document}:${t.line} ${t.similarity.toFixed(3)}`).join(", ");
  console.log(`  ${r.ok ? "PASS" : "MISS"} ${r.id.padEnd(8)} want ${want.padEnd(16)} ${got.padEnd(16)} nearest: ${top}`);
}
console.log(`\nFound in the top three: ${report.foundInTop3}/${report.answerable} (abstained wrongly on ${report.falseAbstentions})`);
console.log(`Correct abstentions:    ${report.correctAbstentions}/${report.offTopic}`);

console.log("\nThreshold sweep (same vectors):");
console.log("  threshold  found-in-top-3  wrong-abstentions  correct-abstentions");
const steps = Array.from({ length: 15 }, (_, i) => Math.round((0.1 + i * 0.05) * 100) / 100);
for (const row of sweep(questions, corpus, corpusVectors, questionVectors, steps)) {
  const mark = row.threshold === threshold ? " <- this run" : "";
  console.log(`  ${row.threshold.toFixed(2).padStart(9)}  ${`${row.foundInTop3}/${report.answerable}`.padStart(14)}  ${String(row.falseAbstentions).padStart(17)}  ${`${row.correctAbstentions}/${report.offTopic}`.padStart(19)}${mark}`);
}

// ---------- Baseline ----------
let baselines: Record<string, Baseline> = {};
try {
  baselines = JSON.parse(readFileSync(BASELINE_FILE, "utf8")).models ?? {};
} catch {
  baselines = {};
}

if (values["write-baseline"]) {
  baselines[model] = {
    threshold, foundInTop3: report.foundInTop3, correctAbstentions: report.correctAbstentions,
    answerable: report.answerable, offTopic: report.offTopic,
  };
  const about = "The accepted retrieval numbers per embeddings model (npm run eval:retrieval -- --check fails if a run is lower). Written only by --write-baseline; review the change in your diff before committing it.";
  writeFileSync(BASELINE_FILE, `${JSON.stringify({ about, models: baselines }, null, 2)}\n`);
  console.log(`\nBaseline for ${model} written to ${BASELINE_FILE}.`);
}

if (values.check) {
  const drops = compareWithBaseline(report, baselines[model], model);
  if (drops.length > 0) {
    console.error(`\nFAILED against ${BASELINE_FILE}:\n  ${drops.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`\nOK: no drop against the ${model} baseline.`);
}
