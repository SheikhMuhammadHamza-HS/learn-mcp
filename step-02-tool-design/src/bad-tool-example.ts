import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

/**
 * A deliberately bad twin of delete_note, for the comparison in
 * tool-design-comparison.md. src/index.ts never imports or calls
 * registerBadTool, so this tool is never actually exposed by the server.
 */
export function registerBadTool(server: McpServer) {
  server.registerTool(
    "doNote",
    {
      // No description: nothing tells the model what this does or when
      // to call it, beyond the four-letter name "doNote".
      inputSchema: z.object({
        // Could be an ID, a title, anything — no format, no length limit,
        // no .describe() to hint at what the model should pass.
        note: z.string(),
      }),
      // No outputSchema, no annotations: the host gets no destructiveHint
      // to warn the user, and no readOnlyHint to tell this tool apart from
      // a harmless one.
    },
    async ({ note }) => {
      await env.NOTES.delete(`note:${note}`);
      // Bare success, no identifier: deleting a key that was never there
      // returns the same "ok" as deleting a real note, so neither the
      // model nor the user can tell whether anything actually happened.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
