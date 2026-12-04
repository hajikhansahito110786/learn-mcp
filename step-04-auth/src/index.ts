import { createAuth } from "./auth";
import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { loginHtml, consentHtml } from "./pages";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

type Note = { id: string; title: string; body: string; createdAt: string };
type Who = { userId: string; orgId: string; role: string };

const noteId = z
  .string()
  .min(1)
  .max(64)
  .describe("The note id, as returned by list_notes or create_note");

function notFound(id: string) {
  return {
    isError: true,
    content: [
      { type: "text" as const, text: `No note with id "${id}". Call list_notes to see valid ids.` },
    ],
  };
}

// Who is calling? The user comes from the verified token; the company and role
// are looked up in D1 on every request, so removal or demotion takes effect at once.
async function identify(env: Env, claims: { sub?: string }): Promise<Who | null> {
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

function createServer(env: Env, who: Who) {
  const server = new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });
  const prefix = `org:${who.orgId}:user:${who.userId}:note:`;

  server.registerTool(
    "list_notes",
    {
      description:
        "List all your saved account notes (id and title only). Use this first when the user asks what notes exist or wants to find a note. Use get_note to read one in full.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        notes: z.array(z.object({ id: z.string(), title: z.string() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const result = await env.NOTES.list<{ title: string }>({ prefix });
      const notes = result.keys.map((k) => ({
        id: k.name.slice(prefix.length),
        title: k.metadata?.title ?? "(untitled)",
      }));
      const text =
        notes.length === 0
          ? "There are no notes yet."
          : notes.map((n) => `${n.id}: ${n.title}`).join("\n");
      return { content: [{ type: "text", text }], structuredContent: { notes } };
    },
  );

  server.registerTool(
    "get_note",
    {
      description:
        "Read one of your notes in full (title, body, creation time) by its id. Use list_notes first if you do not know the id.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({
        id: z.string(),
        title: z.string(),
        body: z.string(),
        createdAt: z.string(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const note = await env.NOTES.get<Note>(`${prefix}${id}`, "json");
      if (!note) return notFound(id);
      return {
        content: [
          { type: "text", text: `${note.title}\n(${note.createdAt})\n\n${note.body}` },
        ],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      description:
        "Save a new account note, for example a call summary or a follow-up for a customer. Returns the new note id.",
      inputSchema: z.object({
        title: z.string().min(1, "Title cannot be empty. Give a short title such as 'Karachi Foods call'.").max(100, "Title is too long. Use at most 100 characters.").describe("Short title, for example 'Karachi Foods call'"),
        body: z.string().min(1, "Note text cannot be empty. Write the note content.").max(2000, "Note text is too long. Use at most 2000 characters.").describe("The note text"),
      }),
      outputSchema: z.object({ id: z.string(), title: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ title, body }) => {
      const id = crypto.randomUUID().slice(0, 8);
      const note: Note = { id, title, body, createdAt: new Date().toISOString() };
      await env.NOTES.put(`${prefix}${id}`, JSON.stringify(note), { metadata: { title } });
      return {
        content: [{ type: "text", text: `Saved note ${id}: ${title}` }],
        structuredContent: { id, title },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      description:
        "Permanently delete one of your notes by its id. This cannot be undone. Only use it when the user clearly asks to delete that note.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ id }) => {
      const existing = await env.NOTES.get(`${prefix}${id}`);
      if (existing === null) return notFound(id);
      await env.NOTES.delete(`${prefix}${id}`);
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      description:
        "Admin only. List the people in your company with their roles. Members get a 403 error.",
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

  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const result = await env.NOTES.list<{ title: string }>({ prefix });
        return {
          resources: result.keys.map((k) => ({
            uri: `note://${k.name.slice(prefix.length)}`,
            name: k.metadata?.title ?? "(untitled)",
            mimeType: "text/plain",
          })),
        };
      },
    }),
    { title: "Account note", description: "One of your saved account notes, read by its id.", mimeType: "text/plain" },
    async (uri, { id }) => {
      const noteKey = Array.isArray(id) ? id[0] : id;
      const note = await env.NOTES.get<Note>(`${prefix}${noteKey}`, "json");
      if (!note) throw new Error(`No note with id "${noteKey}".`);
      return {
        contents: [
          { uri: uri.href, text: `${note.title}\n(${note.createdAt})\n\n${note.body}` },
        ],
      };
    },
  );

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description: "Ask for a short summary of the saved account notes, optionally for one tag.",
      argsSchema: z.object({
        tag: z.string().optional().describe("Optional tag to focus on, for example 'karachi'"),
      }),
    },
    ({ tag }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Use list_notes and get_note to read my saved account notes${tag ? ` about "${tag}"` : ""}. Then write a short summary: one line per note, then a list of follow-up actions.`,
          },
        },
      ],
    }),
  );

  return server;
}

function html(body: string) {
  return new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

function protectedResource(env: Env) {
  return Response.json({
    resource: `${env.BETTER_AUTH_URL}/mcp`,
    authorization_servers: [env.BETTER_AUTH_URL],
    bearer_methods_supported: ["header"],
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const auth = createAuth(env);
    if (url.pathname.startsWith("/api/auth")) return auth.handler(request);
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return oauthProviderAuthServerMetadata(auth)(request);
    if (url.pathname === "/.well-known/openid-configuration")
      return oauthProviderOpenIdConfigMetadata(auth)(request);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return protectedResource(env);
    if (url.pathname === "/login") return html(loginHtml);
    if (url.pathname === "/consent") return html(consentHtml);
    if (url.pathname === "/mcp") {
      const guarded = requireMcpAuth(
        auth,
        async (req, claims) => {
          const who = await identify(env, claims);
          if (!who) return new Response("No company membership for this user.", { status: 403 });
          return createMcpHandler(() => createServer(env, who))(req, env, ctx);
        },
        { resource: `${env.BETTER_AUTH_URL}/mcp` },
      );
      return guarded(request);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
