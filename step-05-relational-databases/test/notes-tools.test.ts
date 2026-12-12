import { describe, expect, it } from "vitest";
import { callTool } from "./helpers";

// A syntactically valid note ID (UUID shape) that was never created, for
// testing the "not found" path without tripping the input schema.
const UNKNOWN_ID = "00000000-0000-0000-0000-000000000000";

describe("get_note", () => {
  it("returns the full note for a valid ID", async () => {
    const created = await callTool("create_note", {
      title: "Call Ali at Karachi Foods",
      body: "Wants a price list on Friday.",
    });
    const { id } = created.structuredContent as { id: string };

    const result = await callTool("get_note", { id });

    expect(result.structuredContent).toMatchObject({
      id,
      title: "Call Ali at Karachi Foods",
      body: "Wants a price list on Friday.",
    });
  });

  it("returns isError: true for an ID that doesn't exist, pointing at list_notes", async () => {
    const result = await callTool("get_note", { id: UNKNOWN_ID });

    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toContain("list_notes");
  });

  it("rejects an ID that is not a UUID", async () => {
    const result = await callTool("get_note", { id: "not-a-uuid" });

    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toContain(
      "Invalid arguments",
    );
  });
});

describe("delete_note", () => {
  it("deletes the note and returns its id and title; afterwards get_note fails and list_notes omits it", async () => {
    const created = await callTool("create_note", {
      title: "Follow up with Zara",
      body: "Confirm the delivery date.",
    });
    const { id } = created.structuredContent as { id: string };

    const deleted = await callTool("delete_note", { id });
    expect(deleted.structuredContent).toEqual({ id, title: "Follow up with Zara" });

    const afterDelete = await callTool("get_note", { id });
    expect(afterDelete.isError).toBe(true);

    const listed = await callTool("list_notes", {});
    const ids = (listed.structuredContent as { notes: Array<{ id: string }> }).notes.map(
      (note) => note.id,
    );
    expect(ids).not.toContain(id);
  });

  it("returns isError: true for an ID that doesn't exist, pointing at list_notes", async () => {
    const result = await callTool("delete_note", { id: UNKNOWN_ID });

    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toContain("list_notes");
  });

  it("leaves other notes untouched", async () => {
    const keep = await callTool("create_note", { title: "Keep me", body: "Still here." });
    const remove = await callTool("create_note", { title: "Remove me", body: "Going away." });
    const keepId = (keep.structuredContent as { id: string }).id;
    const removeId = (remove.structuredContent as { id: string }).id;

    await callTool("delete_note", { id: removeId });

    const stillThere = await callTool("get_note", { id: keepId });
    expect(stillThere.structuredContent).toMatchObject({ id: keepId, title: "Keep me" });
  });
});

describe("list_notes", () => {
  it("returns summaries without the body field", async () => {
    await callTool("create_note", {
      title: "Summary-only check",
      body: "This text should not appear in list_notes.",
    });

    const listed = await callTool("list_notes", {});
    const notes = (listed.structuredContent as { notes: Array<Record<string, unknown>> }).notes;

    expect(notes.length).toBeGreaterThan(0);
    for (const note of notes) {
      expect(note).not.toHaveProperty("body");
    }
  });
});

describe("create_note", () => {
  it("rejects an empty title", async () => {
    const result = await callTool("create_note", { title: "", body: "Some text." });

    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toContain(
      "Invalid arguments",
    );
  });

  it("rejects a title over 200 characters", async () => {
    const result = await callTool("create_note", { title: "x".repeat(201), body: "Some text." });

    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toContain(
      "Invalid arguments",
    );
  });
});
