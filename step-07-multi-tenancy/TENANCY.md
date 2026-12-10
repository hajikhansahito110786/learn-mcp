# TENANCY.md: how this server keeps companies apart

Stockroom serves many small distributors on a shared plan and one large retailer that insists on its own database. This record compares the ways to keep their data apart, states what this server chose and why (including where it departs from the bootcamp's defaults), lists every place the server touches company data, and records the cross-tenant test results.

## 1. The three isolation models

| | Shared tables + row-level security (pool) | Schema per company (bridge) | Database per company (silo) |
|---|---|---|---|
| **Isolation** | Logical. Every row carries `org_id`; Postgres policies filter rows by `app.tenant_id`, set per transaction. A bug in a policy or a role with `BYPASSRLS` crosses the line | Stronger naming boundary: each company's tables live in their own schema, but they share one database, one set of roles and one `search_path` mistake away from each other | Strongest. Another company's rows are not in the database at all, so no query, policy bug or connection mix-up can return them |
| **Cost** | Lowest: one database, one Hyperdrive config, one compute | One database, but the catalog grows with every company (tables × companies) | Highest: one database (and on Neon, possibly one project and compute) per company, plus one Hyperdrive config each |
| **Migrations** | Run once | Run once per schema (800 companies, 800 runs), and every schema must stay in step | Run once per database, by script, and every database must stay in step |
| **Noisy neighbours** | One company's heavy import slows everyone; handled with per-company limits | Same compute, same problem | A company on its own compute can't slow the others (only if the compute is really separate) |
| **Backups and restore** | One backup; restoring one company means restoring rows by `org_id` | Per-schema dumps are possible but awkward | Per-company backup and point-in-time restore, natural |
| **Compliance** | Hard to promise "your data is in its own database" | Still one database | Easy to state, audit and delete ("close the company" = drop its database) |
| **Code** | One tenant helper sets the company per transaction | `search_path` per request, easy to get wrong with pooling | A tenant router picks the connection; tools stay the same |

Sources: book lessons [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/) and [19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/), and [Neon: multitenancy](https://neon.com/docs/guides/multitenancy).

## 2. The decision

- **Shared tier (most companies): shared tables with forced row-level security**, the step 6 design. The Worker connects only as `stockroom_connector` (`NOBYPASSRLS`) through Hyperdrive with query caching off, and `forTenant` sets `app.tenant_id` for one transaction.
- **Enterprise tier (the retailer): a dedicated Postgres database**, reached through its own Hyperdrive config, with the same numbered migrations and the same row-level security policies (defence in depth: the company is still set per transaction there).
- **Not chosen: schema per company.** It costs nearly as much migration work as a database per company while keeping the shared-database risks.
- **Tools never know the tier.** One tenant router (phase 4, inside `forTenant`) turns the tenant context into the right connection.

### Deviation 1: the tier lives in D1

AGENTS.md says D1 holds auth data only. This server keeps one more table there: `tenant (org_id, tier, db_binding)` in `migrations/0002_tenants.sql`.

- **Why.** The tier decides *which* business database a request goes to, so it can't live inside one of those databases without the router first asking the shared database where an enterprise company's data is. In D1 it sits beside Better Auth's `organization` and `member` tables, and one query checks membership, role and tier together on every request.
- **What it holds.** Only routing metadata about a company: its tier and the *name* of a Hyperdrive binding. No business data and no connection strings. The binding name is checked against a fixed list in code (phase 4), so a wrong row can't route a company to an arbitrary binding.
- **Cost of the deviation.** One more non-auth table in the auth database. If the tenant table ever grows into per-company business configuration, that configuration belongs in Neon (company settings, phase 3, live in Neon for this reason).

### Deviation 2: the dedicated database shares the branch's compute

The enterprise company's database is a **second database inside the same Neon branch (`step-07-branch`)**, not a separate Neon project.

- **It isolates data.** The retailer's rows are in a different Postgres database; a query on the shared database can't reach them.
- **It does not isolate compute.** Both databases run on the same Neon compute endpoint, so a heavy load on one still slows the other. A noisy neighbour is not solved by this setup, and backups and point-in-time restore are per branch, not per database.
- **For a real enterprise contract** the next step is a separate Neon project (its own compute, region, backups and deletion), which needs no code change: only a new Hyperdrive config behind the same binding.

## 3. One tenant context per request

`src/tenant.ts` resolves `TenantContext = { orgId, userId, role, tier, requestId }` once per request in `src/index.ts`, before the MCP server is created, and every handler receives it.

- **Company: only from the token.** When someone in more than one company connects, Better Auth's `postLogin` step sends them to `/select-company` after sign-in. Their choice becomes the consent's reference ID, and `customAccessTokenClaims` stamps it into every access token (and every refreshed one) as `org_id`. A token speaks for one company for its whole life; to work in another, the user disconnects and connects again. There is no switch-company tool, and no tool accepts a company or user ID (a test walks every tool's input schema to keep it so).
- **Membership and role: from D1, on every request.** The token says which company the user *chose*, not that they are *still* a member. `resolveTenant` re-reads the membership row each time, so a removed member is refused, and a demoted admin loses admin tools, on their next call, not when the token expires (book lesson 18.14).
- **Fail closed.** No `org_id` claim (for example, a token issued in step 6), an ID containing `:`, no membership, or an unknown role or tier all refuse the request with a 403 and a message saying what to do. Unknown roles are refused, not guessed.
- **Helpers every later step uses:** `tenantKey(ctx, ...parts)` for KV keys (`org:<orgId>:...`, parts may not contain `:`), `tenantObjectName(ctx)` for Durable Objects (`org:<orgId>:user:<userId>`, or `org:<orgId>` for company-wide state), and `TenantEnvelope { orgId, userId, requestId }` with `tenantEnvelopeSchema` for queue messages, Workflow params, tasks and events. A background handler parses the envelope and re-checks it with `resolveTenantFor` before acting.

### If the company picker loops once deployed

The picker page sets the active company with the organization plugin's `set-active` (stored on the session row) and resumes with `/oauth2/continue`. The server re-checks that choice before issuing a code; if it can't see a valid choice, it shows the picker again. On a deployed server that loop usually means the session cookie didn't come back with the continue request: check that `BETTER_AUTH_URL` is exactly the deployed origin (scheme and host), that the page is served from that same origin, and that the browser accepts the session cookie.

## 4. Every place the server touches company data

| Place | What it touches | How it gets the company |
|---|---|---|
| `describe_schema` | Neon catalog (no rows) | `forTenant(env, tenant)`, so every tool reaches Neon one way |
| `answer_business_question` | Neon business tables | `forTenant` + RLS, plus `org_id = $1` from the context |
| `compare_designs` | `staging.flat_sales` (shared sample data with no company) and the company's `customers` | `forTenant` + RLS for the company's rows; the staging table is read-only sample data |
| `list_orders`, `get_sales_summary`, `list_products`, `list_customers` | Neon business tables | `forTenant` + RLS, plus `org_id = $1` |
| `create_order` | Inserts into `orders` and `order_items` | `forTenant` + RLS `WITH CHECK`; the advisory lock is keyed by company |
| `list_company_members` | D1 `member` and `user` | `tenant.orgId`; admin check on `tenant.role`, read this request |
| Resources, prompts | None registered | `test/tenancy/coverage.spec.ts` fails if one is added without a cross-tenant case |
| Workers KV | Nothing yet | Company settings (phase 3) under `tenantKey(ctx, "settings")` |
| Logs | Postgres error codes only, no values | Phase 3 adds the company to log lines |
| Sign-in (D1) | Better Auth tables; a personal company is created at sign-up | The company picker at connect time; membership re-checked per request |
| Durable Objects, Queues, Workflows, tasks, events | Not used yet | `tenantObjectName` and `TenantEnvelope`, from step 11 on |

## 5. Known limits

- **`remove_member` (phase 3) is destructive but asks for no confirmation yet.** It is annotated `destructiveHint: true`; the elicitation confirmation bound to company and user comes in step 16.
- **Invitations (phase 3) require a verified email,** and this server sends no email, so nobody can verify one through the app. For testing, a person's `emailVerified` is set by hand in D1. Accepting an unverified address would let anyone who signs up with an invited address take the invitation.

## 6. Still to come in this step

- Company settings, members and invitations (phase 3), with their limits recorded above.
- The tenant router and the dedicated database (phase 4). Until then both test companies are on the shared tier; phase 4 moves one of them to the dedicated database and reruns this suite.
- Per-company single sign-on: an explanation only, no code (phase 5).

## 7. The cross-tenant suite (`test/tenancy/`)

Two test companies, `test-matrix-a` and `test-matrix-b`, written to Neon by `scripts/seed-tenancy.mjs` (owner role, `app.tenant_id` set per company, safe to rerun). Every text value starts with `MATRIX-A` or `MATRIX-B`, and only B has customer, product and order **9001**. People live only in the local test D1: Alice (A's admin), Bob (A), Carol (B's admin) and Dana (both).

| File | What it tries, as company A | Needs Neon |
|---|---|---|
| `coverage.spec.ts` | Lists the real server's tools, resources (and templates) and prompts, and fails if any has no cross-tenant case in `helpers.ts`, or a case names something that's gone | No |
| `tools.spec.ts` | Every tool: guessed IDs 9001 (order, customer, product), a hand-made cursor, B's names as search text, `create_order` with B's IDs (refused, same wording as an unknown ID, no row added for either company), every named question, every comparison, every summary grouping, the members list. Each tool also has a control that A sees its own rows | Yes |
| `tables.spec.ts` | Every table with `org_id`, found in the catalog: `select *` with no `WHERE` sees only A's rows; no company set sees nothing; update and delete aimed at B change 0 rows; moving A's rows to B and inserting with B's `org_id` are refused (42501). All rolled back | Yes |
| `context.spec.ts` | A token naming a company the user isn't in; a company that doesn't exist; a person in both companies; a company ID smuggled into tool arguments; access after removal; a demoted admin | Yes (D1 for the rest) |

Variables (both already in `.dev.vars.example`): the suite uses only **`CONNECTOR_DATABASE_URL`** (the `stockroom_connector` string, as `test/rls.spec.ts` does); the seed script uses only **`OWNER_DATABASE_URL`**. Without `CONNECTOR_DATABASE_URL` the database specs fail, they never skip. They also fail if that string logs in as any role other than `stockroom_connector`, or if the seed rows are missing.

## 8. The planted-bug check: does the suite really catch a leak?

A suite that has never failed proves little. Plant each bug by hand, run the suite, watch what happens, then undo it. Never commit a planted bug. Do these after `scripts/seed-tenancy.mjs` has run and the suite is green.

### Bug 1: remove the WHERE from a tool that has no second wall (expected: the suite FAILS)

`list_company_members` reads D1, and D1 has no row-level security, so its `WHERE` is the only thing keeping companies apart.

1. In `src/tools.ts`, in `list_company_members`, delete ` WHERE m."organizationId" = ?` from the SQL string and delete the line `.bind(tenant.orgId)`.
2. Run `npx vitest run test/tenancy/tools.spec.ts`.
3. Expected: **`list_company_members ... shows A's admin only A's people` fails**, because Alice now sees `matrix-carol` (B's admin). `test/tenant.spec.ts` "shows an admin only their own company's members" fails too.
4. Undo it: in GitHub Desktop, right-click `src/tools.ts` and choose **Discard changes…**. Run the same command again: green.

### Bug 2: remove the WHERE from a Neon tool (expected: the suite stays GREEN, and that is the point)

1. In `src/orders.ts`, in `LIST_CUSTOMERS_SQL`, replace `where c.org_id = $1` with `where $1::text is not null` (the company filter is gone; `$1` must still appear or Postgres refuses the query because it can't type an unused parameter).
2. Run `npx vitest run test/tenancy/tools.spec.ts test/tenancy/tables.spec.ts`.
3. Expected: **all pass.** Row-level security filters the query to company A even without its `WHERE`, which is exactly what `tables.spec.ts` checks for every table. Record this: the `WHERE` in Neon tools is the second guard, RLS is the wall.
4. Keep this bug in place for bug 3 if you do it; otherwise discard the change in GitHub Desktop.

### Bug 3 (optional): take down both walls on a throwaway branch (expected: the suite FAILS)

This shows the Neon cases can fail too. It changes the database, so do it **only on a throwaway Neon branch**, never on `step-07-branch` itself.

1. In the Neon console, create a child branch of `step-07-branch` named `step-07-planted-bug` (it copies the seed rows and the `stockroom_connector` role).
2. On that child branch only, in the SQL editor (as the owner): `alter table customers no force row level security; alter table customers disable row level security;`
3. In `.dev.vars`, temporarily point `CONNECTOR_DATABASE_URL` at the **child branch's** `stockroom_connector` connection string. Keep bug 2 in `src/orders.ts`.
4. Run `npx vitest run test/tenancy/tools.spec.ts test/tenancy/tables.spec.ts test/rls.spec.ts`.
5. Expected: **`list_customers ... lists only A's customers` fails** (A sees `MATRIX-B` customers, including 9001), and `tables.spec.ts` reports `public.customers` in "select * with no WHERE", "update aimed at B", "delete aimed at B" and "insert with B's org_id". `rls.spec.ts` "forces RLS ... on every public table" fails too.
6. Undo it: put the original `CONNECTOR_DATABASE_URL` back in `.dev.vars`, delete the `step-07-planted-bug` branch in the Neon console, discard the change to `src/orders.ts` in GitHub Desktop, and run `npm test`: green.

## 9. Test results

Not run yet. Record here: the date, the `npm test` summary (files and tests passed) for `test/tenant.spec.ts`, `test/rls.spec.ts` and `test/tenancy/`, and for each planted bug what failed (or, for bug 2, that nothing did).
