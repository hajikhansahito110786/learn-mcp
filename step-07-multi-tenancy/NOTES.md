# Step 07 notes

Live server: https://learn-mcp-step-07.bootcamp-mcp-pk.workers.dev/mcp

## What I built
- Copied step 06 into step-07-multi-tenancy and renamed everything to learn-mcp-step-07.
- Own resources, all created by hand in the Cloudflare and Neon dashboards:
  - D1 learn-mcp-step-07-auth (4958ddcf-b3f0-4195-9514-f50d2451e775) for sign-in.
  - Neon branch step-07-branch (parent step-06-dev) with two databases: neondb (shared tier) and stockroom_dedicated (dedicated tier).
  - Hyperdrive learn-mcp-step-07 (58c0a8a3...) for neondb and learn-mcp-step-07-dedicated (9db9db74...) for stockroom_dedicated, both with query caching off.
  - KV learn-mcp-step-07-kv (e5d92c6c...) for the company settings cache.
- The isolation-model comparison, my decision (shared tables with forced row-level security for most companies, a dedicated database for an enterprise tier) and its two deviations are in TENANCY.md.
- Phase 1: one tenant context per request. The company comes only from the token's org_id, chosen at connect time with a company picker. Membership and role are re-read from D1 on every request, and no tool takes a company or user ID.
- Phase 2: the cross-tenant tests in test/tenancy/.
- Phase 3: company settings stored in Neon and cached in KV under org:<orgId>:settings, and five company tools: list_my_companies, get_company_settings, update_company_settings, invite_member and remove_member. Better Auth's own organization membership endpoints are disabled (they answer 404), so membership changes only through the tools and the acceptance page.
- Phase 4: the tenant router. The tier (shared or dedicated) comes from D1, and a missing or unknown tier is refused. The dedicated database has its own Hyperdrive binding.

## Who did what
- The code was written by Claude Code (Opus 5.5) in manual permission mode under my plan-first prompts. I approved each change.
- I ran the database tests, the deploys and every dashboard step myself.

## Tests and checks
- After phase 3: full run 102/102.
- Final full run: 190/190 tests in 11 files, against both databases. After the tests there are 12 known "This socket has been closed" unhandled rejections from pg-cloudflare. They are not test failures.
- Planted bug: removing the WHERE from list_company_members failed 2 tests in tenant.spec. After the undo they passed again.
- Bugs 4 and 5 from TENANCY.md (router fallback, dedicated tier sent to the shared database) were not run. Bugs 2 and 3 were not run either (see TENANCY.md section 9).

## Problems found and fixed
- (a) The test client sent no Host header, so requests got 403. Fixed in test/mcp-client.ts.
- (b) 4 tests in company.spec hung. Better Auth was created on every request, so static pages started its setup and finished before it, and the Workers test runtime then left Better Auth stuck. Fixed by building Better Auth only on the routes that use it (src/index.ts). I did not find the exact stuck promise inside Better Auth.
- (c) tables.spec's beforeAll timed out on a slow cold Neon connection. Fixed with a longer hookTimeout.
- (d) The tests read the database strings from the Worker env (.dev.vars), so I copy the secrets file in only for a run and remove it after.

## Live tests
- curl checks after deploy:
  - /mcp without a token: 401.
  - Accept-invitation page: 200.
  - Accept POST unsigned: 401. From another site: 403.
  - Better Auth invite-member endpoint: 404 (disabled).
  - organization/list: 401 (the endpoint exists and needs sign-in).
- I did the manual passes by hand, approving each tool call.
- Claude (my company, shared tier):
  - list_my_companies worked.
  - get_company_settings and update_company_settings worked (threshold 0 -> 10).
  - invite_member returned an acceptance link. No email was sent.
  - remove_member refused to remove me as the last admin.
- ChatGPT (my second company):
  - list_my_companies worked.
  - Settings showed the defaults (threshold 0), so settings are separate per company.
- Dedicated tier, live:
  - I switched the ChatGPT company to tier dedicated in D1 and set threshold 777 from ChatGPT.
  - An owner query found that row in stockroom_dedicated (1 row) and not in neondb (0 rows).
- Cross-company requests refused:
  - In Claude (my shared company, threshold 10) I asked for the settings of company 56f7e64e-5509-4e82-93be-f9fa3bd0ff8b. Refused: the tool takes no company ID, and the server uses only the company from my sign-in. 777 was not shown.
  - In ChatGPT (the dedicated company, threshold 777) I asked for company 93d96703-a1ef-4f6f-9e86-c48840eb1f7f. Refused, and 10 was not shown.

## Screenshots
- claude.png and chatgpt.png (phase 4).
- screenshots/claude-step07-refusal.png and screenshots/chatgpt-step07-refusal.png (cross-company requests refused).
- screenshots/claude-phase1.png, chatgpt-phase1.png, and claude-phase3-q1 to q4 and chatgpt-phase3-q1 to q4.

## Honest notes
- D1 migration 0003 and the earlier D1 migrations were pasted by hand in the D1 Console.
- The dedicated database isolates data, not compute: it is on the same Neon branch and compute as the shared database.
- The stockroom_connector role and its password are shared by both databases.
- On 10 Dec the step-07-branch owner and connector passwords appeared in a chat by accident. On 11 Dec I rotated both and updated the Hyperdrive config.
- The secrets scan matched a dummy string in TENANCY.md, postgres://none:none@127.0.0.1:1/none. It is fake and reaches nothing.

## Not done yet
- The company picker is not tested live with a user in more than one company.
- Per-company SSO is only described in TENANCY.md, with no code.
- No email sending (invitations return a link only).
- Planted bugs 2 to 5 from TENANCY.md.
- The project defence video is not recorded.

Practice:

## Reflection (my own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
it was great expreice we created dedicated database where required by some company may be bigger company and smaller shared same database but with strict security in row level as well 
