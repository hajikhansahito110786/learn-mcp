// One passage per rule (src/passages.ts), on made-up text and on the real sample policies.
// Needs no database.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { POLICY_LIMITS, splitRules } from "../src/passages";

const policies = (env as unknown as { TEST_POLICIES: Record<string, string> }).TEST_POLICIES;

function ok(text: string) {
  const r = splitRules(text);
  if (!r.ok) throw new Error(`expected the text to split, got: ${r.reason}`);
  return r;
}

describe("splitting a document into one passage per rule", () => {
  it("keeps each rule's own line number, and the title", () => {
    const r = ok("# Returns\n\n1. Unopened items: 14 days.\n2. Opened items: 7 days if faulty.\n");
    expect(r.title).toBe("Returns");
    expect(r.passages).toEqual([
      { line: 3, rule: 1, content: "Unopened items: 14 days." },
      { line: 4, rule: 2, content: "Opened items: 7 days if faulty." },
    ]);
  });

  it("joins an indented continuation line to its rule, and keeps the rule's first line", () => {
    const r = ok("1. Opened items can be returned\n   only if faulty.\n2) Food with a broken seal: never.");
    expect(r.passages).toEqual([
      { line: 1, rule: 1, content: "Opened items can be returned only if faulty." },
      { line: 3, rule: 2, content: "Food with a broken seal: never." },
    ]);
  });

  it("doesn't let prose or a heading join a rule", () => {
    const r = ok("1. First rule.\nSome prose that is not a rule.\n## Notes\n2. Second rule.");
    expect(r.passages.map((p) => p.content)).toEqual(["First rule.", "Second rule."]);
  });

  it("handles Windows line endings", () => {
    expect(ok("# T\r\n\r\n1. A rule.\r\n2. Another.").passages.map((p) => p.line)).toEqual([3, 4]);
  });

  it("refuses a document with no numbered rules", () => {
    expect(splitRules("Returns are fine within a fortnight.")).toMatchObject({ ok: false, reason: expect.stringContaining("no numbered rules") });
  });

  it("refuses a rule number used twice", () => {
    expect(splitRules("1. A.\n1. B.")).toMatchObject({ ok: false, reason: expect.stringContaining("rule 1 appears twice") });
  });

  it("refuses a rule longer than the database accepts", () => {
    const long = `1. ${"x".repeat(POLICY_LIMITS.maxRuleChars + 1)}`;
    expect(splitRules(long)).toMatchObject({ ok: false, reason: expect.stringContaining("longer than 1000") });
  });

  it("refuses too many rules and too long a document", () => {
    const many = Array.from({ length: POLICY_LIMITS.maxRules + 1 }, (_, i) => `${i + 1}. Rule.`).join("\n");
    expect(splitRules(many)).toMatchObject({ ok: false, reason: expect.stringContaining("the most is 60") });
    expect(splitRules(`1. ${"y".repeat(POLICY_LIMITS.maxDocumentChars)}`)).toMatchObject({
      ok: false, reason: expect.stringContaining("longer than 20000"),
    });
  });
});

describe("the sample policies in policies/", () => {
  it("has three documents for each of two companies (never passes on an empty folder)", () => {
    expect(Object.keys(policies).sort()).toEqual([
      "indus-wholesale/credit-terms.md", "indus-wholesale/discounts.md", "indus-wholesale/returns.md",
      "ravi-retail/credit-terms.md", "ravi-retail/discounts.md", "ravi-retail/returns.md",
    ]);
  });

  it("every document splits into numbered rules, each starting on the line the file shows", () => {
    for (const [file, text] of Object.entries(policies)) {
      const r = ok(text);
      expect(r.title, file).not.toBeNull();
      expect(r.passages.length, file).toBeGreaterThanOrEqual(3);
      const fileLines = text.split("\n");
      for (const p of r.passages) expect(fileLines[p.line - 1], `${file} line ${p.line}`).toMatch(new RegExp(`^${p.rule}[.)] `));
    }
  });

  it("the two companies' discount limits differ (the same question gets each company's own rule)", () => {
    const first = (file: string) => ok(policies[file]).passages[0].content;
    expect(first("indus-wholesale/discounts.md")).toContain("10%");
    expect(first("ravi-retail/discounts.md")).toContain("15%");
  });
});
