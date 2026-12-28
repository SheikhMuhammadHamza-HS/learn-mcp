import { describe, expect, it } from "vitest";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_URIS } from "../src/widgets";
import { callTool, createSecondTestAccount, listResources, listTools, readResource } from "./helpers";

// Which tool shows which widget. A new widget must be added here too.
const LINKS = {
  list_orders: WIDGET_URIS["orders-table"],
  get_sales_summary: WIDGET_URIS["sales-chart"],
  open_order_form: WIDGET_URIS["order-form"],
} as const;

function htmlOf(result: Awaited<ReturnType<typeof readResource>>): string {
  const first = result.contents[0];
  if (!first || !("text" in first)) throw new Error("The widget resource returned no text.");
  return first.text;
}

function textOf(result: Awaited<ReturnType<typeof callTool>>): string {
  const part = (result.content as Array<{ type: string; text?: string }>)[0];
  expect(part?.type).toBe("text");
  return part?.text ?? "";
}

describe("widgets", () => {
  it("every widget is listed as a ui:// resource with the MCP Apps mime type", async () => {
    const { resources } = await listResources();
    for (const uri of Object.values(WIDGET_URIS)) {
      const widget = resources.find((r) => r.uri === uri);
      expect(widget, uri).toBeDefined();
      expect(widget?.mimeType, uri).toBe(RESOURCE_MIME_TYPE);
    }
  });

  it("every widget is one self-contained HTML page, the same for every company", async () => {
    const other = await createSecondTestAccount();
    for (const uri of Object.values(WIDGET_URIS)) {
      const mine = await readResource(uri);
      const theirs = await readResource(uri, other.token);
      expect(mine.contents[0]?.mimeType, uri).toBe(RESOURCE_MIME_TYPE);
      const html = htmlOf(mine);
      expect(html.startsWith("<!doctype html>"), uri).toBe(true);
      // Nothing loaded from outside the page: the iframe would block it.
      expect(html, uri).not.toMatch(/<(script|link)\b[^>]*\b(src|href)\s*=\s*["'](?!data:)/i);
      // The page holds no data, so two companies get exactly the same HTML.
      expect(htmlOf(theirs), uri).toBe(html);
    }
  });

  it("each widget is linked to its tool through _meta.ui.resourceUri", async () => {
    const { tools } = await listTools();
    for (const [name, uri] of Object.entries(LINKS)) {
      const tool = tools.find((t) => t.name === name);
      const ui = (tool?._meta as { ui?: { resourceUri?: string } } | undefined)?.ui;
      expect(ui?.resourceUri, name).toBe(uri);
    }
  });

  it("create_order, which the form calls back, shows no widget of its own", async () => {
    const { tools } = await listTools();
    const createOrder = tools.find((t) => t.name === "create_order");
    expect((createOrder?._meta as { ui?: unknown } | undefined)?.ui).toBeUndefined();
  });

  it("every linked tool still returns a text summary and structured data for hosts without widgets", async () => {
    const orders = await callTool("list_orders", { limit: 5 });
    expect(orders.isError).toBeFalsy();
    expect(textOf(orders).length).toBeGreaterThan(0);
    expect(Array.isArray((orders.structuredContent as { orders: unknown[] }).orders)).toBe(true);

    const summary = await callTool("get_sales_summary", { groupBy: "month" });
    expect(summary.isError).toBeFalsy();
    expect(textOf(summary).length).toBeGreaterThan(0);
    expect(Array.isArray((summary.structuredContent as { rows: unknown[] }).rows)).toBe(true);

    const form = await callTool("open_order_form", {});
    expect(form.isError).toBeFalsy();
    expect(textOf(form)).toContain("Nothing is created until the user submits it.");
    const options = form.structuredContent as { customers: unknown[]; products: unknown[]; customersCapped: boolean };
    expect(Array.isArray(options.customers)).toBe(true);
    expect(Array.isArray(options.products)).toBe(true);
    expect(typeof options.customersCapped).toBe("boolean");
  });
});
