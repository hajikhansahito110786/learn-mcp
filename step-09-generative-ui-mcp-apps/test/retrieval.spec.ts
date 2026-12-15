// The retrieval question set in CI (book lesson 19.16), with the deterministic test embedder: no
// network, no token, no database. The same logic as npm run eval:retrieval (scripts/retrieval-eval.ts),
// on the same files, against the same baseline. It fails the build if found-in-the-top-three or
// correct abstentions drop below evals/baseline.json, or if the question set stops matching the
// policies. The test embedder only matches shared words, so this guards the plumbing (splitting,
// ranking, citing, the threshold rule); the real model's numbers come from
// npm run eval:retrieval -- --embedder workers-ai (RETRIEVAL.md).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  checkQuestionsAgainstCorpus, compareWithBaseline, corpusFrom, evaluate, parseQuestionSet, type Baseline,
} from "../scripts/retrieval-eval";
import { ABSTAIN_THRESHOLDS, TEST_EMBEDDING_MODEL, testEmbed } from "../src/vectors";

const policies = (env as unknown as { TEST_POLICIES: Record<string, string> }).TEST_POLICIES;
const evals = (env as unknown as { TEST_EVALS: { questions: unknown; baseline: { models?: Record<string, Baseline> } } }).TEST_EVALS;

const questions = parseQuestionSet(evals.questions);
const corpus = corpusFrom(policies);

describe("the retrieval question set", () => {
  it("has twelve questions, six per company: five answerable and one off-topic", () => {
    expect(questions).toHaveLength(12);
    const companies = [...new Set(questions.map((q) => q.company))].sort();
    expect(companies).toEqual(["indus-wholesale", "ravi-retail"]);
    for (const c of companies) {
      const mine = questions.filter((q) => q.company === c);
      expect(mine.filter((q) => q.expect !== "abstain"), c).toHaveLength(5);
      expect(mine.filter((q) => q.expect === "abstain"), c).toHaveLength(1);
    }
  });

  it("expects only passages that exist in the policies (a typo can't pose as a miss)", () => {
    expect(checkQuestionsAgainstCorpus(questions, corpus)).toEqual([]);
  });

  it("meets the test embedder's baseline: found in the top three and correct abstentions", () => {
    const vectors = corpus.map((p) => testEmbed(p.content));
    const report = evaluate(questions, corpus, vectors, questions.map((q) => testEmbed(q.question)), ABSTAIN_THRESHOLDS[TEST_EMBEDDING_MODEL].policy);
    expect(compareWithBaseline(report, evals.baseline.models?.[TEST_EMBEDDING_MODEL], TEST_EMBEDDING_MODEL)).toEqual([]);
  });

  it("the check bites: a threshold that abstains on everything fails it", () => {
    const vectors = corpus.map((p) => testEmbed(p.content));
    const report = evaluate(questions, corpus, vectors, questions.map((q) => testEmbed(q.question)), 0.99);
    expect(compareWithBaseline(report, evals.baseline.models?.[TEST_EMBEDDING_MODEL], TEST_EMBEDDING_MODEL)).not.toEqual([]);
  });

  it("each question searches only its own company's passages", () => {
    const vectors = corpus.map((p) => testEmbed(p.content));
    // Ask Indus's discount question with Ravi's exact rule text: only Indus passages may come back.
    const ravi = corpus.find((p) => p.company === "ravi-retail" && p.document === "discounts" && p.line === 3);
    if (!ravi) throw new Error("ravi-retail discounts line 3 is missing");
    const q = [{ id: "x", company: "indus-wholesale", question: ravi.content, expect: { document: "discounts", line: 3 } }];
    const report = evaluate(q, corpus, vectors, [testEmbed(ravi.content)], 0);
    expect(report.results[0].top.length).toBe(3);
    expect(report.results[0].ok).toBe(true); // Indus's own rule 1, not Ravi's identical-looking one
  });
});
