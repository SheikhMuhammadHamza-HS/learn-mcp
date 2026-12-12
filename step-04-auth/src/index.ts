import { createMcpHandler } from "agents/mcp/server";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type AuthInfo,
  type CallToolResult,
  type McpRequestContext,
} from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { auth } from "./auth";
import { signInPage } from "./pages/sign-in";
import { consentPage } from "./pages/consent";

// Everything a tool handler needs to know about who is calling, resolved
// once per request before any tool runs. orgId comes from the verified
// token (stamped in at authorization time — see auth.ts's
// customAccessTokenClaims) and is never trusted from a tool argument; role
// is looked up fresh here on every request, never cached in the token,
// because a membership change must take effect on the very next call.
interface CallerContext {
  userId: string;
  orgId: string;
  role: string;
}

const NOTE_URI_PREFIX = "note://";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Every note's KV key starts with the caller's company and user ID, never
// just a bare note ID, so one user's list/get/delete can never reach
// another user's — or another company's — notes, even inside the same KV
// namespace. orgId and userId here always come from the verified caller,
// never from a tool argument.
function noteKeyPrefix(caller: CallerContext): string {
  return `org:${caller.orgId}:user:${caller.userId}:note:`;
}

function noteKey(caller: CallerContext, id: string): string {
  return `${noteKeyPrefix(caller)}${id}`;
}

function noteUri(id: string) {
  return `${NOTE_URI_PREFIX}${id}`;
}

// Every tool handler below runs behind requireMcpAuth, which always
// supplies a caller for a real request (see createServer's own doc
// comment) — this only fires for the discovery/legacy probe instances that
// never actually call a tool. Kept as a defensive check, not a bypass.
function noCallerError(): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: "This request has no verified signed-in caller attached. Reconnect and sign in again.",
      },
    ],
  };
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

async function readAllNoteSummaries(caller: CallerContext): Promise<Array<{ id: string } & NoteMetadata>> {
  const prefix = noteKeyPrefix(caller);
  const summaries: Array<{ id: string } & NoteMetadata> = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_KV_LIST_PAGES; page++) {
    const result = await env.NOTES.list<NoteMetadata>({
      prefix,
      cursor,
    });
    for (const key of result.keys) {
      summaries.push({
        id: key.name.slice(prefix.length),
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
 *
 * `caller` is undefined only for the discovery/legacy probe instances
 * createMcpHandler may build before a real authenticated request exists
 * (see McpRequestContext's own doc comment); every real call to /mcp goes
 * through the authenticated wrapper below, which always supplies one. Every
 * tool closes over it directly — never a module-level variable — so one
 * request's notes can never leak into another's.
 */
function createServer(caller: CallerContext | undefined) {
  const server = new McpServer({
    name: "learn-mcp-step-04",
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
      if (!caller) return noCallerError();
      const notes = await readAllNoteSummaries(caller);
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
      if (!caller) return noCallerError();
      const raw = await env.NOTES.get(noteKey(caller, id));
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
      if (!caller) return noCallerError();
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const note: Note = { id, title, body, createdAt: now, updatedAt: now };
      const metadata: NoteMetadata = { title, createdAt: now, updatedAt: now };
      await env.NOTES.put(noteKey(caller, id), JSON.stringify(note), { metadata });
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
      if (!caller) return noCallerError();
      const raw = await env.NOTES.get(noteKey(caller, id));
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
      await env.NOTES.delete(noteKey(caller, id));
      handler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}: "${note.title}".` }],
        structuredContent: { id, title: note.title },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List everyone in your company with their role (admin or member). " +
        "Admin-only: a member who calls this gets a clear error, not a " +
        "partial or filtered list.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z
          .array(
            z.object({
              userId: z.string().describe("The member's user ID."),
              email: z.string().describe("The member's email address."),
              name: z.string().describe("The member's display name."),
              role: z.string().describe('The member\'s role: "admin" or "member".'),
            }),
          )
          .describe("Every member of the caller's company."),
      }),
      annotations: {
        title: "List company members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!caller) return noCallerError();
      if (caller.role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: list_company_members is admin-only. Your role is "${caller.role}".`,
            },
          ],
        };
      }
      // caller.orgId, never a tool argument, scopes this to the caller's
      // own company — the same rule every notes tool above follows.
      const result = await env.AUTH_DB.prepare(
        `select u.id as userId, u.email as email, u.name as name, m.role as role
         from member m join user u on u.id = m.userId
         where m.organizationId = ?
         order by m.createdAt asc`,
      )
        .bind(caller.orgId)
        .all<{ userId: string; email: string; name: string; role: string }>();
      const members = result.results;
      const summaryText =
        members.length === 0
          ? "No members found."
          : `${members.length} member(s):\n` +
            members.map((member) => `- ${member.name} <${member.email}> (${member.role})`).join("\n");
      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: { members },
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
      if (!caller) return { resources: [] };
      const notes = await readAllNoteSummaries(caller);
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
      if (!caller) throw new ResourceNotFoundError(uri.href);
      const idStr = Array.isArray(id) ? id[0] : id;
      // Same UUID check create_note/get_note/delete_note use on their `id`
      // input, reused here so a malformed or unknown ID fails the same way
      // on every path into a note, not just the tool ones.
      if (!idStr || !noteIdSchema.safeParse(idStr).success) {
        throw new ResourceNotFoundError(uri.href);
      }
      const raw = await env.NOTES.get(noteKey(caller, idStr));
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

function extractCaller(ctx: McpRequestContext): CallerContext | undefined {
  const extra = ctx.authInfo?.extra;
  if (!extra || typeof extra.userId !== "string" || typeof extra.orgId !== "string" || typeof extra.role !== "string") {
    return undefined;
  }
  return { userId: extra.userId, orgId: extra.orgId, role: extra.role };
}

// Created once, when the Worker's isolate starts. Streamable HTTP is
// stateless (2026-07-28 spec), so this one handler instance safely answers
// every request at /mcp — it holds no per-request data itself. The factory
// reads the caller straight from the McpRequestContext createMcpHandler
// passes it, rather than from a closure variable, so each request's
// McpServer instance only ever sees its own caller.
const handler = createMcpHandler((ctx) => createServer(extractCaller(ctx)));

// Better Auth's own resource identifier: must match what mcp({ resource })
// in auth.ts bound issued tokens to, and what the issuer's basePath
// (Better Auth's default /api/auth, unchanged here) actually signs tokens
// as — confirmed by curling /api/auth/.well-known/openid-configuration
// against wrangler dev, which reports exactly this issuer.
const MCP_ISSUER = new URL("/api/auth", env.BETTER_AUTH_URL).toString();

// requireMcpAuth verifies the bearer token's signature, issuer, audience
// and expiry against Better Auth's own JWKS, and already returns the
// correct 401 + RFC 9728 WWW-Authenticate challenge (pointing at the
// protected-resource metadata) when the token is missing or invalid — no
// extra code needed for that part of the step's prompt.
const protectedMcpHandler = requireMcpAuth(
  auth,
  async (request, accessTokenClaims) => {
    const userId = typeof accessTokenClaims.sub === "string" ? accessTokenClaims.sub : undefined;
    const orgId = typeof accessTokenClaims.orgId === "string" ? accessTokenClaims.orgId : undefined;
    if (!userId || !orgId) {
      // A token without our custom orgId claim can't have come from this
      // server's own consent flow (see auth.ts's customAccessTokenClaims).
      return Response.json(
        { error: "invalid_token", error_description: "Token is missing the company it was issued for." },
        { status: 401 },
      );
    }
    // Role is never read from the token: looked up fresh on every request,
    // so a demotion or removal takes effect on the very next call, per
    // AGENTS.md's multi-tenancy rule.
    const membership = await env.AUTH_DB.prepare("select role from member where userId = ? and organizationId = ?")
      .bind(userId, orgId)
      .first<{ role: string }>();
    if (!membership) {
      return Response.json(
        { error: "invalid_token", error_description: "You are no longer a member of this company." },
        { status: 403 },
      );
    }
    const scope = typeof accessTokenClaims.scope === "string" ? accessTokenClaims.scope : "";
    const authInfo: AuthInfo = {
      token: request.headers.get("authorization")?.slice("Bearer ".length) ?? "",
      clientId: typeof accessTokenClaims.client_id === "string" ? accessTokenClaims.client_id : "",
      scopes: scope.length > 0 ? scope.split(" ") : [],
      extra: { userId, orgId, role: membership.role },
    };
    return handler.fetch(request, { authInfo });
  },
  { resource: env.MCP_RESOURCE, issuer: MCP_ISSUER },
);

// Every other path goes through Better Auth's handler, which answers
// /api/auth/*, the OAuth endpoints under it (/api/auth/oauth2/*), and the
// well-known discovery documents mcp() serves at the Worker's root
// regardless of basePath (/.well-known/oauth-protected-resource, and the
// authorization-server metadata). /sign-in and /consent are the two
// hand-written pages Better Auth redirects a browser to during that flow.
export default {
  async fetch(request: Request, _env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") return protectedMcpHandler(request);
    if (url.pathname === "/sign-in" && request.method === "GET") return signInPage();
    if (url.pathname === "/consent" && request.method === "GET") return consentPage();
    return auth.handler(request);
  },
} satisfies ExportedHandler<Env>;
