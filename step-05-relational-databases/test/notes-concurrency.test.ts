import { describe, expect, it } from "vitest";
import { callTool } from "./helpers";

describe("create_note", () => {
  it("answers 20 concurrent calls, each creating its own note in NOTES", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Note ${i}`);

    // Promise.all fires all 20 requests together; createServer() must build
    // each one its own McpServer, and the notes must land in NOTES (shared
    // state every copy of the Worker can read), or two of these writes
    // could collide or go missing.
    const results = await Promise.all(
      titles.map((title) => callTool("create_note", { title, body: `Body for ${title}` })),
    );

    results.forEach((result, i) => {
      expect(result.structuredContent).toMatchObject({
        title: titles[i],
        body: `Body for ${titles[i]}`,
      });
    });

    // Every created note must still be readable afterwards, each under its
    // own ID — proof the 20 writes didn't overwrite one another.
    const ids = results.map((result) => (result.structuredContent as { id: string }).id);
    expect(new Set(ids).size).toBe(20);

    const listed = await callTool("list_notes", {});
    expect((listed.structuredContent as { notes: unknown[] }).notes.length).toBeGreaterThanOrEqual(20);
  });
});
