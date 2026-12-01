import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

type Note = { id: string; title: string; body: string; createdAt: string };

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

function createServer(env: Env) {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "1.0.0" });

  server.registerTool(
    "list_notes",
    {
      description:
        "List all saved account notes (id and title only). Use this first when the user asks what notes exist or wants to find a note. Use get_note to read one in full.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        notes: z.array(z.object({ id: z.string(), title: z.string() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const result = await env.NOTES.list<{ title: string }>({ prefix: "note:" });
      const notes = result.keys.map((k) => ({
        id: k.name.slice(5),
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
        "Read one note in full (title, body, creation time) by its id. Use list_notes first if you do not know the id.",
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
      const note = await env.NOTES.get<Note>(`note:${id}`, "json");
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
      await env.NOTES.put(`note:${id}`, JSON.stringify(note), { metadata: { title } });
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
        "Permanently delete one note by its id. This cannot be undone. Only use it when the user clearly asks to delete that note.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ id }) => {
      const existing = await env.NOTES.get(`note:${id}`);
      if (existing === null) return notFound(id);
      await env.NOTES.delete(`note:${id}`);
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  return server;
}

export default {
  fetch(request, env, ctx) {
    const handler = createMcpHandler(() => createServer(env));
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
