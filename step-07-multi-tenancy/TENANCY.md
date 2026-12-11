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
| `list_company_members` (admin) | D1 `member` and `user` | `listMembers` in `src/company.ts`: `WHERE organizationId = tenant.orgId`; admin check on `tenant.role`, read this request |
| `list_my_companies` | D1 `member` and `organization` | `WHERE userId = tenant.userId`: the caller's own memberships only, the token's company marked `current`. No IDs returned |
| `get_company_settings` | KV `org:<orgId>:settings`, then Neon `company_settings` | `tenantKey(tenant, "settings")`; on a miss `forTenant` + RLS + `org_id = $1`. A KV entry also stores its `orgId`, and one that doesn't match the context is ignored |
| `update_company_settings` (admin) | Neon `company_settings`, then deletes KV `org:<orgId>:settings` | `forTenant` + RLS `WITH CHECK`; the KV delete runs only after the commit, on the caller's own key |
| `invite_member` (admin) | D1 `invitation` (and reads `member` to refuse existing members) | `organizationId = tenant.orgId`, `inviterId = tenant.userId`. The "already a member" check looks only inside the caller's company |
| `remove_member` (admin, destructive) | Deletes one D1 `member` row | The target is found by email among `tenant.orgId`'s members only; one guarded `DELETE` refuses the last admin |
| `/accept-invitation` page | D1 `invitation`, inserts one `member` row | No tenant context yet: scoped to the signed-in session's user and the invitation (same email, verified, pending, unexpired) |
| Resources, prompts | None registered | `test/tenancy/coverage.spec.ts` fails if one is added without a cross-tenant case |
| Workers KV (`TENANT_KV`) | Company settings cache, 5-minute TTL | Every key built with `tenantKey`: `org:<orgId>:...` |
| Logs | Codes and counts only: no emails, names, settings values or parameters | Every line written while serving a company starts `org:<orgId> req:<requestId>` (`tenantLog` in `src/tenant.ts`) |
| Sign-in (D1) | Better Auth tables; a personal company is created at sign-up | The company picker at connect time; membership re-checked per request. The organization plugin's own create, invite, accept, remove and role endpoints are switched off (`DISABLED_ORGANIZATION_PATHS` in `src/auth.ts`), so membership changes only through the tools and the acceptance page |
| Durable Objects, Queues, Workflows, tasks, events | Not used yet | `tenantObjectName` and `TenantEnvelope`, from step 11 on |

## 5. Known limits

- **`remove_member` is destructive but asks for no confirmation yet.** It is annotated `destructiveHint: true`, and its description tells the model to confirm the exact person with the user first, but nothing on the server enforces that. The elicitation confirmation (a sealed `requestState` bound to company, user, tool, arguments and an expiry, with a two-call fallback) arrives in **step 16**. Until then a model that skips the confirmation can remove a member in one call. What limits the damage today: admins only, one person per call, never the last admin, and the person can be invited back.
- **The server sends no email for invitations.** `invite_member` records a pending invitation in D1 and returns an acceptance link (`/accept-invitation?id=...`); the admin has to pass that link on themselves (chat, email from their own account). Nothing is sent to the invitee, and the tool says so in its result.
- **Accepting needs a verified email, and this server can't verify one either.** The acceptance page (`acceptInvitation` in `src/company.ts`) refuses unless the signed-in person's email equals the invited address **and** `emailVerified` is true. Accepting an unverified address would let anyone who signs up with an invited address, without owning it, take the invitation. Because no verification email is sent, nobody can verify an address through the app today: for testing, set `emailVerified` to 1 for that user by hand in D1. Real verification (an email provider) is a later step's work.
- **The settings cache can be stale for up to a minute in another region.** An update deletes the company's KV entry after the Neon commit, but a KV delete can take up to 60 seconds to reach other Cloudflare locations, and entries expire after 5 minutes at most. Neon is always right; a read served from another location's cache may briefly show the old values. Not a cross-company risk: every key carries the company.
- **`update_company_settings` is annotated not destructive** (`destructiveHint: false`, `idempotentHint: true`): it overwrites only the company's own three settings and returns the previous values, so one more call undoes it. A judgment call, recorded so a reviewer can disagree.

## 6. Still to come in this step

- The tenant router and the dedicated database (phase 4). Until then both test companies are on the shared tier; phase 4 moves one of them to the dedicated database and reruns this suite.
- Per-company single sign-on: an explanation only, no code (phase 5).

## 7. The cross-tenant suite (`test/tenancy/`)

Two test companies, `test-matrix-a` and `test-matrix-b`, written to Neon by `scripts/seed-tenancy.mjs` (owner role, `app.tenant_id` set per company, safe to rerun). Every text value starts with `MATRIX-A` or `MATRIX-B`, and only B has customer, product and order **9001**. Each company also has a `company_settings` row (migration 008): A is PKR, month 7, threshold 1000; B is EUR, month 4, threshold **9001**, so B's settings are spotted by value. People live only in the local test D1: Alice (A's admin), Bob (A), Carol (B's admin) and Dana (both). The settings cache is the local KV simulator.

| File | What it tries, as company A | Needs Neon |
|---|---|---|
| `coverage.spec.ts` | Lists the real server's tools, resources (and templates) and prompts, and fails if any has no cross-tenant case in `helpers.ts`, or a case names something that's gone | No |
| `tools.spec.ts` | Every tool: guessed IDs 9001 (order, customer, product), a hand-made cursor, B's names as search text, `create_order` with B's IDs (refused, same wording as an unknown ID, no row added for either company), every named question, every comparison, every summary grouping, the members list. Phase 3: `list_my_companies` (Alice sees only A; Dana sees both with only A current); `get_company_settings` (A's values, never B's, even with B's KV entry present or B's values planted under A's key); `update_company_settings` (**A's change leaves B's KV entry byte for byte and B's row unchanged**, clears only A's entry; smuggled company arguments; members get 403); `invite_member` (inviting Carol records an invitation in A only and doesn't make her a member; "already a member" only for A's people; members get 403); `remove_member` (Carol can't be removed and gets the same answer as an unknown email; removing Dana leaves her in B; the last admin stays; members get 403). Each tool also has a control that A sees its own rows | Yes |
| `tables.spec.ts` | Every table with `org_id`, found in the catalog: `select *` with no `WHERE` sees only A's rows; no company set sees nothing; update and delete aimed at B change 0 rows; moving A's rows to B and inserting with B's `org_id` are refused (42501). All rolled back | Yes |
| `context.spec.ts` | A token naming a company the user isn't in; a company that doesn't exist; a person in both companies; a company ID smuggled into tool arguments; access after removal; a demoted admin | Yes (D1 for the rest) |
| `../company.spec.ts` | Accepting an invitation: only a verified, matching email joins, and only the inviting company; someone else's invitation answers like an unknown one; expired and cancelled refused; accepting twice adds one membership. The `/accept-invitation` route: other-site requests 403, no session 401, end to end refused until verified. The organization plugin's own membership endpoints all answer 404 | No |

`test/tenant.spec.ts` "has no tool whose input names a company or user" walks every tool's input schema and refuses any property such as `orgId`, `userId`, `memberId`, `orgSlug`, `companyName` or `inviterId` (it also checks the pattern still catches those). A person is named only by `email`, looked up among the caller's company.

Variables (both already in `.dev.vars.example`): the suite uses only **`CONNECTOR_DATABASE_URL`** (the `stockroom_connector` string, as `test/rls.spec.ts` does); the seed script uses only **`OWNER_DATABASE_URL`**. Without `CONNECTOR_DATABASE_URL` the database specs fail, they never skip. They also fail if that string logs in as any role other than `stockroom_connector`, or if the seed rows are missing.

## 8. The planted-bug check: does the suite really catch a leak?

A suite that has never failed proves little. Plant each bug by hand, run the suite, watch what happens, then undo it. Never commit a planted bug. Do these after `scripts/seed-tenancy.mjs` has run and the suite is green.

### Bug 1: remove the WHERE from a tool that has no second wall (expected: the suite FAILS)

`list_company_members` reads D1, and D1 has no row-level security, so its `WHERE` is the only thing keeping companies apart.

1. In `src/company.ts`, in `listMembers` (the query behind `list_company_members`; before phase 3 it sat in `src/tools.ts`), delete ` WHERE m."organizationId" = ?` from the SQL string and delete the line `.bind(tenant.orgId)`.
2. Run `npx vitest run test/tenancy/tools.spec.ts test/tenant.spec.ts`.
3. Expected: **`list_company_members ... shows A's admin only A's people` fails**, because Alice now sees `matrix-carol` (B's admin). `test/tenant.spec.ts` "shows an admin only their own company's members" fails too.
4. Undo it: in GitHub Desktop, right-click `src/company.ts` and choose **Discard changes…**. Run the same command again: green.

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

### Planted bugs (run at the end of phase 2, recorded 2026-12-10)

| Bug | Run? | Result |
|---|---|---|
| 1. `WHERE` removed from `list_company_members` (then in `src/tools.ts`) | Yes | **The suite caught it.** 2 tests failed, both in `test/tenant.spec.ts`: "shows an admin only their own company's members" and "ignores a company ID smuggled into tool arguments" (Alice saw `carol`, B's admin). After undoing the change the suite passed again: **22 of 22**. |
| 2. `WHERE` removed from a Neon tool (`list_customers`) | No | Not run. Expected result (suite stays green because RLS is the wall) is still unproven. |
| 3. Both walls down on a throwaway Neon branch | No | Skipped on purpose, to avoid changing a database. |

Note on bug 1: the expected failure in `test/tenancy/tools.spec.ts` ("shows A's admin only A's people") is not in the recorded result, which counts only `test/tenant.spec.ts`. Rerun bug 1 with both files (section 8, step 2) to confirm the cross-tenant suite catches it too, now that the query lives in `src/company.ts`.

### Phase 3 run

Not run yet. Record here: the date and the `npm test` summary (files and tests passed), including `test/company.spec.ts` and the new cases in `test/tenancy/tools.spec.ts`, after `npm run migrate` (008) and the seed script.
