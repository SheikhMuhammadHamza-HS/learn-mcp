/**
 * Splits a policy document into one passage per numbered rule (book lesson
 * 19.13): one rule per row, so an answer cites exactly one rule, by document
 * and line. Plain TypeScript with no Workers import: scripts/embed.ts and the
 * add_policy_document tool use the same rules.
 *
 * The format is Markdown: a "# Title" heading, then numbered rules, one per
 * line ("1. ..."). Any other line (blank, a heading, a note) is not a rule.
 * `line` is the rule's real line number in the file, counted from 1, so a
 * person can open the document and find it.
 */

export const MAX_DOCUMENT_CHARACTERS = 8000;
export const MAX_RULES = 40;
// Matches the check on policy_passages.content in migration 0009.
export const MAX_RULE_CHARACTERS = 1000;
export const DOCUMENT_ID_PATTERN = /^[a-z0-9-]{1,40}$/;

export interface Passage {
  line: number;
  content: string;
}

export interface SplitDocument {
  title: string;
  passages: Passage[];
}

/** A document that cannot be split, with a message safe to show the user. */
export class PolicyFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyFormatError";
  }
}

const RULE = /^\s*\d+\.\s+(.+?)\s*$/;
const TITLE = /^#\s+(.+?)\s*$/;

/** One passage per numbered rule, each with its line number, plus the document's title. */
export function splitIntoRules(markdown: string): SplitDocument {
  if (markdown.length > MAX_DOCUMENT_CHARACTERS) {
    throw new PolicyFormatError(
      `The document has ${markdown.length} characters; the limit is ${MAX_DOCUMENT_CHARACTERS}. Split it into smaller documents.`,
    );
  }
  let title: string | undefined;
  const passages: Passage[] = [];
  markdown.split(/\r?\n/).forEach((text, index) => {
    const heading = TITLE.exec(text);
    if (heading && title === undefined) {
      title = heading[1];
      return;
    }
    const rule = RULE.exec(text);
    if (!rule) return;
    const content = rule[1];
    if (content.length > MAX_RULE_CHARACTERS) {
      throw new PolicyFormatError(
        `The rule on line ${index + 1} has ${content.length} characters; the limit is ${MAX_RULE_CHARACTERS}.`,
      );
    }
    passages.push({ line: index + 1, content });
  });

  if (title === undefined) {
    throw new PolicyFormatError('The document needs a title on its own line, starting with "# ".');
  }
  if (title.length > 120) {
    throw new PolicyFormatError("The title is longer than 120 characters.");
  }
  if (passages.length === 0) {
    throw new PolicyFormatError('The document has no numbered rules. Write each rule on its own line, starting "1.", "2." and so on.');
  }
  if (passages.length > MAX_RULES) {
    throw new PolicyFormatError(`The document has ${passages.length} rules; the limit is ${MAX_RULES}.`);
  }
  return { title, passages };
}
