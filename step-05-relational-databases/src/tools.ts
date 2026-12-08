import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  QUESTIONS, QUESTION_NAMES, COMPARISONS, COMPARISON_NAMES,
  runQuestion, describeSchema, compareDesigns,
} from "./sales";

export type Who = { userId: string; orgId: string; role: string };

// Who is calling? The user comes from the verified token; the company and role
// are looked up in D1 on every request, so removal or demotion takes effect at once.
export async function identify(env: Env, claims: { sub?: string }): Promise<Who | null> {
  const userId = claims.sub;
  if (!userId) return null;
  const m = await env.AUTH_DB.prepare(
    'SELECT "organizationId" AS orgId, "role" AS role FROM "member" WHERE "userId" = ? ORDER BY "createdAt" LIMIT 1',
  )
    .bind(userId)
    .first<{ orgId: string; role: string }>();
  if (!m) return null;
  return { userId, orgId: m.orgId, role: m.role };
}

const rowsSchema = z.array(z.record(z.string(), z.unknown()));

function failed(e: unknown) {
  console.error("tool error:", e instanceof Error ? e.message : e);
  return {
    isError: true,
    content: [{ type: "text" as const, text: "The sales database could not answer right now. Try again in a moment." }],
  };
}

export function createServer(env: Env, who: Who) {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });

  server.registerTool(
    "describe_schema",
    {
      description:
        "Show the sales database design: its tables, columns and keys. Use this when the user asks how the data is organized, what tables exist, or how they relate.",
      inputSchema: z.object({}),
      outputSchema: z.object({ columns: rowsSchema, keys: rowsSchema }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const schema = await describeSchema(env);
        return { content: [{ type: "text", text: JSON.stringify(schema, null, 2) }], structuredContent: schema };
      } catch (e) {
        return failed(e);
      }
    },
  );

  const questionList = Object.entries(QUESTIONS)
    .map(([name, q]) => `${name} (${q.about})`)
    .join("; ");

  server.registerTool(
    "answer_business_question",
    {
      description: `Answer one business question about the signed-in company's sales. Pick the best match from these named questions: ${questionList}. Use this for questions about revenue, products, customers or orders.`,
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("The named question to answer"),
      }),
      outputSchema: z.object({ question: z.string(), rows: rowsSchema }),
      annotations: { readOnlyHint: true },
    },
    async ({ question }) => {
      try {
        const rows = await runQuestion(env, who.orgId, question);
        const text = rows.length === 0
          ? "No rows. This company may not have any sales data loaded yet."
          : JSON.stringify(rows, null, 2);
        return { content: [{ type: "text", text }], structuredContent: { question, rows } };
      } catch (e) {
        return failed(e);
      }
    },
  );

  const comparisonList = Object.entries(COMPARISONS)
    .map(([name, c]) => `${name} (${c.about})`)
    .join("; ");

  server.registerTool(
    "compare_designs",
    {
      description: `Ask the same question of the old flat spreadsheet and of the normalized tables, to show why normalization matters. Choose from: ${comparisonList}. Use this when the user asks why the old spreadsheet gave wrong or conflicting answers.`,
      inputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES).describe("The comparison to run"),
      }),
      outputSchema: z.object({ comparison: z.string(), flat: rowsSchema, normalized: rowsSchema }),
      annotations: { readOnlyHint: true },
    },
    async ({ comparison }) => {
      try {
        const result = await compareDesigns(env, who.orgId, comparison);
        const text = `Flat spreadsheet:\n${JSON.stringify(result.flat, null, 2)}\n\nNormalized tables:\n${JSON.stringify(result.normalized, null, 2)}`;
        return { content: [{ type: "text", text }], structuredContent: { comparison, ...result } };
      } catch (e) {
        return failed(e);
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      description: "Admin only. List the people in your company with their roles. Members get a 403 error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      // Re-check the role in the database on every call.
      const current = await env.AUTH_DB.prepare(
        'SELECT "role" AS role FROM "member" WHERE "userId" = ? AND "organizationId" = ?',
      )
        .bind(who.userId, who.orgId)
        .first<{ role: string }>();
      if (current?.role !== "admin") {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "403: only company admins can list members." }],
        };
      }
      const rows = await env.AUTH_DB.prepare(
        'SELECT u."name" AS name, u."email" AS email, m."role" AS role FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ?',
      )
        .bind(who.orgId)
        .all<{ name: string; email: string; role: string }>();
      const members = rows.results;
      const text = members.map((m) => `${m.name} (${m.email}): ${m.role}`).join("\n");
      return { content: [{ type: "text", text }], structuredContent: { members } };
    },
  );

  return server;
}
