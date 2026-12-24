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
import { acceptInvitationPage } from "./pages/accept-invitation";
import { selectCompanyPage } from "./pages/select-company";
import { forTenant, lookupTenantRoute, withDb } from "./db";
import { requireAdmin, resolveTenant, type TenantContext } from "./tenant";
import { companySettingsSchema, getSettings, updateSettings } from "./settings";
import { MEMBER_ROLES, acceptInvitation, inviteMember, listCompaniesFor, removeMember } from "./members";
import {
  BUSINESS_QUESTIONS,
  COMPARE_QUESTIONS,
  SALES_SUMMARY_GROUPINGS,
  compareResults,
  createOrder,
  describeSchema,
  formatDesignComparison,
  formatQuestionResult,
  getSalesSummary,
  listOrders,
  OrderValidationError,
  runBusinessQuestion,
  runFlatQuestion,
} from "./sql";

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

// A plain `.regex(/^\d{4}-\d{2}-\d{2}$/)` accepts shapes like
// "2026-13-45" that aren't real calendar dates -- those used to reach
// Postgres and fail as an opaque `invalid input syntax for type date`
// cast error. Parsing with Date.UTC and checking it round-trips back to
// the same year/month/day catches that in the schema instead, with a
// message the model can act on (pick a real date) rather than a raw SQL
// error.
const calendarDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be an ISO date (YYYY-MM-DD).")
  .refine((value) => {
    const [year, month, day] = value.split("-").map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
  }, "Not a real calendar date.");

const getSalesSummaryOutputSchema = z
  .object({
    groupBy: z.enum(SALES_SUMMARY_GROUPINGS),
    capped: z
      .boolean()
      .describe("True when groupBy \"month\" had more months in range than the 25-row cap and only the most recent 25 are shown."),
  })
  .extend(questionResultSchema.shape);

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
function createServer(caller: TenantContext | undefined) {
  const server = new McpServer({
    name: "learn-mcp-step-08",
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
      const denied = requireAdmin(caller, "list_company_members");
      if (denied) return denied;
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
      const tables = await forTenant(caller, (client) => describeSchema(client, caller.orgId));
      // One line per table: columns, then every key constraint's own SQL
      // definition -- not just a count -- so a text-only client can see
      // the actual primary and foreign keys, not only that they exist.
      const summaryText = tables
        .map((table) => {
          const columns = table.columns.map((c) => c.name).join(", ");
          const keyConstraints = table.constraints
            .filter((c) => c.type === "primary_key" || c.type === "foreign_key")
            .map((c) => c.definition)
            .join("; ");
          const keysPart = keyConstraints.length > 0 ? ` | ${keyConstraints}` : "";
          return `${table.name} (${table.rowCount} row(s) for your company): ${columns}${keysPart}`;
        })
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
      const result = await forTenant(caller, (client) => runBusinessQuestion(client, question, caller.orgId, limit));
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
      // Two separate connections, deliberately: staging.flat_sales is
      // shared, non-tenant teaching data (no org_id column to scope),
      // so it stays on plain withDb, while the normalized half is a
      // real business-table read and goes through forTenant like every
      // other tool here.
      const [flat, normalized] = await Promise.all([
        withDb((client) => runFlatQuestion(client, question, limit)),
        forTenant(caller, (client) => runBusinessQuestion(client, question, caller.orgId, limit)),
      ]);
      const differences = compareResults(question, flat, normalized);
      const summaryText = formatDesignComparison(differences);
      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: { question, flat, normalized, differences },
      };
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List your own company's orders, newest first, with optional " +
        "filters (a date range, one customer, one product) and cursor " +
        "pagination. Call this for 'show me the orders' or 'what did " +
        "customer X buy' instead of guessing from answer_business_question, " +
        "which only returns fixed summaries, never a row-level order list.",
      inputSchema: z.object({
        dateFrom: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Only orders on or after this date (YYYY-MM-DD)."),
        dateTo: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Only orders on or before this date (YYYY-MM-DD)."),
        customerId: z.number().int().positive().optional().describe("Only this customer's orders."),
        productId: z.number().int().positive().optional().describe("Only orders that include this product."),
        cursor: z
          .string()
          .optional()
          .describe("From a previous call's nextCursor, to fetch the next page. Omit for the first page."),
        limit: z.number().int().min(1).max(50).default(20).describe("Maximum orders to return (1-50)."),
      }),
      outputSchema: z.object({
        orders: z
          .array(
            z.object({
              orderId: z.number().int().describe("The order's own id."),
              orderDate: z.string().describe("The order's date (YYYY-MM-DD)."),
              customerName: z.string().describe("The ordering customer's name."),
              orderTotal: z.string().describe("The order's total (sum of unit_price * quantity across its lines)."),
            }),
          )
          .describe("Orders, newest first."),
        nextCursor: z.string().nullable().describe("Pass as cursor to fetch the next page, or null if this was the last page."),
      }),
      annotations: {
        title: "List orders",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ dateFrom, dateTo, customerId, productId, cursor, limit }) => {
      if (!caller) return noCallerError();
      let page;
      try {
        page = await forTenant(caller, (client) =>
          listOrders(client, caller.orgId, { dateFrom, dateTo, customerId, productId }, cursor, limit),
        );
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: error instanceof Error ? error.message : "Could not list orders." }],
        };
      }
      const summaryText =
        page.orders.length === 0
          ? "No orders match."
          : page.orders.map((o) => `#${o.orderId} ${o.orderDate} ${o.customerName}: ${o.orderTotal}`).join("\n") +
            (page.nextCursor ? "\n(more available -- pass nextCursor as cursor for the next page)" : "");
      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: page,
      };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get a sales summary",
      description:
        "Summarize your own company's sales grouped by month, product or " +
        "customer, with an optional date range. Like " +
        "answer_business_question's monthly_revenue/top_products/" +
        "top_customers, but lets you narrow to a date range -- call this " +
        "instead of answer_business_question when the request names a " +
        "period ('last quarter', 'in 2026-06') rather than 'all time'.",
      inputSchema: z.object({
        groupBy: z.enum(SALES_SUMMARY_GROUPINGS).describe("How to group the summary."),
        dateFrom: calendarDateSchema.optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
        dateTo: calendarDateSchema.optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Maximum rows for groupBy product or customer. Ignored by groupBy month."),
      }),
      outputSchema: getSalesSummaryOutputSchema,
      annotations: {
        title: "Get a sales summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ groupBy, dateFrom, dateTo, limit }) => {
      if (!caller) return noCallerError();
      if (dateFrom && dateTo && dateFrom > dateTo) {
        return {
          isError: true,
          content: [{ type: "text", text: `dateFrom (${dateFrom}) must be on or before dateTo (${dateTo}).` }],
        };
      }
      const result = await forTenant(caller, (client) =>
        getSalesSummary(client, caller.orgId, groupBy, { dateFrom, dateTo }, limit),
      );
      const summaryText =
        formatQuestionResult(result) +
        (result.capped ? "\n(showing only the most recent 25 months -- narrow dateFrom/dateTo for older ones)" : "");
      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: { groupBy, columns: result.columns, rows: result.rows, capped: result.capped },
      };
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Create a new order for your own company: a customer and one or " +
        "more line items (product + quantity). Each line's price is " +
        "copied from the product's current catalog price -- never taken " +
        "from the caller -- at the moment the order is created, so " +
        "calling this with the same arguments twice creates two separate " +
        "orders, not one. The customer and every product must already " +
        "exist in your own company; an unknown id fails the whole call " +
        "with nothing written, rather than creating a partial order.",
      inputSchema: z.object({
        customerId: z.number().int().positive().describe("An existing customer id in your own company."),
        orderDate: calendarDateSchema.describe("The order's date (YYYY-MM-DD)."),
        items: z
          .array(
            z.object({
              productId: z.number().int().positive().describe("An existing product id in your own company."),
              quantity: z.number().int().min(1).max(1000).describe("How many units of this product (1-1000)."),
            }),
          )
          .min(1)
          .max(50)
          .describe(
            "The order's line items (1-50). The same productId appearing more than once is merged into a " +
              "single line with the combined quantity, rather than rejected.",
          ),
      }),
      outputSchema: z.object({
        orderId: z.number().int().describe("The newly created order's own id."),
        orderDate: z.string().describe("The order's date (YYYY-MM-DD)."),
        total: z.string().describe("The order's total (sum of unit_price * quantity across its merged lines)."),
        itemCount: z.number().int().describe("How many distinct line items the order ended up with, after merging duplicate productIds."),
      }),
      annotations: {
        title: "Create an order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, orderDate, items }) => {
      if (!caller) return noCallerError();
      let result;
      try {
        result = await forTenant(caller, (client) => createOrder(client, caller.orgId, { customerId, orderDate, items }));
      } catch (error) {
        // Only our own, named validation failures (an unknown customer or
        // product) are safe to show the model as-is -- they never carry a
        // connection string, query text or other server detail. Anything
        // else (a dropped connection, an unexpected constraint violation)
        // gets a generic message here; the real error goes to the server
        // log only, never into a tool result the model or client sees.
        if (error instanceof OrderValidationError) {
          return { isError: true, content: [{ type: "text", text: error.message }] };
        }
        console.error("create_order failed:", error);
        return {
          isError: true,
          content: [{ type: "text", text: "Could not create the order. Nothing was written." }],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `Created order #${result.orderId} (${result.orderDate}) for customer ${customerId}: ${result.itemCount} item(s), total ${result.total}.`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  // --- Company tools --------------------------------------------------
  //
  // None of these takes a company or user ID: the company is always the one
  // this token speaks for (caller.orgId), and people are named by email.

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company you belong to, with your role in each, and which " +
        "one this connection is working in. A connection speaks for exactly " +
        "one company for its whole life and no tool can change that: to work " +
        "in another company, disconnect this connector and connect again, " +
        "choosing that company when you sign in.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(
          z.object({
            name: z.string().describe("The company's name."),
            role: z.string().describe('Your role there: "admin" or "member".'),
            current: z.boolean().describe("True for the company this connection is working in."),
          }),
        ),
      }),
      annotations: {
        title: "List my companies",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!caller) return noCallerError();
      const companies = (await listCompaniesFor(caller.userId)).map((company) => ({
        name: company.name,
        role: company.role,
        current: company.id === caller.orgId,
      }));
      const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " <- this connection" : ""}`);
      const others = companies.some((c) => !c.current);
      return {
        content: [
          {
            type: "text",
            text:
              `${companies.length} company(ies):\n${lines.join("\n")}` +
              (others
                ? "\nTo work in another company, disconnect this connector and connect again, choosing that company at sign-in."
                : ""),
          },
        ],
        structuredContent: { companies },
      };
    },
  );

  const settingsOutputSchema = z.object({ settings: companySettingsSchema });

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read your own company's settings: its currency, the month its fiscal " +
        "year starts and its large-sale threshold. Any member may read them. " +
        "A company that has never changed them gets the defaults.",
      inputSchema: z.object({}),
      outputSchema: settingsOutputSchema,
      annotations: {
        title: "Get company settings",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!caller) return noCallerError();
      const { settings } = await getSettings(caller);
      return {
        content: [
          {
            type: "text",
            text:
              `Currency ${settings.currency}; fiscal year starts in month ${settings.fiscalYearStartMonth}; ` +
              `large-sale threshold ${settings.salesThreshold}.`,
          },
        ],
        structuredContent: { settings },
      };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change your own company's settings: currency, fiscal year start " +
        "month and large-sale threshold. Send only the fields to change; the " +
        "others keep their values. Admin-only: a member who calls this gets " +
        "a 403 error and nothing is changed.",
      inputSchema: z
        .object({
          currency: companySettingsSchema.shape.currency.optional(),
          fiscalYearStartMonth: companySettingsSchema.shape.fiscalYearStartMonth.optional(),
          salesThreshold: companySettingsSchema.shape.salesThreshold.optional(),
        })
        .refine(
          (value) =>
            value.currency !== undefined ||
            value.fiscalYearStartMonth !== undefined ||
            value.salesThreshold !== undefined,
          "Send at least one setting to change.",
        ),
      outputSchema: settingsOutputSchema,
      annotations: {
        title: "Update company settings",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, fiscalYearStartMonth, salesThreshold }) => {
      if (!caller) return noCallerError();
      const denied = requireAdmin(caller, "update_company_settings");
      if (denied) return denied;
      const settings = await updateSettings(caller, { currency, fiscalYearStartMonth, salesThreshold });
      return {
        content: [
          {
            type: "text",
            text:
              `Saved. Currency ${settings.currency}; fiscal year starts in month ${settings.fiscalYearStartMonth}; ` +
              `large-sale threshold ${settings.salesThreshold}.`,
          },
        ],
        structuredContent: { settings },
      };
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite a person to your company by email address, as a member or an " +
        "admin. Admin-only. The server sends no email: this returns an invite " +
        "link, which you must pass to that person yourself. They open it " +
        "while signed in with that same, verified email address and accept. " +
        "Inviting the same address again returns the same pending invitation.",
      inputSchema: z.object({
        email: z.string().email().max(254).describe("The email address of the person to invite."),
        role: z.enum(MEMBER_ROLES).default("member").describe('Their role in your company: "member" (default) or "admin".'),
      }),
      outputSchema: z.object({
        invitationId: z.string().describe("The invitation's ID."),
        email: z.string().describe("The invited email address, in lower case."),
        role: z.enum(MEMBER_ROLES),
        expiresAt: z.string().describe("When the invitation stops working (ISO 8601)."),
        acceptUrl: z.string().describe("The link to give to the invited person."),
        alreadyInvited: z.boolean().describe("True if a pending invitation for this address already existed."),
      }),
      annotations: {
        title: "Invite a member",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      if (!caller) return noCallerError();
      const denied = requireAdmin(caller, "invite_member");
      if (denied) return denied;
      const result = await inviteMember(caller, email, role);
      if (!result.ok) return { isError: true, content: [{ type: "text", text: result.message }] };
      const invitation = result.value;
      const acceptUrl = new URL("/accept-invitation", env.BETTER_AUTH_URL);
      acceptUrl.searchParams.set("id", invitation.invitationId);
      return {
        content: [
          {
            type: "text",
            text:
              `${invitation.alreadyInvited ? "Already invited" : "Invited"} ${invitation.email} as ${invitation.role}. ` +
              `No email was sent. Give them this link: ${acceptUrl.toString()} (valid until ${invitation.expiresAt}).`,
          },
        ],
        structuredContent: { ...invitation, acceptUrl: acceptUrl.toString() },
      };
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a person from your company, found by their email address. " +
        "Admin-only. Their access ends on their very next call, even though " +
        "their sign-in has not expired. You cannot remove yourself or the " +
        "company's last admin.",
      inputSchema: z.object({
        email: z.string().email().max(254).describe("The email address of the member to remove."),
      }),
      outputSchema: z.object({
        removed: z.object({
          email: z.string(),
          name: z.string(),
          role: z.string(),
        }),
      }),
      annotations: {
        title: "Remove a member",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email }) => {
      if (!caller) return noCallerError();
      const denied = requireAdmin(caller, "remove_member");
      if (denied) return denied;
      const result = await removeMember(caller, email);
      if (!result.ok) return { isError: true, content: [{ type: "text", text: result.message }] };
      const removed = result.value;
      return {
        content: [{ type: "text", text: `Removed ${removed.name} <${removed.email}> (${removed.role}) from your company.` }],
        structuredContent: { removed },
      };
    },
  );

  return server;
}

function extractCaller(ctx: McpRequestContext): TenantContext | undefined {
  const extra = ctx.authInfo?.extra;
  if (
    !extra ||
    typeof extra.userId !== "string" ||
    typeof extra.orgId !== "string" ||
    typeof extra.role !== "string" ||
    (extra.tier !== "shared" && extra.tier !== "dedicated") ||
    (extra.databaseBinding !== null && typeof extra.databaseBinding !== "string")
  ) {
    return undefined;
  }
  return {
    userId: extra.userId,
    orgId: extra.orgId,
    role: extra.role,
    tier: extra.tier,
    databaseBinding: extra.databaseBinding,
  };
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
    // The one place a request's company, user, role and tier are decided
    // (src/tenant.ts). The role is never read from the token: it is looked
    // up fresh here on every request, so a demotion or removal takes effect
    // on the very next call, per AGENTS.md's multi-tenancy rule.
    let resolved;
    try {
      resolved = await resolveTenant(accessTokenClaims, env.AUTH_DB, lookupTenantRoute);
    } catch (error) {
      // The tenants lookup failed. Refuse the request: guessing "shared"
      // could send a dedicated company's call to the wrong database.
      console.error("tenant lookup failed:", error);
      return Response.json(
        { error: "temporarily_unavailable", error_description: "Could not determine your company's database. Try again." },
        { status: 503 },
      );
    }
    if (!resolved.ok) {
      return Response.json(
        { error: resolved.error, error_description: resolved.description },
        { status: resolved.status },
      );
    }
    const { tenant } = resolved;
    const scope = typeof accessTokenClaims.scope === "string" ? accessTokenClaims.scope : "";
    const authInfo: AuthInfo = {
      token: request.headers.get("authorization")?.slice("Bearer ".length) ?? "",
      clientId: typeof accessTokenClaims.client_id === "string" ? accessTokenClaims.client_id : "",
      scopes: scope.length > 0 ? scope.split(" ") : [],
      extra: {
        userId: tenant.userId,
        orgId: tenant.orgId,
        role: tenant.role,
        tier: tenant.tier,
        databaseBinding: tenant.databaseBinding,
      },
    };
    return handler.fetch(request, { authInfo });
  },
  { resource: env.MCP_RESOURCE, issuer: MCP_ISSUER },
);

// The invited person accepts on a signed-in page of this server, not through
// the connector: the session cookie, not an OAuth token, says who they are.
// The browser sends that cookie on any request to this site, so the origin
// is checked to refuse a form posted from another site.
async function acceptInvitationRequest(request: Request): Promise<Response> {
  const origin = request.headers.get("origin");
  if (origin !== new URL(env.BETTER_AUTH_URL).origin) {
    return Response.json({ error: "This request did not come from this site." }, { status: 403 });
  }
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return Response.json({ error: "Sign in first, then open the invitation link again." }, { status: 401 });
  }
  const body = (await request.json().catch(() => null)) as { invitationId?: unknown } | null;
  if (!body || typeof body.invitationId !== "string" || body.invitationId.length === 0) {
    return Response.json({ error: "No invitation was given." }, { status: 400 });
  }
  const result = await acceptInvitation(
    { id: session.user.id, email: session.user.email, emailVerified: session.user.emailVerified },
    body.invitationId,
  );
  if (!result.ok) return Response.json({ error: result.message }, { status: 403 });
  return Response.json(result.value);
}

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
    if (url.pathname === "/select-company" && request.method === "GET") return selectCompanyPage();
    if (url.pathname === "/accept-invitation" && request.method === "GET") return acceptInvitationPage();
    if (url.pathname === "/accept-invitation" && request.method === "POST") return acceptInvitationRequest(request);
    return auth.handler(request);
  },
} satisfies ExportedHandler<Env>;
