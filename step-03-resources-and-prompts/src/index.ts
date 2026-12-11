import { createMcpHandler } from "agents/mcp/server";
import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

const NOTE_KEY_PREFIX = "note:";
const NOTE_URI_PREFIX = "note://";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function noteKey(id: string) {
  return `${NOTE_KEY_PREFIX}${id}`;
}

function noteUri(id: string) {
  return `${NOTE_URI_PREFIX}${id}`;
}

const noteIdSchema = z
  .string()
  .regex(UUID_RE, 'Must be a note ID such as "a1b2c3d4-...", returned by create_note or list_notes.')
  .describe('The note\'s ID. Get one from create_note\'s result or from list_notes.');

const noteSchema = z.object({
  id: z.string().describe("The note's unique ID."),
  title: z.string().describe("The note's title."),
  body: z.string().describe("The note's full text."),
  createdAt: z.string().describe("When the note was created, as an ISO 8601 timestamp."),
  updatedAt: z.string().describe("When the note was last changed, as an ISO 8601 timestamp."),
});
type Note = z.infer<typeof noteSchema>;

// Stored as KV metadata alongside each note, so list_notes can build its
// summaries from metadata alone and never has to read every note's body.
interface NoteMetadata {
  title: string;
  createdAt: string;
  updatedAt: string;
}

const noteSummarySchema = noteSchema.omit({ body: true });

// Workers KV's list() returns at most 1,000 keys per call, so this loops
// until list_complete to read every note's summary.
const MAX_KV_LIST_PAGES = 20;

async function readAllNoteSummaries(): Promise<Array<{ id: string } & NoteMetadata>> {
  const summaries: Array<{ id: string } & NoteMetadata> = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_KV_LIST_PAGES; page++) {
    const result = await env.NOTES.list<NoteMetadata>({
      prefix: NOTE_KEY_PREFIX,
      cursor,
    });
    for (const key of result.keys) {
      summaries.push({
        id: key.name.slice(NOTE_KEY_PREFIX.length),
        title: key.metadata?.title ?? "(untitled)",
        createdAt: key.metadata?.createdAt ?? "",
        updatedAt: key.metadata?.updatedAt ?? "",
      });
    }
    if (result.list_complete) break;
    cursor = result.cursor;
  }
  return summaries;
}

/**
 * Builds a fresh MCP server for one request. createMcpHandler calls this
 * again for every call, so nothing registered here is shared between
 * requests — each gets its own McpServer instance. The notes themselves
 * live in the NOTES KV binding (read via the module-level `env` import),
 * not in any variable here, because Cloudflare can run many copies of this
 * Worker at once: a note created on one copy would be invisible to a
 * list_notes or get_note call answered by another copy, or lost the moment
 * that copy's isolate is recycled. KV is one store every copy reads from.
 */
function createServer() {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.1.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List all saved notes as short summaries (title and dates only, no " +
        "body text). Use this to find a note's ID before reading its full " +
        "text with get_note or removing it with delete_note.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema).describe("All notes, as summaries without body text."),
      }),
      annotations: {
        title: "List notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const notes = await readAllNoteSummaries();
      // Include each title and ID in the text, not just the count: a host
      // that doesn't read structuredContent must still be able to answer
      // "what notes do I have" from this text alone, without another call.
      const summaryText =
        notes.length === 0
          ? "No notes yet. Use create_note to add one."
          : `${notes.length} note(s):\n` +
            notes.map((note) => `- ${note.title} (${note.id})`).join("\n");

      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: { notes },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Fetch one note's full title and body text by its ID. Use list_notes " +
        "first if you only know the title and need to find the ID.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: noteSchema,
      annotations: {
        title: "Get a note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const raw = await env.NOTES.get(noteKey(id));
      if (!raw) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No note has ID "${id}". Use list_notes to find a valid ID.`,
            },
          ],
        };
      }
      const note = JSON.parse(raw) as Note;
      return {
        content: [{ type: "text", text: `"${note.title}": ${note.body}` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Create a new note with a title and body text, and return it with " +
        "the ID the server assigned. Use that ID with get_note or " +
        "delete_note afterwards. Does not check for an existing note with " +
        "the same title — call list_notes first if you want to avoid making " +
        "a duplicate.",
      inputSchema: z.object({
        title: z.string().min(1).max(200).describe("A short title for the note, up to 200 characters."),
        body: z.string().min(1).max(10_000).describe("The note's text, up to 10,000 characters."),
      }),
      outputSchema: noteSchema,
      annotations: {
        title: "Create a note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body }) => {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const note: Note = { id, title, body, createdAt: now, updatedAt: now };
      const metadata: NoteMetadata = { title, createdAt: now, updatedAt: now };
      await env.NOTES.put(noteKey(id), JSON.stringify(note), { metadata });
      // Told through the module-level handler, not this per-request server,
      // because only the handler's listener set outlives this one request
      // (see the note:// resource registration below for why).
      handler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Created note ${id}: "${title}".` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one note by its ID. This cannot be undone. Use " +
        "get_note or list_notes first to make sure it is the right note.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({
        id: z.string().describe("The ID of the note that was deleted."),
        title: z.string().describe("The title of the note that was deleted."),
      }),
      annotations: {
        title: "Delete a note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const raw = await env.NOTES.get(noteKey(id));
      if (!raw) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No note has ID "${id}". Use list_notes to find a valid ID.`,
            },
          ],
        };
      }
      const note = JSON.parse(raw) as Note;
      await env.NOTES.delete(noteKey(id));
      handler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}: "${note.title}".` }],
        structuredContent: { id, title: note.title },
      };
    },
  );

  // A resource template, not a tool: the host (not the model) decides
  // whether to attach a note to the conversation. The `list` callback
  // answers resources/list — one entry per existing note; the template
  // pattern itself ("note://{id}") is what resources/templates/list
  // returns, so a host can still construct a note:// URI for an ID it
  // already has (from create_note or list_notes) without calling list().
  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const notes = await readAllNoteSummaries();
      return {
        resources: notes.map((note) => ({
          uri: noteUri(note.id),
          name: note.title,
          title: note.title,
          mimeType: "text/plain",
        })),
      };
    },
  });

  server.registerResource(
    "note",
    noteTemplate,
    {
      title: "Note",
      description:
        "A note's full body text, addressable by ID. Attach one to bring a " +
        "note into context without calling get_note.",
      mimeType: "text/plain",
    },
    async (uri, { id }) => {
      const idStr = Array.isArray(id) ? id[0] : id;
      // Same UUID check create_note/get_note/delete_note use on their `id`
      // input, reused here so a malformed or unknown ID fails the same way
      // on every path into a note, not just the tool ones.
      if (!idStr || !noteIdSchema.safeParse(idStr).success) {
        throw new ResourceNotFoundError(uri.href);
      }
      const raw = await env.NOTES.get(noteKey(idStr));
      if (!raw) {
        throw new ResourceNotFoundError(uri.href);
      }
      const note = JSON.parse(raw) as Note;
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: note.body }],
      };
    },
  );

  // A prompt, not a tool: the user picks "summarize my notes" from a
  // menu, rather than the model deciding on its own to summarize. There is
  // no `tag` field on a note — `tag` is just a hint folded into the
  // message text below, left for the model to match against titles and
  // bodies using the tools and resources already registered above.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "Summarize all saved notes, or only the ones related to a tag you " +
        "give. Lists what the notes cover and anything that needs follow-up.",
      argsSchema: z.object({
        tag: z
          .string()
          .optional()
          .describe('A word or phrase to filter notes by, e.g. "Karachi Foods". Omit to summarize every note.'),
      }),
    },
    ({ tag }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              (tag
                ? `Summarize the notes related to "${tag}".`
                : "Summarize all my notes.") +
              " Call list_notes to see what exists, then get_note or the " +
              "matching note://{id} resource for any note whose title " +
              "suggests it's relevant" +
              (tag ? ` to "${tag}"` : "") +
              ". Group the summary by topic, and call out anything that " +
              "sounds like it needs a follow-up action.",
          },
        },
      ],
    }),
  );

  return server;
}

// Created once, when the Worker's isolate starts. Streamable HTTP is
// stateless (2026-07-28 spec), so this one handler instance safely answers
// every request at /mcp — it holds no per-request data itself.
const handler = createMcpHandler(createServer);

export default {
  fetch: handler,
} satisfies ExportedHandler<Env>;
