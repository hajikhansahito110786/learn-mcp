// The MCP Apps widgets this server offers, as ui:// resources (step 9).
//
// Each widget is one self-contained HTML file built by scripts/build-widgets.ts from widgets/
// (React and the ext-apps runtime inlined, no outside scripts). The Worker imports the built file
// as text (Wrangler's default rule for *.html), so `npm run build:widgets` must run first; the
// dev, test and deploy scripts do that.
//
// Security notes:
// - The HTML is the same for every company and user. Data reaches a widget only as the result of
//   a tool call that the server checked as the signed-in user (test/widgets.spec.ts).
// - No resource declares csp domains, so the host's default (block every network origin) holds:
//   a widget can't call anything except through the host (test/architecture.spec.ts).
// - The version in each URI changes when the widget changes, because hosts cache templates by URI.
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import ordersTableHtml from "../dist/widgets/orders-table.html";
import salesChartHtml from "../dist/widgets/sales-chart.html";
import orderFormHtml from "../dist/widgets/order-form.html";

type Widget = { uri: string; name: string; description: string; html: string };

export const WIDGETS = {
  ordersTable: {
    uri: "ui://stockroom/orders-table.v1.html",
    name: "Orders table",
    description: "Interactive table of the signed-in company's individual orders, with Load more. Shown with list_orders.",
    html: ordersTableHtml,
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.v1.html",
    name: "Sales chart",
    description: "Bar chart of the signed-in company's orders, units or revenue by month, product or customer, with a table view. Shown with get_sales_summary.",
    html: salesChartHtml,
  },
  orderForm: {
    uri: "ui://stockroom/order-form.v1.html",
    name: "Order form",
    description: "Form in which the user chooses a customer, products and quantities and places the order themselves. Shown with open_order_form; nothing is ordered until they press Place order.",
    html: orderFormHtml,
  },
} as const satisfies Record<string, Widget>;

export function registerWidgets(server: McpServer) {
  for (const w of Object.values(WIDGETS)) {
    registerAppResource(server, w.name, w.uri, { description: w.description }, async () => ({
      contents: [{ uri: w.uri, mimeType: RESOURCE_MIME_TYPE, text: w.html }],
    }));
  }
}
