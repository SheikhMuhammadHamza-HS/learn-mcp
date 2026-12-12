import { describe, expect, it } from "vitest";
import { callTool, getPrompt, listResources, readResource } from "./helpers";

function messageText(result: { messages: Array<{ content: unknown }> }) {
  const content = result.messages[0]?.content as { text?: string };
  return content.text ?? "";
}

describe("summarize_notes prompt", () => {
  it("end to end: create a note, list resources, read note://{id}, get the prompt", async () => {
    const created = await callTool("create_note", {
      title: "Call Ali at Karachi Foods",
      body: "Wants a price list on Friday.",
    });
    const { id, title } = created.structuredContent as { id: string; title: string };

    const { resources } = await listResources();
    expect(resources).toContainEqual(expect.objectContaining({ uri: `note://${id}`, title }));

    const read = await readResource(`note://${id}`);
    expect(read.contents).toEqual([
      expect.objectContaining({ uri: `note://${id}`, text: "Wants a price list on Friday." }),
    ]);

    const prompt = await getPrompt("summarize_notes");
    expect(messageText(prompt)).toContain("Summarize all my notes");
  });

  it("tells the model to use list_notes, get_note and the note:// resources", async () => {
    const prompt = await getPrompt("summarize_notes");
    const text = messageText(prompt);

    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://{id}");
  });

  it("folds an optional tag into the message instead of changing the note schema", async () => {
    const prompt = await getPrompt("summarize_notes", { tag: "Karachi Foods" });
    const text = messageText(prompt);

    expect(text).toContain("Karachi Foods");
    expect(text).not.toContain("Summarize all my notes");
  });
});
