import { describe, expect, it } from "vitest";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_URIS } from "../src/widgets";
import { callTool, createSecondTestAccount, listResources, listTools, readResource } from "./helpers";

const ORDERS_TABLE = WIDGET_URIS["orders-table"];

function htmlOf(result: Awaited<ReturnType<typeof readResource>>): string {
  const first = result.contents[0];
  if (!first || !("text" in first)) throw new Error("The widget resource returned no text.");
  return first.text;
}

describe("OrdersTable widget", () => {
  it("is listed as a ui:// resource with the MCP Apps mime type", async () => {
    const { resources } = await listResources();
    const widget = resources.find((r) => r.uri === ORDERS_TABLE);
    expect(widget).toBeDefined();
    expect(widget?.mimeType).toBe(RESOURCE_MIME_TYPE);
  });

  it("serves one self-contained HTML page, the same for every company", async () => {
    const other = await createSecondTestAccount();
    const mine = await readResource(ORDERS_TABLE);
    const theirs = await readResource(ORDERS_TABLE, other.token);

    expect(mine.contents[0]?.mimeType).toBe(RESOURCE_MIME_TYPE);
    const html = htmlOf(mine);
    expect(html.startsWith("<!doctype html>")).toBe(true);
    // Nothing loaded from outside the page: the iframe would block it.
    expect(html).not.toMatch(/<(script|link)\b[^>]*\b(src|href)\s*=\s*["'](?!data:)/i);
    // The page holds no data, so two companies get exactly the same HTML.
    expect(htmlOf(theirs)).toBe(html);
  });

  it("is linked to list_orders through _meta.ui.resourceUri", async () => {
    const { tools } = await listTools();
    const listOrders = tools.find((t) => t.name === "list_orders");
    const ui = (listOrders?._meta as { ui?: { resourceUri?: string } } | undefined)?.ui;
    expect(ui?.resourceUri).toBe(ORDERS_TABLE);
  });

  it("list_orders still returns a text summary and structured rows for hosts without widgets", async () => {
    const result = await callTool("list_orders", { limit: 5 });
    expect(result.isError).toBeFalsy();
    const text = (result.content as Array<{ type: string; text: string }>)[0];
    expect(text?.type).toBe("text");
    expect(text?.text.length).toBeGreaterThan(0);
    const page = result.structuredContent as { orders: unknown[]; nextCursor: string | null };
    expect(Array.isArray(page.orders)).toBe(true);
  });
});
