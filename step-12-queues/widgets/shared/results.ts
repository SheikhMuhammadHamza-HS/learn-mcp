/** The text of a failed tool result, for an error line in a widget. */
export function errorText(
  result: { content?: Array<{ type: string; text?: string }> },
  fallback = "Something went wrong.",
): string {
  const text = result.content?.find((part) => part.type === "text")?.text;
  return text && text.length > 0 ? text : fallback;
}

/** A plain object, or undefined: tool results are checked, not trusted. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
