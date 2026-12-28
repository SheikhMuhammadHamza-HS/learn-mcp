import { describe, expect, it } from "vitest";
import { MAX_DOCUMENT_CHARACTERS, MAX_RULES, PolicyFormatError, splitIntoRules } from "../src/policies";
import { POLICY_FILES } from "./policy-files";

describe("splitIntoRules: one passage per rule", () => {
  it("keeps each rule's real line number and drops the number prefix", () => {
    const doc = splitIntoRules("# Returns\n\n1. First rule.\n2. Second rule.\n\nA note that is not a rule.\n3. Third rule.\n");
    expect(doc.title).toBe("Returns");
    expect(doc.passages).toEqual([
      { line: 3, content: "First rule." },
      { line: 4, content: "Second rule." },
      { line: 7, content: "Third rule." },
    ]);
  });

  it("splits every policy file, and each passage's line is the rule's line in the file", () => {
    for (const { folder, documentId, text } of POLICY_FILES) {
      const doc = splitIntoRules(text);
      const lines = text.split(/\r?\n/);
      expect(doc.passages.length, `${folder}/${documentId}`).toBeGreaterThan(0);
      for (const passage of doc.passages) {
        expect(lines[passage.line - 1], `${folder}/${documentId} line ${passage.line}`).toContain(passage.content);
      }
    }
  });

  it("gives one company a lower discount limit than the other", () => {
    const first = (folder: string) =>
      splitIntoRules(POLICY_FILES.find((file) => file.folder === folder && file.documentId === "discounts")!.text)
        .passages[0].content;
    expect(first("alpha")).toContain("15 percent");
    expect(first("beta")).toContain("10 percent");
  });

  it("refuses a document with no title, no rules, too many rules or too much text", () => {
    expect(() => splitIntoRules("1. A rule with no title.")).toThrow(PolicyFormatError);
    expect(() => splitIntoRules("# Title\n\nJust prose, no numbered rules.")).toThrow(/no numbered rules/);
    const many = ["# Many", ...Array.from({ length: MAX_RULES + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`)].join("\n");
    expect(() => splitIntoRules(many)).toThrow(/limit is 40/);
    expect(() => splitIntoRules(`# Big\n1. ${"x".repeat(MAX_DOCUMENT_CHARACTERS)}`)).toThrow(/characters/);
    expect(() => splitIntoRules(`# Long rule\n1. ${"x".repeat(1001)}`)).toThrow(/line 2/);
  });
});
