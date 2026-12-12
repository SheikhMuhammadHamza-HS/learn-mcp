import { createMcpHandler } from "agents/mcp/server";
import {
  McpServer,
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
import { withDb } from "./db";
import {
  BUSINESS_QUESTIONS,
  COMPARE_QUESTIONS,
  compareResults,
  describeSchema,
  runBusinessQuestion,
  runFlatQuestion,
  type QuestionResult,
} from "./sql";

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

// --- Schema and business-question tools -----------------------------
//
// Every one of these three tools takes, at most, a fixed enum value and a
// row limit. There is no "sql" or "query" input anywhere below, and never
// will be: see src/sql.ts, which holds the only queries these tools can
// ever run.

const columnInfoSchema = z.object({
  name: z.string().describe("The column's name."),
  dataType: z.string().describe('The column\'s Postgres type, e.g. "text", "integer", "numeric".'),
  nullable: z.boolean().describe("Whether the column allows NULL."),
  default: z.string().nullable().describe("The column's default expression, or null if it has none."),
});

const constraintInfoSchema = z.object({
  name: z.string().describe("The constraint's name, as Postgres stores it."),
  type: z.enum(["primary_key", "foreign_key", "unique", "check"]).describe("What kind of constraint this is."),
  definition: z.string().describe('The constraint in SQL, e.g. "FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)".'),
});

const tableInfoSchema = z.object({
  name: z.string().describe("The table's name."),
  rowCount: z.number().int().describe("How many rows your own company has in this table."),
  columns: z.array(columnInfoSchema).describe("Every column, in table order."),
  constraints: z.array(constraintInfoSchema).describe("Every primary key, foreign key, unique and check constraint on this table."),
});

const describeSchemaOutputSchema = z.object({
  tables: z.array(tableInfoSchema).describe("customers, categories, products, orders and order_items, in that order."),
});

const rowValueSchema = z.union([z.string(), z.number(), z.null()]);

const questionResultSchema = z.object({
  columns: z.array(z.string()).describe("Column names, in order, matching each row below."),
  rows: z.array(z.record(z.string(), rowValueSchema)).describe("The query's result rows."),
});

const answerBusinessQuestionOutputSchema = z.object({
  question: z.enum(BUSINESS_QUESTIONS),
}).extend(questionResultSchema.shape);

const compareDesignsOutputSchema = z.object({
  question: z.enum(COMPARE_QUESTIONS),
  flat: questionResultSchema.describe("The question's result against staging.flat_sales directly."),
  normalized: questionResultSchema.describe("The same question's result against your company's normalized tables."),
  differences: z.object({
    onlyInFlat: z
      .array(z.string())
      .describe('Keys that only appear in the flat result -- usually a bundle\'s comma-joined label, e.g. "Notebook, Ballpoint Pen, Stapler", which is not a real product or category.'),
    onlyInNormalized: z.array(z.string()).describe("Keys that only appear in the normalized result."),
    valueMismatches: z
      .array(
        z.object({
          key: z.string(),
          flatRevenue: rowValueSchema,
          normalizedRevenue: rowValueSchema,
        }),
      )
      .describe("Keys present on both sides whose totals disagree -- a real product or category the flat table undercounts."),
  }),
});

// A plain-text rendering so a host that only reads `content` (not
// `structuredContent`) can still show every question's result.
function formatQuestionResult(result: QuestionResult): string {
  if (result.rows.length === 0) return "No rows.";
  return result.rows.map((row) => result.columns.map((column) => `${column}: ${row[column]}`).join(", ")).join("\n");
}

/**
 * Builds a fresh MCP server for one request. createMcpHandler calls this
 * again for every call, so nothing registered here is shared between
 * requests — each gets its own McpServer instance. The sales data itself
 * lives in Neon (reached via withDb, which opens its own pg.Client per
 * call — see src/db.ts), not in any variable here, because Cloudflare can
 * run many copies of this Worker at once.
 *
 * `caller` is undefined only for the discovery/legacy probe instances
 * createMcpHandler may build before a real authenticated request exists
 * (see McpRequestContext's own doc comment); every real call to /mcp goes
 * through the authenticated wrapper below, which always supplies one. Every
 * tool closes over it directly — never a module-level variable — so one
 * request's caller can never leak into another's.
 */
function createServer(caller: CallerContext | undefined) {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "0.1.0",
  });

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
      // own company — the same rule every tool in this server follows.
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

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "Describe the sales database's design: every table's columns, " +
        "primary keys, foreign keys, unique and check constraints, plus " +
        "how many rows your own company has in each table. Call this " +
        "before explaining the schema, how two tables relate, or why a " +
        "column (such as unit_price) exists, rather than guessing from " +
        "table or column names alone.",
      inputSchema: z.object({}),
      outputSchema: describeSchemaOutputSchema,
      annotations: {
        title: "Describe the sales schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!caller) return noCallerError();
      const tables = await withDb((client) => describeSchema(client, caller.orgId));
      const summaryText = tables
        .map((table) => `${table.name} (${table.rowCount} row(s) for your company): ${table.columns.map((c) => c.name).join(", ")}`)
        .join("\n");
      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: { tables },
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer one fixed, named business question about your own " +
        "company's sales: monthly_revenue, top_products, top_customers, " +
        "revenue_by_category, average_order_value, order_count_by_month, " +
        "customers_by_city, recent_orders, repeat_customers or " +
        "slow_moving_products. Each runs one already-written, parameterized " +
        "SQL query against the normalized tables, scoped to your company " +
        "— there is no way to run any other query. Call this for a " +
        "reporting question your company could actually ask (revenue, best " +
        "sellers, best customers, order trends, geography), instead of " +
        "trying to compute it yourself from describe_schema's structure or " +
        "from other tool results.",
      inputSchema: z.object({
        question: z.enum(BUSINESS_QUESTIONS).describe("Which fixed question to run."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe(
            "Maximum rows for a ranked question (top_products, top_customers, " +
              "recent_orders, repeat_customers, slow_moving_products). Ignored " +
              "by the others, which already return a naturally small result.",
          ),
      }),
      outputSchema: answerBusinessQuestionOutputSchema,
      annotations: {
        title: "Answer a business question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }) => {
      if (!caller) return noCallerError();
      const result = await withDb((client) => runBusinessQuestion(client, question, caller.orgId, limit));
      return {
        content: [{ type: "text", text: formatQuestionResult(result) }],
        structuredContent: { question, columns: result.columns, rows: result.rows },
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet and the normalized schema",
      description:
        "Run one of three questions (monthly_revenue, top_products or " +
        "revenue_by_category) twice: once against staging.flat_sales, the " +
        "original flat spreadsheet migration 0001 loaded (shared sample " +
        "data, not scoped to any one company), and once against your own " +
        "company's normalized tables. Returns both result sets plus the " +
        "differences: labels that exist only as a bundle's comma-joined " +
        "text in the flat table (not a real product or category), and " +
        "totals that disagree because the flat table can't credit a " +
        "product correctly when it was sold as part of a bundle. Call " +
        "this when asked why the old spreadsheet gave a wrong, " +
        "inconsistent or hard-to-trust answer, or to show a normalization " +
        "anomaly concretely instead of only describing one.",
      inputSchema: z.object({
        question: z.enum(COMPARE_QUESTIONS).describe("Which of the three comparable questions to run."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Maximum rows for top_products on both sides. Ignored by the other two questions."),
      }),
      outputSchema: compareDesignsOutputSchema,
      annotations: {
        title: "Compare the flat spreadsheet and the normalized schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }) => {
      if (!caller) return noCallerError();
      const [flat, normalized] = await withDb(async (client) => [
        await runFlatQuestion(client, question, limit),
        await runBusinessQuestion(client, question, caller.orgId, limit),
      ]);
      const differences = compareResults(question, flat, normalized);
      const summaryText =
        differences.onlyInFlat.length === 0 && differences.valueMismatches.length === 0
          ? "No differences: the flat table and the normalized tables agree for this question."
          : `${differences.onlyInFlat.length} label(s) only in the flat table, ` +
            `${differences.valueMismatches.length} total(s) that disagree.`;
      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: { question, flat, normalized, differences },
      };
    },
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
