import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import worker from "../src/index";

/**
 * Opens one real MCP client against our Worker, with its "network" fetch
 * wired directly into worker.fetch — no socket, but otherwise the same
 * request each client (Claude, ChatGPT, the Inspector) actually sends.
 */
async function withClient<T>(use: (client: Client) => Promise<T>): Promise<T> {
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
  const client = new Client({ name: "test-client", version: "0.0.1" });
  await client.connect(transport);
  try {
    return await use(client);
  } finally {
    await client.close();
  }
}

export async function callTool(name: string, arguments_: Record<string, unknown>) {
  return withClient((client) => client.callTool({ name, arguments: arguments_ }));
}

export async function listResources() {
  return withClient((client) => client.listResources());
}

export async function readResource(uri: string) {
  return withClient((client) => client.readResource({ uri }));
}

export async function getPrompt(name: string, arguments_?: Record<string, string>) {
  return withClient((client) => client.getPrompt({ name, arguments: arguments_ }));
}
