import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import worker from "../src/index";
import { callTool } from "./helpers";

// Confirms handler.notify.resourcesChanged() (wired into create_note and
// delete_note) actually reaches a client with an open stream on this same
// handler — not just that the resource list itself changes, which
// notes-resources.test.ts already covers.
describe("resources list-changed notification", () => {
  it("notifies a connected client when a note is created", async () => {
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

    const changed = new Promise<{ error: Error | null; resources: unknown }>((resolve) => {
      const client = new Client(
        { name: "listener-client", version: "0.0.1" },
        {
          listChanged: {
            resources: { onChanged: (error, resources) => resolve({ error, resources }) },
          },
        },
      );
      client.connect(transport).then(async () => {
        await callTool("create_note", {
          title: "Should trigger a list-changed notification",
          body: "...",
        });
      });
    });

    const result = await changed;
    expect(result.error).toBeNull();
  });
});
