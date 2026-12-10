# Step 06 notes

Live server: https://learn-mcp-step-06.bootcamp-mcp-pk.workers.dev/mcp

## What I built
- Copied step 05 into step-06-neon-production and renamed everything to learn-mcp-step-06. compatibility_date is the day I created the step (2026-12-09), and there is no nodejs_compat flag.
- Own resources: D1 learn-mcp-step-06-auth for sign-in (the same 15 Better Auth tables, applied by hand in the D1 Console) and a Hyperdrive config learn-mcp-step-06, created by hand in the Cloudflare dashboard with query caching switched off. A cache keyed on query text cannot see the company setting, so it could hand one company another company's rows.
- Neon: the deployed server uses the branch step-06-dev. The README wants a separate production branch (step-06-branch exists but is not used). I used the dev branch because of the deadline.
- Migration 006 creates the connector role stockroom_connector with LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT. It can read and write the five business tables and read staging.flat_sales, and nothing else. It has no TRUNCATE and cannot create objects. The password is not in git: scripts/set-connector-password.mjs makes a random one, sets it and writes it to a git-ignored .dev.vars.
- Migration 007 enables and forces row-level security on customers, categories, products, orders and order_items, with USING and WITH CHECK on org_id = nullif(current_setting('app.tenant_id', true), ''), plus CHECK (org_id <> ''). I used nullif because on a pooled connection the setting can come back as an empty string instead of null after an earlier transaction. This differs slightly from the policy text in the README.
- On Neon the default owner role neondb_owner has BYPASSRLS (I checked pg_roles), so forced row-level security does not bind the owner. The real boundary is the connector role, which has NOBYPASSRLS. The Worker connects only as the connector, through Hyperdrive, and holds no connection string.
- src/tenant.ts: forTenant opens a transaction, runs set_config('app.tenant_id', $1, true) with the company from the verified token (read from the D1 membership table on every request), runs the tool's queries and commits. Every tool that reads Neon uses it.
- Tools: list_orders (filters and keyset paging), get_sales_summary (by month, product or customer), create_order (validated, one transaction, price copied from list_price), list_products and list_customers (so the model can find ids), plus describe_schema, answer_business_question, compare_designs and list_company_members from earlier steps.

## Who did what
- Claude Code (manual permission mode, with deny rules for reading .dev.vars, git commit, push and tag, and wrangler deploy and secret) wrote the SQL migrations, the tests and the tool code in rounds, and I read the SQL and the plan before running anything.
- I ran every command that touches a database or a secret, created the Neon branch, the D1 database and the Hyperdrive config by hand, and did the deploy. Secrets live outside the project folder in a private folder. I copy a file in for one command and remove it after, and Claude Code never runs while a real .dev.vars is in the folder.

## Tests and checks
- tsc passes (exit code 0).
- 8 tests pass: the 4 step 04 sign-in tests and 4 new tests in test/rls.spec.ts, which connect as the connector role and check: no BYPASSRLS, forced RLS with a policy on every public table that has org_id, no TRUNCATE for the connector or the owner, and no SECURITY DEFINER function or view that skips policies. These tests fail, not skip, when the database variable is missing (I checked).
- The vitest run still exits with code 1 because of 5 unhandled errors from the driver (TypeError: This socket has been closed, from pg-cloudflare). The 8 tests themselves pass. I did not fix this in the test file.

## Live tests
- Claude, signed in as company A, listed all 8 customers with revenue (1,214,070 over 123 orders). ChatGPT, signed in as company B, got no rows for the same question, and empty lists for list_products and list_orders.
- In Claude I asked for an order for Karachi Foods with 2 units of the first product. Claude asked me to confirm, and create_order saved order 124 (2 x Basmati Rice 5kg at 1,850, total 3,700). The next order id is max+1 under an advisory lock, and the price comes from list_price inside the insert.
- Orders 121 to 123 do not follow the dates because they are the three multi-product rows I planted in step 05 and split in the 1NF migration. They are not back-dated by mistake.

## Not done yet
- The data-matrix test (every table and every tool as another company) and the planted-bugs check from the README. The new tools are not covered by test/rls.spec.ts yet.
- A separate production Neon branch for the deployed server (I used step-06-dev).
- The history and audit table I want to add later.
- Defence videos for step 4 and later steps.

## Lessons
- A new Neon branch starts as a copy of its parent, so its roles and passwords start the same. Pasting a connection string into a chat by mistake means resetting that password.
- Never run a coding agent in a folder that holds a real secrets file. I copy the file in for one command, and remove it right after.
- Check the cgroup line (run-....service) before heavy commands.

## Reflection (my own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
