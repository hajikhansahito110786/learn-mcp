# Step 04 notes

Live server: https://learn-mcp-step-04.bootcamp-mcp-pk.workers.dev/mcp

## What I built
- Copied step 03 into step-04-auth and renamed everything to learn-mcp-step-04.
- Own resources (AGENTS.md "Copying a step"): KV namespace learn-mcp-step-04-notes (binding NOTES) and D1 database learn-mcp-step-04-auth (binding AUTH_DB), both created by hand in the dashboard.
- Better Auth (1.7.29) with the mcp(), cimd(), jwt() and organization() plugins, and email and password sign-in. The login page is /login and the consent page is /consent, both served by the Worker.
- The 15 auth tables were generated with `npx auth generate` (a throwaway in-memory node:sqlite config, auth-cli.ts) and applied by hand in the D1 Console. The Cloudflare token stayed Workers Scripts Edit only.
- /mcp is protected with requireMcpAuth: no token gives 401 with discovery info.
- First sign-in creates a personal company with the user as admin (databaseHooks in src/auth.ts).
- Notes keys are org:<orgId>:user:<userId>:note:<id>, so each user sees only their own notes. The user comes from the verified token. The company and role are looked up in D1 on every request.
- New admin-only tool list_company_members re-checks the role in D1 on every call and returns a 403-style error otherwise.
- The cimd() fetcher refuses redirects (301, 302, 303, 307, 308).
- BETTER_AUTH_SECRET is a Wrangler secret (wrangler secret put). It is never in the repo. The local copy is in .dev.vars, which is git-ignored.

## Tests
- tsc passes (exit code 0).
- test/auth.spec.ts (4 tests) passes: 401 without a token, protected-resource metadata, login and consent pages, 404. The first test is slow in the capped shell, so npm test uses --testTimeout=120000.
- The step 03 tests (tools, resources, prompt) called /mcp without a token, so they would now get 401. I moved them out of this folder. They are not rewritten yet.

## Live checks (Claude and ChatGPT)
- Claude: created an account, signed in, created a note, listed it, and list_company_members showed me as admin (claude.png).
- ChatGPT, same browser: it reused my sign-in and showed the same user, because the browser kept the sign-in cookie.
- ChatGPT, second account: List my notes returned no notes. Then it created and listed only its own note, and showed only itself as admin of its own company (chatgpt.png). So two users in two companies are kept apart.
- The D1 member table has two companies (d1-two-members.png), and the KV keys start with each user's own org: id.

## Not tested yet
- A member (not admin) calling list_company_members and getting 403. Every new account is the admin of its own company, so it cannot be shown live. It needs a test that adds a member row in D1.
- A cross-user test in code (user B reading user A's note id). The live test above shows it, but there is no automated test.
- SSO (optional prompt 9) and the security review prompt (prompt 8).

## Lessons
- Check the Worker name, KV id and D1 id in wrangler.jsonc before every deploy.
- A browser that is already signed in skips the sign-in page, so use a private window or clear site data to test a second account.
- Check the cgroup line (run-....service) before heavy commands.
- Resource ids (KV, D1) are addresses, not secrets. Tokens and BETTER_AUTH_SECRET are secrets.
