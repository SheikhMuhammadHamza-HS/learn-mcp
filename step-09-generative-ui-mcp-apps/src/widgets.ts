import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_BUNDLES, type WidgetName } from "./widgets/bundles.generated";

/**
 * The ui:// address of each widget. The version is in the name because hosts
 * cache a widget's HTML hard: a changed widget gets a new version (v2, v3…),
 * and the tool that points at it moves to the new address in the same change.
 */
export const WIDGET_URIS = {
  "orders-table": "ui://stockroom/orders-table-v1.html",
  "sales-chart": "ui://stockroom/sales-chart-v1.html",
  "order-form": "ui://stockroom/order-form-v1.html",
} as const satisfies Record<WidgetName, string>;

const WIDGET_TITLES: Record<keyof typeof WIDGET_URIS, string> = {
  "orders-table": "Orders table",
  "sales-chart": "Sales chart",
  "order-form": "Order form",
};

// What each screen is for, in the same words as its tool's description, so a
// host or model that reads resource descriptions gets the same picture.
const WIDGET_DESCRIPTIONS: Record<keyof typeof WIDGET_URIS, string> = {
  "orders-table": "A table of individual orders (number, date, customer, total) with Load more. Shown by list_orders.",
  "sales-chart": "A bar chart of sales totals by month, product or customer, with grouping buttons. Shown by get_sales_summary.",
  "order-form": "A form to pick a customer, products and quantities and create an order. Shown by open_order_form.",
};

/**
 * Registers every widget as a ui:// resource, served with the MCP Apps mime
 * type so the host renders it in a sandboxed frame rather than showing its
 * source. The HTML holds no data at all, only the page, so it is the same for
 * every company; each company's rows reach the widget only through its own
 * tool results, which the server scopes to the caller.
 */
export function registerWidgets(server: McpServer): void {
  for (const name of Object.keys(WIDGET_URIS) as Array<keyof typeof WIDGET_URIS>) {
    const uri = WIDGET_URIS[name];
    registerAppResource(
      server,
      WIDGET_TITLES[name],
      uri,
      { description: WIDGET_DESCRIPTIONS[name] },
      async () => ({
        contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_BUNDLES[name] }],
      }),
    );
  }
}
