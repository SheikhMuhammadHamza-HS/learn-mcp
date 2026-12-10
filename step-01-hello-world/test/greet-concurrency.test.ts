import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

/**
 * Opens one real MCP client against our Worker, with its "network" fetch
 * wired directly into worker.fetch — no socket, but otherwise the same
 * request each client (Claude, ChatGPT, the Inspector) actually sends.
 */
async function callGreet(name: string) {
  const transport = new StreamableHTTPClientTransport(
    new URL("http://workers.test/mcp"),
    {
      fetch: async (input, init) => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(new Request(input, init), env, ctx);
        await waitOnExecutionContext(ctx);
        return response;
      },
    },
  );
  const client = new Client({ name: "concurrency-test-client", version: "0.0.1" });
  await client.connect(transport);
  try {
    return await client.callTool({ name: "greet", arguments: { name } });
  } finally {
    await client.close();
  }
}

describe("greet", () => {
  it("answers 20 concurrent calls, each with its own caller's name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Caller-${i}`);

    // Promise.all fires all 20 requests together; createServer() must build
    // each one its own McpServer or their responses could cross.
    const results = await Promise.all(names.map((name) => callGreet(name)));

    results.forEach((result, i) => {
      expect(result.content).toEqual([
        { type: "text", text: `Hello, ${names[i]}! Welcome.` },
      ]);
      expect(result.structuredContent).toEqual({
        greeting: `Hello, ${names[i]}! Welcome.`,
      });
    });
  });
});
