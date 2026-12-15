// Splits a policy document into passages: ONE NUMBERED RULE PER PASSAGE, each with the line it
// starts on, so a search result is one rule a person can check ("returns.md, line 4").
//
// Pure and import-free: the Worker (add_policy_document) and scripts/embed.ts split the same way.
//
// The format is plain text or Markdown:
//
//   # Returns                                   <- optional title (first "# " heading)
//
//   1. Unopened items can be returned ...       <- a rule: a number, "." or ")", then text
//   2. Opened items can only be returned ...
//      if they are faulty.                      <- an indented line continues the rule above
//
// Every other line (headings, blank lines, prose) is not part of any rule.

export const POLICY_LIMITS = {
  maxDocumentChars: 20_000,
  maxRules: 60,
  maxRuleChars: 1_000, // the database's own check on policy_passages.content (migration 009)
  maxTitleChars: 120,
} as const;

export type Passage = { line: number; rule: number; content: string };

export type SplitResult =
  | { ok: true; title: string | null; passages: Passage[] }
  | { ok: false; reason: string };

const RULE = /^\s{0,3}(\d{1,3})[.)]\s+(\S.*)$/;
const CONTINUATION = /^\s+\S/;
const TITLE = /^#\s+(\S.*)$/;

export function splitRules(text: string): SplitResult {
  if (text.length > POLICY_LIMITS.maxDocumentChars) {
    return { ok: false, reason: `the document is longer than ${POLICY_LIMITS.maxDocumentChars} characters` };
  }
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let title: string | null = null;
  const passages: Passage[] = [];
  let current: Passage | null = null;

  for (const [i, raw] of lines.entries()) {
    const rule = RULE.exec(raw);
    if (rule) {
      current = { line: i + 1, rule: Number(rule[1]), content: rule[2].trim() };
      passages.push(current);
      continue;
    }
    if (current && CONTINUATION.test(raw)) {
      current.content = `${current.content} ${raw.trim()}`;
      continue;
    }
    current = null;
    const heading = TITLE.exec(raw.trim());
    if (heading && title === null) title = heading[1].trim();
  }

  if (passages.length === 0) {
    return { ok: false, reason: 'the document has no numbered rules; write one rule per line, like "1. ..."' };
  }
  if (passages.length > POLICY_LIMITS.maxRules) {
    return { ok: false, reason: `the document has ${passages.length} rules; the most is ${POLICY_LIMITS.maxRules}, so split it into documents` };
  }
  const seen = new Set<number>();
  for (const p of passages) {
    if (seen.has(p.rule)) return { ok: false, reason: `rule ${p.rule} appears twice; number every rule once` };
    seen.add(p.rule);
    if (p.content.length > POLICY_LIMITS.maxRuleChars) {
      return { ok: false, reason: `rule ${p.rule} (line ${p.line}) is longer than ${POLICY_LIMITS.maxRuleChars} characters; split it into rules` };
    }
  }
  if (title !== null && title.length > POLICY_LIMITS.maxTitleChars) title = title.slice(0, POLICY_LIMITS.maxTitleChars);
  return { ok: true, title, passages };
}
