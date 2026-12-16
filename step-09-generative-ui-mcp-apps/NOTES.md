https://learn-mcp-step-09.bootcamp-mcp-pk.workers.dev/mcp

# Step 09: Generative UI with MCP Apps

- Live server: https://learn-mcp-step-09.bootcamp-mcp-pk.workers.dev/mcp
- Widgets: OrdersTable (list_orders), SalesChart (get_sales_summary), OrderForm (new read-only open_order_form; the user presses Place order, which calls create_order through the host).
- Standard @modelcontextprotocol/ext-apps only, nothing Claude- or ChatGPT-specific.
- Tests: 338/338 passing (18 files). Worker size 1.35 MB gzip of the 3 MB free limit.
- Security: the widget never holds a token; clicks go through the host as the signed-in user and the server checks every call. Another company's IDs and a removed member are refused (tested).

| Test | Claude | ChatGPT |
|---|---|---|
| "Show me my last 10 orders" (table) | pass | pass |
| "Chart my revenue by month" (chart) | pass | pass |
| "I need to place an order" (form; model does not order itself) | pass | pass |
| Order placed from the form | pass (#124) | pass (#124, own company) |
| "Did that order go through?" (no duplicate) | pass | pass |

Screenshots: step09-claude-table.png, step09-claude-chart.png, step09-claude-placed-order.png, step09-claude-list-of-placed-order.png, step-09-chatgpt-chart.png, step-09-chatgpt-all-order-table.png, step-09-add-new-order-through-form.png, step-09-chatgpt-added-new-order.png

Known limits: ChatGPT wrote its own summary text (in PKR) around the same widget; a chart for one customer shows it only if it is in the top 24; product descriptions are still short.

## Reflection
What I learned:
Sir, this was amazing experience where  we created widget of each company , in ist question we asked claude and chatgpt having different emails web browser show thier company's data as step09-claude-table.png,    step09-claude-chart.png    and more snapshot which describe how both ai tools retived data of thier companied showed chats withbuttons for required categories , for adding new order showed lovely forms easy to use or call user friendly and also we checked new date incorporated in it nicely so great tools lovely learning skills
What was hard and how I got past it:
the empty new companies (fixed by seeding)   and deploy error "Worker does not exist" (fixed by deploying again
What I will learn next on my own:
will add products pictures and save database backup on my vps as safeside and will try integration of clawcode throught whatsup communication instruction
