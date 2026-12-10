import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Builds a fresh MCP server for one request. createMcpHandler calls this
 * again for every call, so nothing registered here is shared between
 * requests — each gets its own McpServer instance.
 */
function createServer() {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet",
      description:
        'Greet a person by name with a short, friendly message. Use this when the user asks to say hello or welcome someone by name. Does not look up or verify who the person is — it only formats the name it is given.',
      inputSchema: z.object({
        name: z
          .string()
          .min(1)
          .describe('The person\'s name to greet, e.g. "Ada".'),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting message."),
      }),
      annotations: {
        title: "Greet",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get current time",
      description:
        'Return the current date and time in a given place. Pass an IANA time zone name (e.g. "Asia/Karachi", "America/New_York") to get the local time there; omit it for UTC. Does not know about a user\'s location on its own — the caller must supply the time zone.',
      inputSchema: z.object({
        timezone: z
          .string()
          .optional()
          .describe(
            'An IANA time zone name, e.g. "Asia/Karachi" or "America/New_York". Omit to use UTC.',
          ),
      }),
      outputSchema: z.object({
        timezone: z
          .string()
          .describe("The IANA time zone the time was reported in."),
        formatted: z
          .string()
          .describe("The current date and time, formatted for people to read."),
        utcIso: z
          .string()
          .describe("The same instant as an ISO 8601 UTC timestamp."),
      }),
      annotations: {
        title: "Get current time",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();

      let formatted: string;
      try {
        formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a recognized IANA time zone name. Try a value like "Asia/Karachi" or "America/New_York".`,
            },
          ],
        };
      }

      const output = { timezone: zone, formatted, utcIso: now.toISOString() };
      return {
        content: [{ type: "text", text: `${formatted} (${zone})` }],
        structuredContent: output,
      };
    },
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
