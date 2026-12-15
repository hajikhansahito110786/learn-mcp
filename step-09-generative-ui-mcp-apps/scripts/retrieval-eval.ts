// The retrieval eval's logic, shared by npm run eval:retrieval (scripts/eval-retrieval.ts, Node)
// and test/retrieval.spec.ts (npm test, in CI). Pure: no files, no network, no database. The
// caller reads the policies and the question set, and embeds the texts with one model.
//
// How it measures (book lesson 19.16):
//   - each question searches ONLY its own company's passages, as the tools do;
//   - passages are ranked by cosine similarity, exactly as pgvector's exact scan ranks them by
//     1 - (a <=> b), and cut to the top three, then the abstain threshold is applied with the same
//     applyThreshold the tools use;
//   - found in the top three: an answerable question whose expected document and line is among
//     the passages the tool would return (so a right passage below the threshold doesn't count);
//   - correct abstention: an off-topic question for which the tool would return nothing.
import { splitRules } from "../src/passages.ts";
import { applyThreshold, byCloseness } from "../src/retrieval.ts";
import { cosineSimilarity } from "../src/vectors.ts";

export const TOP_K = 3;

export type Expect = { document: string; line: number } | "abstain";
export type EvalQuestion = { id: string; company: string; question: string; expect: Expect };
export type CorpusPassage = { company: string; document: string; line: number; content: string };

// Reads and checks evals/retrieval.json's content. A malformed set fails loudly: a question that
// silently didn't count would make the numbers look better than they are.
export function parseQuestionSet(json: unknown): EvalQuestion[] {
  const questions = (json as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(questions) || questions.length === 0) throw new Error("the question set has no questions");
  const ids = new Set<string>();
  return questions.map((raw, i) => {
    const q = raw as Partial<EvalQuestion> | null;
    const where = `question ${i + 1}`;
    if (!q || typeof q.id !== "string" || ids.has(q.id)) throw new Error(`${where}: missing or repeated id`);
    ids.add(q.id);
    if (typeof q.company !== "string" || typeof q.question !== "string" || q.question.trim().length < 3) {
      throw new Error(`${q.id}: company and question are required`);
    }
    const e = q.expect;
    const valid = e === "abstain" ||
      (typeof e === "object" && e !== null && typeof e.document === "string" && Number.isInteger(e.line) && e.line > 0);
    if (!valid) throw new Error(`${q.id}: expect must be "abstain" or { document, line }`);
    return { id: q.id, company: q.company, question: q.question, expect: e as Expect };
  });
}

// Every passage of every company, from files keyed "<company>/<document>.md", split exactly as
// npm run embed splits them before loading them into Neon.
export function corpusFrom(policies: Record<string, string>): CorpusPassage[] {
  const out: CorpusPassage[] = [];
  for (const [key, text] of Object.entries(policies).sort(([a], [b]) => a.localeCompare(b))) {
    const m = /^([^/]+)\/([a-z0-9-]+)\.md$/.exec(key);
    if (!m) throw new Error(`${key}: expected <company>/<document>.md`);
    const split = splitRules(text);
    if (!split.ok) throw new Error(`${key}: ${split.reason}`);
    for (const p of split.passages) out.push({ company: m[1], document: m[2], line: p.line, content: p.content });
  }
  return out;
}

// Every expected answer must be a real passage, and every company must have passages: a typo in
// the set would otherwise count as a retrieval miss and hide a real one.
export function checkQuestionsAgainstCorpus(questions: EvalQuestion[], corpus: CorpusPassage[]): string[] {
  const problems: string[] = [];
  for (const q of questions) {
    if (!corpus.some((p) => p.company === q.company)) problems.push(`${q.id}: no passages for company ${q.company}`);
    if (q.expect !== "abstain") {
      const { document, line } = q.expect;
      if (!corpus.some((p) => p.company === q.company && p.document === document && p.line === line)) {
        problems.push(`${q.id}: ${q.company}/${document} has no rule on line ${line}`);
      }
    }
  }
  return problems;
}

export type QuestionResult = {
  id: string;
  expect: Expect;
  ok: boolean;
  abstained: boolean;
  rank: number | null; // 1-3 if the expected passage is among the returned ones
  top: { document: string; line: number; similarity: number }[]; // the nearest three, before the threshold
};

export type Report = {
  threshold: number;
  answerable: number;
  foundInTop3: number;
  falseAbstentions: number; // answerable questions the tool abstained on
  offTopic: number;
  correctAbstentions: number;
  results: QuestionResult[];
};

// corpusVectors[i] belongs to corpus[i], questionVectors[j] to questions[j]; all from ONE model.
export function evaluate(
  questions: EvalQuestion[], corpus: CorpusPassage[],
  corpusVectors: number[][], questionVectors: number[][], threshold: number,
): Report {
  if (corpusVectors.length !== corpus.length || questionVectors.length !== questions.length) {
    throw new Error("one vector per passage and per question is required");
  }
  const results = questions.map((q, j): QuestionResult => {
    const scored = corpus
      .map((p, i) => ({ ...p, similarity: cosineSimilarity(questionVectors[j], corpusVectors[i]) }))
      .filter((p) => p.company === q.company);
    const nearest = byCloseness(scored, (a, b) => a.document.localeCompare(b.document) || a.line - b.line).slice(0, TOP_K);
    const { abstained, hits } = applyThreshold(nearest, threshold);
    const top = nearest.map((p) => ({ document: p.document, line: p.line, similarity: Math.round(p.similarity * 1000) / 1000 }));
    if (q.expect === "abstain") return { id: q.id, expect: q.expect, ok: abstained, abstained, rank: null, top };
    const { document, line } = q.expect;
    const at = hits.findIndex((h) => h.document === document && h.line === line);
    return { id: q.id, expect: q.expect, ok: at >= 0, abstained, rank: at >= 0 ? at + 1 : null, top };
  });
  const answerable = results.filter((r) => r.expect !== "abstain");
  const offTopic = results.filter((r) => r.expect === "abstain");
  return {
    threshold,
    answerable: answerable.length,
    foundInTop3: answerable.filter((r) => r.ok).length,
    falseAbstentions: answerable.filter((r) => r.abstained).length,
    offTopic: offTopic.length,
    correctAbstentions: offTopic.filter((r) => r.ok).length,
    results,
  };
}

// The same vectors at several thresholds: how found-in-top-3 trades against abstaining.
export function sweep(
  questions: EvalQuestion[], corpus: CorpusPassage[], corpusVectors: number[][], questionVectors: number[][],
  thresholds: number[],
): Pick<Report, "threshold" | "foundInTop3" | "falseAbstentions" | "correctAbstentions">[] {
  return thresholds.map((t) => {
    const r = evaluate(questions, corpus, corpusVectors, questionVectors, t);
    return { threshold: t, foundInTop3: r.foundInTop3, falseAbstentions: r.falseAbstentions, correctAbstentions: r.correctAbstentions };
  });
}

// evals/baseline.json: the last accepted numbers, per model. A run fails if either number drops.
export type Baseline = { threshold: number; foundInTop3: number; correctAbstentions: number; answerable: number; offTopic: number };

export function compareWithBaseline(report: Report, baseline: Baseline | undefined, model: string): string[] {
  if (!baseline) return [`no baseline for ${model} in evals/baseline.json; record one with --write-baseline`];
  const problems: string[] = [];
  if (report.answerable !== baseline.answerable || report.offTopic !== baseline.offTopic) {
    problems.push(`the question set changed (${report.answerable}+${report.offTopic} questions, baseline ${baseline.answerable}+${baseline.offTopic}); review it and record a new baseline on purpose`);
  }
  if (report.foundInTop3 < baseline.foundInTop3) {
    problems.push(`found in the top three dropped: ${report.foundInTop3}/${report.answerable}, baseline ${baseline.foundInTop3}`);
  }
  if (report.correctAbstentions < baseline.correctAbstentions) {
    problems.push(`correct abstentions dropped: ${report.correctAbstentions}/${report.offTopic}, baseline ${baseline.correctAbstentions}`);
  }
  return problems;
}
