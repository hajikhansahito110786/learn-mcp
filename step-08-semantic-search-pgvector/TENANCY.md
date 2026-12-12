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
- **Enterprise customers (the retailer): the dedicated tier, a dedicated Postgres database** (`stockroom_dedicated`), reached through its own Hyperdrive config (`HYPERDRIVE_DEDICATED`, query caching off), with the same numbered migrations, the same `stockroom_connector` role and grants, and the same forced row-level security policies (defence in depth: the company is still set per transaction there).
- **Not chosen: schema per company.** It costs nearly as much migration work as a database per company while keeping the shared-database risks.
- **Tools never know the tier.** One tenant router (`databaseFor`, called only by `forTenant`, section 3a) turns the tenant context into the right connection.

### Deviation 1: the tier lives in D1

AGENTS.md says D1 holds auth data only. This server keeps one more table there: `tenant (org_id, tier)`, created in `migrations/0002_tenants.sql` and rebuilt in `migrations/0003_tenant_tiers.sql`.

- **Why.** The tier decides *which* business database a request goes to, so it can't live inside one of those databases without the router first asking the shared database where a dedicated company's data is. In D1 it sits beside Better Auth's `organization` and `member` tables, and one query checks membership, role and tier together on every request.
- **What it holds.** Only routing metadata about a company: `tier` is `shared` or `dedicated` (a CHECK constraint, no default). No business data, no connection strings and, since 0003, no binding name: 0002's `db_binding` column only repeated the tier, so the binding now comes from a fixed map in code, and no row can name an arbitrary binding.
- **Every company has a row.** A company without one is refused (section 3). 0003 gave every existing company a `shared` row, and sign-up (`src/auth.ts`) inserts one with each new personal company. 0003 also renamed the old `enterprise` tier to `dedicated`.
- **Cost of the deviation.** One more non-auth table in the auth database. If the tenant table ever grows into per-company business configuration, that configuration belongs in Neon (company settings, phase 3, live in Neon for this reason).

### Deviation 2: the dedicated database shares the branch's compute

The dedicated company's database, `stockroom_dedicated`, is a **second database inside the same Neon branch (`step-08-branch`)**, not a separate Neon project. **It isolates data, not compute.**

- **It isolates data.** The retailer's rows are in a different Postgres database; no query on the shared database, with or without a `WHERE`, policy bug or wrong `app.tenant_id`, can return them. `test/tenancy/dedicated.spec.ts` checks both directions.
- **It does not isolate compute.** Both databases run on the same Neon compute endpoint, so a heavy load on one still slows the other. A noisy neighbour is not solved by this setup.
- **It does not separate backups.** Backups and point-in-time restore are per branch, so restoring one database's history restores both.
- **It shares the connector role.** Postgres roles belong to the branch, not to one database: `stockroom_connector` has the same password in both, and migration 006 grants it CONNECT on both. What keeps a company in its own database is the Hyperdrive config the router picks, not the role. A leaked connector password reaches both databases, though row-level security still binds it in each.
- **For a real enterprise contract** the next step is a separate Neon project (its own compute, region, backups, roles and deletion), which needs no code change: only a new Hyperdrive config behind the same binding and a new owner string for `npm run migrate`.

## 3. One tenant context per request

`src/tenant.ts` resolves `TenantContext = { orgId, userId, role, tier, requestId }` once per request in `src/index.ts`, before the MCP server is created, and every handler receives it.

- **Company: only from the token.** When someone in more than one company connects, Better Auth's `postLogin` step sends them to `/select-company` after sign-in. Their choice becomes the consent's reference ID, and `customAccessTokenClaims` stamps it into every access token (and every refreshed one) as `org_id`. A token speaks for one company for its whole life; to work in another, the user disconnects and connects again. There is no switch-company tool, and no tool accepts a company or user ID (a test walks every tool's input schema to keep it so).
- **Membership and role: from D1, on every request.** The token says which company the user *chose*, not that they are *still* a member. `resolveTenant` re-reads the membership row each time, so a removed member is refused, and a demoted admin loses admin tools, on their next call, not when the token expires (book lesson 18.14).
- **Fail closed.** No `org_id` claim (for example, a token issued in step 6), an ID containing `:`, no membership, an unknown role, or a **missing or unknown tier** all refuse the request with a 403 and a message saying what to do. Unknown roles and tiers are refused, not guessed: a company with no tenant row is never assumed to be shared.
- **Helpers every later step uses:** `tenantKey(ctx, ...parts)` for KV keys (`org:<orgId>:...`, parts may not contain `:`), `tenantObjectName(ctx)` for Durable Objects (`org:<orgId>:user:<userId>`, or `org:<orgId>` for company-wide state), and `TenantEnvelope { orgId, userId, requestId }` with `tenantEnvelopeSchema` for queue messages, Workflow params, tasks and events. A background handler parses the envelope and re-checks it with `resolveTenantFor` before acting.

## 3a. The tenant router: shared and dedicated databases

`databaseFor(env, tenant)` in `src/tenant.ts` is the one place that turns a tier into a database, and `forTenant` (the only way tools reach Neon) calls it on every transaction.

| Tier | Who | Binding | Database |
|---|---|---|---|
| `shared` | Most companies (every new company starts here) | `HYPERDRIVE` | The branch's shared database, companies kept apart by forced row-level security |
| `dedicated` | Enterprise customers who need their own database | `HYPERDRIVE_DEDICATED` | `stockroom_dedicated`, same branch, same migrations, roles and policies |

- **Fixed map, no fallback.** The map `DATABASE_BY_TIER` is in code. An unknown tier, or a binding that is missing or has an empty connection string, throws before any connection is opened. A dedicated company is never sent to the shared database "for now".
- **Tools don't choose.** No file in `src/` except `tenant.ts` names a Hyperdrive binding, opens a Postgres connection or reads a connection string: `test/architecture.spec.ts` fails if one does.
- **Defence in depth.** In both databases the Worker connects as `stockroom_connector` (`NOBYPASSRLS`), and `forTenant` sets `app.tenant_id` per transaction. If a bug ever routed company A to the dedicated database, A would see nothing there, and would not be able to write rows under company D.
- **You can see the route.** Each transaction logs `org:<orgId> req:<requestId> db route: <tier> (<binding>)`: the binding name, never the connection string. On the deployed server, `npx wrangler tail` shows which database each company's calls reached.
- **Migrations run everywhere.** `npm run migrate` (`scripts/migrate-all.ts`) applies `db/migrations` to every tenant database in one run. It reads the owner connection strings only from `OWNER_DATABASE_URL` and `OWNER_DATABASE_URL_DEDICATED`, and never prints them. It checks that the dedicated string reaches `stockroom_dedicated` and that no two strings reach the same database, and it fails if the databases end with different applied migrations.
- **Changing a company's tier is a data move, not a flag.** Setting `tier = 'dedicated'` alone would show the company an empty database, because its rows are still in the shared one. Moving a company means copying its rows (as the owner), checking the copy, switching the tier in D1, and then deleting the rows from the old database. No tool does this.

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
| `search_sales_policy` (step 8) | Neon `policy_passages` and `policy_documents`; Workers AI for the question | The question is embedded first (no company data leaves for the model, only the user's words), then `forTenant` + RLS + `org_id = $1`, and only vectors from the question's model. Logs counts and scores only, never the question or a passage |
| `find_products` (step 8) | Neon `products` (description embeddings) and `categories` | The same as `search_sales_policy` |
| `add_policy_document` (admin, destructive, step 8) | Replaces one of the company's documents and its passages in Neon; Workers AI for the rules | Admin check on `tenant.role`; split and embed before any write; one `forTenant` transaction (RLS `WITH CHECK`); the key is `(org_id, document_id)`, so the same `documentId` in another company is a different document |
| `npm run embed` (owner's machine, step 8) | Writes one company's documents, passages and product embeddings | Connects as `stockroom_connector` (refuses any other role), sets `app.tenant_id` to the `--company` given, and checks the database matches `--database`. RLS `WITH CHECK` refuses a row under any other company |
| Resources, prompts | None registered | `test/tenancy/coverage.spec.ts` fails if one is added without a cross-tenant case |
| Workers AI (`AI`, step 8) | Text only: a question, a product description or a document's rules, never a company ID | Only `src/embed.ts` calls it (`test/architecture.spec.ts`). Tests use the deterministic test embedder instead (`EMBEDDER=test`, set only in `vitest.config.ts`) |
| Workers KV (`TENANT_KV`) | Company settings cache, 5-minute TTL | Every key built with `tenantKey`: `org:<orgId>:...` |
| Logs | Codes and counts only: no emails, names, settings values or parameters | Every line written while serving a company starts `org:<orgId> req:<requestId>` (`tenantLog` in `src/tenant.ts`) |
| Sign-in (D1) | Better Auth tables; a personal company is created at sign-up | The company picker at connect time; membership re-checked per request. The organization plugin's own create, invite, accept, remove and role endpoints are switched off (`DISABLED_ORGANIZATION_PATHS` in `src/auth.ts`), so membership changes only through the tools and the acceptance page |
| Neon connection (every Neon tool above) | The shared database or `stockroom_dedicated` | `forTenant` asks the router (`databaseFor`) for the tier's binding: shared → `HYPERDRIVE`, dedicated → `HYPERDRIVE_DEDICATED`. Unknown tier or missing binding: refused, no fallback |
| Durable Objects, Queues, Workflows, tasks, events | Not used yet | `tenantObjectName` and `TenantEnvelope`, from step 11 on |

## 5. Known limits

- **`remove_member` is destructive but asks for no confirmation yet.** It is annotated `destructiveHint: true`, and its description tells the model to confirm the exact person with the user first, but nothing on the server enforces that. The elicitation confirmation (a sealed `requestState` bound to company, user, tool, arguments and an expiry, with a two-call fallback) arrives in **step 16**. Until then a model that skips the confirmation can remove a member in one call. What limits the damage today: admins only, one person per call, never the last admin, and the person can be invited back.
- **The server sends no email for invitations.** `invite_member` records a pending invitation in D1 and returns an acceptance link (`/accept-invitation?id=...`); the admin has to pass that link on themselves (chat, email from their own account). Nothing is sent to the invitee, and the tool says so in its result.
- **Accepting needs a verified email, and this server can't verify one either.** The acceptance page (`acceptInvitation` in `src/company.ts`) refuses unless the signed-in person's email equals the invited address **and** `emailVerified` is true. Accepting an unverified address would let anyone who signs up with an invited address, without owning it, take the invitation. Because no verification email is sent, nobody can verify an address through the app today: for testing, set `emailVerified` to 1 for that user by hand in D1. Real verification (an email provider) is a later step's work.
- **The settings cache can be stale for up to a minute in another region.** An update deletes the company's KV entry after the Neon commit, but a KV delete can take up to 60 seconds to reach other Cloudflare locations, and entries expire after 5 minutes at most. Neon is always right; a read served from another location's cache may briefly show the old values. Not a cross-company risk: every key carries the company.
- **One dedicated database for the whole dedicated tier.** Today every `dedicated` company goes to `stockroom_dedicated`. That is right for one enterprise customer. A second one would share it (still kept apart by row-level security, but no longer "its own database"), so the second gets its own database, Hyperdrive binding and map entry, and the tier map becomes a per-company choice.
- **Template rows in the dedicated database.** Migration 005 loads the `demo` sample company into every database it runs on, so `stockroom_dedicated` also holds `demo`'s rows (and the staging sample tables that `compare_designs` reads). `demo` is template data, not a customer: no company ID in D1 is `demo` (they are UUIDs, and companies are created only at sign-up), so no token can reach those rows. The migrations stay identical in every database instead of skipping 005 for one.
- **Local runs need both Hyperdrive variables.** Wrangler refuses to start `wrangler dev` or the tests unless `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` and `..._HYPERDRIVE_DEDICATED` are both set. That fails closed, but it also stops the tests that need no database: give those a dummy string that reaches nothing (for example `postgres://none:none@127.0.0.1:1/none`).
- **`add_policy_document` replaces a document without a confirmation step.** It is annotated `destructiveHint: true`, and its description tells the model to confirm before replacing an existing document, but the server doesn't enforce that until the elicitation confirmation in **step 16**. Limits today: admins only, one document per call, and the previous rules can be added back with the same tool.
- **Step 8's sample policies are loaded by hand for each live company.** `npm run embed` needs the company's ID and tier; a company created later has no policies until an admin adds them with `add_policy_document` (or the owner runs the script), and its search abstains until then.
- **`update_company_settings` is annotated not destructive** (`destructiveHint: false`, `idempotentHint: true`): it overwrites only the company's own three settings and returns the previous values, so one more call undoes it. A judgment call, recorded so a reviewer can disagree.

## 6. Still to come in this step

- Per-company single sign-on: an explanation only, no code (phase 5).
- Deployed and tested by hand in Claude and ChatGPT (see NOTES.md, "Live tests"). The dedicated route was confirmed with an owner query: a setting written by the dedicated company was in `stockroom_dedicated` (1 row) and not in the shared database (0 rows). Not yet tested live: the company picker with a user in two companies.

## 7. The cross-tenant suite (`test/tenancy/`)

Three test companies:

- **`test-matrix-a` and `test-matrix-b`** are on the shared tier. `scripts/seed-tenancy.mjs` writes them to the shared database (owner role, `app.tenant_id` set per company, safe to rerun).
- **`test-matrix-d`** is on the dedicated tier. `scripts/seed-dedicated.ts` writes it **only** to `stockroom_dedicated`, and refuses to run against any other database.

Every text value starts with `MATRIX-A`, `MATRIX-B` or `MATRIX-D`. Only B has customer, product and order **9001**, and only D has **9002**. Each company also has a `company_settings` row (migration 008), so each company's settings are spotted by value:

- A: PKR, month 7, threshold 1000
- B: EUR, month 4, threshold **9001**
- D: GBP, month 10, threshold **9002**

People live only in the local test D1, with tiers A shared, B shared and D dedicated:

- Alice is A's admin and Bob is a member of A.
- Carol is B's admin.
- Erin is D's admin and Frank is a member of D.
- Dana is a member of all three companies.

The settings cache is the local KV simulator.

| File | What it tries, as company A | Needs Neon |
|---|---|---|
| `dedicated.spec.ts` | Phase 4. `forTenant`, as each company, lands in the right database (`current_database()`), as the connector, with its company set. D has **no rows** in the shared database, and A and B have none in the dedicated one. In the dedicated database, as D, `select *` with no `WHERE` returns only D's rows. With no company set, or as an empty company, it returns nothing. As A, update and delete change nothing. Moving D's rows to A, or inserting under A's `org_id`, is refused (42501). Both databases have the same columns, RLS flags and policies | Yes |
| `coverage.spec.ts` | Lists the real server's tools, resources (and templates) and prompts, and fails if any has no cross-tenant case in `helpers.ts`, or a case names something that's gone | No |
| `tools.spec.ts` | Phase 4: **every case below runs twice**, as A (shared) against B and D, and as D (dedicated, through the real `HYPERDRIVE_DEDICATED` binding) against A and B, each guessing the others' IDs (9001, 9002) and checking for their markers and settings. Every tool: guessed IDs 9001 (order, customer, product), a hand-made cursor, B's names as search text, `create_order` with B's IDs (refused, same wording as an unknown ID, no row added for either company), every named question, every comparison, every summary grouping, the members list. Phase 3: `list_my_companies` (Alice sees only A; Dana sees both with only A current); `get_company_settings` (A's values, never B's, even with B's KV entry present or B's values planted under A's key); `update_company_settings` (**A's change leaves B's KV entry byte for byte and B's row unchanged**, clears only A's entry; smuggled company arguments; members get 403); `invite_member` (inviting Carol records an invitation in A only and doesn't make her a member; "already a member" only for A's people; members get 403); `remove_member` (Carol can't be removed and gets the same answer as an unknown email; removing Dana leaves her in B; the last admin stays; members get 403). Each tool also has a control that A sees its own rows | Yes |
| `tools.spec.ts`, step 8 | `search_sales_policy`: every rule of the other companies, asked word for word, returns only the actor's own rules or nothing (a leak would match at similarity ~1); an off-topic question abstains with no passage. `find_products`: the other companies' product descriptions, word for word, return none of their products. `add_policy_document`: replacing `discounts`, which every company has, leaves the other companies' documents and passages byte for byte (embeddings compared by hash); a new document is stored and found in the actor's company only; members get 403 and nothing is written | Yes |
| `tables.spec.ts` | Every table with `org_id`, found in the catalog: `select *` with no `WHERE` sees only A's rows; no company set sees nothing; update and delete aimed at B change 0 rows; moving A's rows to B and inserting with B's `org_id` are refused (42501). All rolled back | Yes |
| `context.spec.ts` | A token naming a company the user isn't in (including shared ↔ dedicated); a company that doesn't exist; a person in all three companies gets each one's rows from its own database; a company with its tier row removed is refused; a company ID smuggled into tool arguments; empty companies on either tier, and A routed to the dedicated database by hand, see nothing; access after removal (including from D); a demoted admin | Yes (D1 for the rest) |
| `../rls.spec.ts` | Every check (connector without BYPASSRLS, RLS forced with policies on every `org_id` table, no TRUNCATE, no SECURITY DEFINER function or unsafe view) runs for the shared **and** the dedicated database, which must be `stockroom_dedicated` | Yes |
| `../policy-tools.spec.ts` | Step 8, no database. `add_policy_document` refuses members, rule-less, repeated-rule and over-long documents, and bad document IDs, before anything is embedded or written. When the model fails (throws, wrong size, no vectors), both searches return an error, never `abstained` | No |
| `../embed.spec.ts`, `../passages.spec.ts` | Step 8, no database. The embedder fails loudly on wrong sizes, counts and NaN, and refuses an unknown `EMBEDDER`; one passage per rule, cited by its line | No |
| `../router.spec.ts` | Phase 4, fake bindings only. shared → `HYPERDRIVE`, dedicated → `HYPERDRIVE_DEDICATED`, and only that binding is read. Unknown tiers (`enterprise`, `gold`, `""`, `toString`, `null`, …) and missing or empty bindings throw, without reading the other binding. `forTenant` refuses before opening anything. `parseTier` refuses a missing tier | No |
| `../architecture.spec.ts` | Phase 4. No file in `src/` except `tenant.ts` names a Hyperdrive binding, opens a Postgres connection or reads a connection string. Step 8: no file but `src/embed.ts` uses the AI binding, and `wrangler.jsonc` never sets `EMBEDDER` | No |
| `../company.spec.ts` | Accepting an invitation: only a verified, matching email joins, and only the inviting company; someone else's invitation answers like an unknown one; expired and cancelled refused; accepting twice adds one membership. The `/accept-invitation` route: other-site requests 403, no session 401, end to end refused until verified. The organization plugin's own membership endpoints all answer 404 | No |

`test/tenant.spec.ts` "has no tool whose input names a company or user" walks every tool's input schema and refuses any property such as `orgId`, `userId`, `memberId`, `orgSlug`, `companyName` or `inviterId` (it also checks the pattern still catches those). A person is named only by `email`, looked up among the caller's company.

Variables (names in `.dev.vars.example` and `.env.example`). Export them in your shell for one command; the scripts and tests read nothing else.

| Variable | Used by | Points at |
|---|---|---|
| `OWNER_DATABASE_URL` | `npm run migrate`, `npm run seed:tenancy` | Shared database, owner |
| `OWNER_DATABASE_URL_DEDICATED` | `npm run migrate`, `npm run seed:dedicated` | `stockroom_dedicated`, owner |
| `CONNECTOR_DATABASE_URL` | Tests: direct checks, and the shared companies' tools | Shared database, `stockroom_connector` |
| `CONNECTOR_DATABASE_URL_DEDICATED` | Tests: direct checks of the dedicated database | `stockroom_dedicated`, `stockroom_connector` |
| `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` | Wrangler: the local `HYPERDRIVE` binding | Shared database, `stockroom_connector` |
| `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED` | Wrangler: the local `HYPERDRIVE_DEDICATED` binding, which company D's tools use | `stockroom_dedicated`, `stockroom_connector` |
| `WORKERS_AI_API_TOKEN`, `WORKERS_AI_ACCOUNT_ID` | `npm run embed`, `npm run eval:retrieval -- --embedder workers-ai` (step 8) | Workers AI REST API. Deliberately not `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID`, which Wrangler reads for every command |

Without one of the connector variables, the database specs fail; they never skip. They also fail if either string logs in as any role other than `stockroom_connector`, if the dedicated string or binding doesn't reach `stockroom_dedicated` (or the shared one does), or if the seed rows are missing.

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

### Bug 4: let the router fall back to the shared database (expected: the suite FAILS)

1. In `src/tenant.ts`, in `databaseFor`, change `const connectionString = (env[binding] as Hyperdrive | undefined)?.connectionString;` to `const connectionString = (env[binding] as Hyperdrive | undefined)?.connectionString || env.HYPERDRIVE.connectionString;`.
2. Run `npx vitest run test/router.spec.ts`. You only need dummy strings for the two Hyperdrive variables (section 5); this needs no database.
3. Expected: the fail-closed cases for a missing or empty dedicated binding fail, because the router now reads the shared binding.
4. Undo it in GitHub Desktop (**Discard changes…**) and run the same command: green.

### Bug 5: send the dedicated tier to the shared database (expected: the suite FAILS)

1. In `src/tenant.ts`, change `dedicated: "HYPERDRIVE_DEDICATED"` to `dedicated: "HYPERDRIVE"`.
2. Run `npx vitest run test/router.spec.ts test/architecture.spec.ts test/tenancy/dedicated.spec.ts test/tenancy/tools.spec.ts`.
3. Expected: `router.spec.ts` and `architecture.spec.ts` fail ("maps both tiers"). `dedicated.spec.ts` "the dedicated-tier company lands in stockroom_dedicated" fails, and every "as company D" case in `tools.spec.ts` that expects D's own rows fails, because D now finds none.
4. Undo it in GitHub Desktop and rerun: green.

### Bug 3 (optional): take down both walls on a throwaway branch (expected: the suite FAILS)

This shows the Neon cases can fail too. It changes the database, so do it **only on a throwaway Neon branch**, never on `step-08-branch` itself.

1. In the Neon console, create a child branch of `step-08-branch` named `step-08-planted-bug` (it copies the seed rows and the `stockroom_connector` role).
2. On that child branch only, in the SQL editor (as the owner): `alter table customers no force row level security; alter table customers disable row level security;`
3. In `.dev.vars`, temporarily point `CONNECTOR_DATABASE_URL` at the **child branch's** `stockroom_connector` connection string. Keep bug 2 in `src/orders.ts`.
4. Run `npx vitest run test/tenancy/tools.spec.ts test/tenancy/tables.spec.ts test/rls.spec.ts`.
5. Expected: **`list_customers ... lists only A's customers` fails** (A sees `MATRIX-B` customers, including 9001), and `tables.spec.ts` reports `public.customers` in "select * with no WHERE", "update aimed at B", "delete aimed at B" and "insert with B's org_id". `rls.spec.ts` "forces RLS ... on every public table" fails too.
6. Undo it: put the original `CONNECTOR_DATABASE_URL` back in `.dev.vars`, delete the `step-08-planted-bug` branch in the Neon console, discard the change to `src/orders.ts` in GitHub Desktop, and run `npm test`: green.

## 9. Test results

### Planted bugs (run at the end of phase 2, recorded 2026-12-10)

| Bug | Run? | Result |
|---|---|---|
| 1. `WHERE` removed from `list_company_members` (then in `src/tools.ts`) | Yes | **The suite caught it.** 2 tests failed, both in `test/tenant.spec.ts`: "shows an admin only their own company's members" and "ignores a company ID smuggled into tool arguments" (Alice saw `carol`, B's admin). After undoing the change the suite passed again: **22 of 22**. |
| 2. `WHERE` removed from a Neon tool (`list_customers`) | No | Not run. Expected result (suite stays green because RLS is the wall) is still unproven. |
| 3. Both walls down on a throwaway Neon branch | No | Skipped on purpose, to avoid changing a database. |

Note on bug 1: the expected failure in `test/tenancy/tools.spec.ts` ("shows A's admin only A's people") is not in the recorded result, which counts only `test/tenant.spec.ts`. Rerun bug 1 with both files (section 8, step 2) to confirm the cross-tenant suite catches it too, now that the query lives in `src/company.ts`.

### Phase 3 run

Full run after phase 3: **102 of 102 tests passed.**

### Phase 4 run

**Tests that need no database (run 2026-12-11, dummy strings for both Hyperdrive variables, no connector variables set):** 6 of 6 files and **71 of 71 tests passed**: `router.spec.ts` 20, `architecture.spec.ts` 4, `tenant.spec.ts` 26, `company.spec.ts` 14, `auth.spec.ts` 4, `tenancy/coverage.spec.ts` 3. Without `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED`, Wrangler refused to start the run (exit 1): it failed, it didn't skip.

**Full suite against Neon (both databases):** **190 of 190 tests passed in 11 files.** After the tests, pg-cloudflare reports 12 known "This socket has been closed" unhandled rejections; they are not test failures. Bugs 4 and 5 from section 8 were not run.
