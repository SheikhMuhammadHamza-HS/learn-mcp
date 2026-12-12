import { describe, expect, it } from "vitest";
import { callTool, listResources, readResource } from "./helpers";

const UNKNOWN_ID = "00000000-0000-0000-0000-000000000000";

describe("note:// resources", () => {
  it("lists a created note as a resource and reads its body back", async () => {
    const created = await callTool("create_note", {
      title: "Call Ali at Karachi Foods",
      body: "Wants a price list on Friday.",
    });
    const { id, title } = created.structuredContent as { id: string; title: string };

    const { resources } = await listResources();
    expect(resources).toContainEqual(
      expect.objectContaining({ uri: `note://${id}`, title }),
    );

    const read = await readResource(`note://${id}`);
    expect(read.contents).toEqual([
      expect.objectContaining({
        uri: `note://${id}`,
        text: "Wants a price list on Friday.",
      }),
    ]);
  });

  it("stops listing a note as a resource once it is deleted", async () => {
    const created = await callTool("create_note", {
      title: "Temporary note",
      body: "Will be removed.",
    });
    const { id } = created.structuredContent as { id: string };

    await callTool("delete_note", { id });

    const { resources } = await listResources();
    expect(resources.map((resource) => resource.uri)).not.toContain(`note://${id}`);
  });

  it("rejects reading an unknown note ID", async () => {
    await expect(readResource(`note://${UNKNOWN_ID}`)).rejects.toThrow();
  });

  it("rejects reading a note:// URI whose ID isn't a UUID", async () => {
    await expect(readResource("note://not-a-uuid")).rejects.toThrow();
  });
});
