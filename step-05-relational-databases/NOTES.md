# Step 05 notes

Live server: https://learn-mcp-step-05.bootcamp-mcp-pk.workers.dev/mcp

## What I built
- Copied step 04 into step-05-relational-databases and renamed everything to learn-mcp-step-05. compatibility_date is the day I created the step (2026-12-07), and there is no nodejs_compat flag (AGENTS.md says Node.js compatibility is on by default from 2026-08-04).
- Own resources: D1 learn-mcp-step-05-auth for sign-in (the same 15 Better Auth tables, applied by hand in the D1 Console) and a Neon project learn-mcp with its own branch for this step. The Neon branch is called step-05-branch (not step-05) to avoid confusing it with the folder. The KV notes binding is gone, because Neon replaces the notes.
- The Neon connection string is a Wrangler secret (DATABASE_URL) and lives in .dev.vars for local runs. BETTER_AUTH_SECRET is a new secret for this step. Neither is in the repo.
- Numbered migrations in db/migrations, applied by scripts/migrate.mjs, which records each file in schema_migrations and runs each one in a transaction:
  - 001 a flat staging.flat_sales spreadsheet (303 made-up order lines) with problems planted on purpose
  - 002 first normal form (one value per cell, 306 lines)
  - 003 second normal form (orders, products, order_items split)
  - 004 third normal form: customers, categories, products, orders, order_items, each with org_id in its key and in every foreign key, plus NOT NULL, CHECK and UNIQUE constraints. unit_price on order_items is a copy on purpose.
  - 005 loads the sample data into a demo company
- scripts/anomalies.mjs showed the three anomalies on the flat table: update (Karachi Foods in two cities, 15 lines each), insert (a product cannot exist without an order) and delete (removing a customer's last order erased the customer; rolled back afterwards).
- Three read-only tools with fixed SQL (src/sales.ts, src/tools.ts): describe_schema, answer_business_question (ten named questions) and compare_designs. The company comes from the signed-in token, never from a tool input. list_company_members from step 04 stays.
- scripts/seed.mjs copies the demo company into my own company so my account sees sales data.

## Tests and checks
- tsc passes. test/auth.spec.ts (4 tests) passes. These are the step 04 tests (401 without a token, metadata, login and consent pages, 404). I have not written tests for the new tools yet.
- The local test runner first failed because the installed workerd supported dates only up to 2026-12-04. I updated wrangler and the vitest plugin and allowed the new workerd in allowScripts, and the tests then passed.
- Live checks: Claude ran all three tools (it explained the schema, listed the top 5 customers, and compare_designs showed Karachi Foods with 2 cities in the flat sheet and none in the normalized tables).

## Tenant isolation
- Every business row carries org_id, and every key and foreign key includes it.
- A second ChatGPT account (a different email, in a private window) is a different user in a different company. Asked for its top customers it got an empty result, while my account sees 939,120 in sales. D1 shows two users and two organizations.
- Not done yet: forced row-level security in the database (step 6), and an automated cross-tenant test suite.

## Not done yet
- Tests for the three new tools and for the isolation above.
- The history and audit table I want to add later (a table that keeps old values and who changed what).
- Defence video for step 4.

## Lessons
- A browser that is already signed in skips the sign-in page, and ChatGPT keeps its own token too. To test a second account, delete the connector, use a private window and a different email.
- A local rule in .git/info/exclude hides all *.sql files, so migrations need git add -f.
- Check the cgroup line (run-....service) before heavy commands.

## Reflection (my own words)
- What I learned: in step 5 we enhanced our working from small kv storages to neon postgressql  every admin gets its login token maintains its own related data can not go to see other admin or company data now we use sql to fetch different way data from our own data so now our app works as saas app we can rent or facilitate many company and maintening database of different componies easy to handle and cheep for them as resources are same but data different thier own with fool proof security layer strong token
- What was hard and how I got past it:
- What I will learn next on my own:
