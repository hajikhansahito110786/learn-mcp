# Step 08 notes

Live server: https://learn-mcp-step-08.bootcamp-mcp-pk.workers.dev/mcp

Defence video: https://www.youtube.com/watch?v=wihcjS2IJ8Q

## What I built
- Copied step 07 into step-08-semantic-search-pgvector and renamed everything to learn-mcp-step-08.
- Own resources, all created by hand:
  - Neon branch step-08-branch (parent step-07-branch) with two databases: neondb (shared tier) and stockroom_dedicated (dedicated tier). It has its own owner password (reset in Neon) and a fresh connector password (set with scripts/set-connector-password.mjs).
  - D1 learn-mcp-step-08-auth (722ba504-...) for sign-in.
  - KV learn-mcp-step-08-tenant (4c89e38a...).
  - Hyperdrive learn-mcp-step-08 (b6a41a27...) for neondb and learn-mcp-step-08-dedicated (4057abd7...) for stockroom_dedicated, both with query caching off.
  - AI binding for bge-m3 embeddings (@cf/baai/bge-m3, 1,024 dimensions).
  - Workers AI token workers-ai-step08: Workers AI Read only, expires 11 Jan 2027. Only npm run embed and the evals use it, run from my VPS. I will delete it after the hackathon.
- Search by meaning with pgvector on Neon: policy passages and product descriptions with bge-m3 embeddings, under the same forced row-level security as the other business tables.
- Tools: search_sales_policy (cites document and line, or abstains), find_products (closest products with similarity, or abstains) and add_policy_document (admin only).
- How it is measured, the thresholds, EXPLAIN and costs are in RETRIEVAL.md. Tenant isolation is in TENANCY.md.

## Who did what
- The code was written by Claude Code (Opus 5.5) in manual permission mode under my plan-first prompts. I approved each change.
- I ran the migrations, seeds, database tests, evals, deploys and every dashboard step myself.

## Retrieval results
- Policy eval with the real bge-m3 model (evals/retrieval.json):
  - Found in the top three: 10/10, all at rank 1.
  - Abstentions: 2/2 correct.
  - Highest off-topic similarity 0.434, lowest correct 0.583.
  - Threshold: kept at 0.50. Measured, in the middle of the safe band 0.45 to 0.55.
- Product eval (evals/products.json):
  - The scores overlap: lowest right answer 0.431, highest off-topic 0.502.
  - Threshold set to 0.50: 5/6 found, 3/4 correct abstentions.
  - Known limit: the product descriptions are thin (one sentence each).
- Hybrid trial (words plus meaning) with bge-m3: meaning only, words only and hybrid all got 3/3 product-code questions and 3/3 meaning questions. So no hybrid search.
- CI: the commands are documented in RETRIEVAL.md. The CI workflow file is not done.

## Tests and checks
- Final full run: 249/249 tests in 15 files, against both databases. There are also 12 known "This socket has been closed" unhandled rejections from pg-cloudflare. They are not test failures.
- Tenant isolation: policy_documents and policy_passages are under forced row-level security (test/rls.spec.ts). test/tenancy/tools.spec.ts runs search_sales_policy and find_products as a shared-tier and a dedicated-tier company and checks that no result ever contains another company's passage or product.

## Problems found and fixed
- (a) D1: I pasted migrations 0001 to 0003 by hand. The browser joined the paste into one line, so a comment hid 0002 and 0003, and the tenant table was missing. I created it separately in its final 0003 shape and checked that the tenant table is there.
- (b) Deploy: a new Worker with secrets.required needs BETTER_AUTH_SECRET at its first deploy. I used wrangler deploy --secrets-file with a temporary file and deleted the file right after.
- (c) Tests: secrets.required makes the test runtime load only the declared secrets from .dev.vars. vitest.config.ts now passes the two CONNECTOR_* variables from the shell. The owner strings are deliberately not passed (least privilege).
- (d) find_products first returned weak matches for "cold storage". After the product eval I set the product threshold to 0.50, and it now abstains.

## Live tests
- Live companies, both loaded with npm run embed (3 documents, 15 passages and 8 product descriptions each):
  - Claude: my company on the shared tier, with the Indus Wholesale policies.
  - ChatGPT: my second company, switched to the dedicated tier in D1, with the Ravi Retail policies.
- I did the manual passes by hand, typing each question myself:
  - Before the policies were loaded, both clients abstained on the discount question.
  - "Max discount for a new customer": Claude answered 10% (discounts line 3, approval above 5% in line 4). ChatGPT answered 15% (discounts line 3, approval above 10% in line 4). Each company got its own rule.
  - "Employee lunch breaks": abstained in both.
  - "Hot drink in the morning": found both teas in both.
  - "Cold storage": at first it returned weak matches. After the product threshold change, find_products abstained, and the chat apps then browsed list_products and said nothing fits.
  - add_policy_document in claude.ai: I added a "warranty" document (2 rules, nothing replaced). Then I asked "Can I replace an opened bag of rice?" and it answered no, citing warranty line 2 and returns line 5. For the edge case of rice spoiled on arrival, it advised asking a manager, because the policies don't say which rule wins.
  - In Claude, "delivery charge on PKR 4,000" answered PKR 300, citing delivery line 2 (the delivery document was added by an extra check, below).
  - In ChatGPT the same free-delivery rule was "not confirmed": the rule added to my Claude company is invisible to the dedicated company (cross-company check).
- Extra checks, not part of the manual pass: Claude Code called the live connector directly.
  - The raw find_products result for "cold storage or freezing" was abstained (no products, threshold 0.5).
  - add_policy_document added the "delivery" document (3 rules, nothing replaced) to my Claude company.

## Screenshots
- claude.png and chatgpt.png.
- screenshots/step08-live-tests.mp4.
- screenshots/claude-warranty.png (the warranty document added by hand, and its cited answer).

## Honest notes
- The D1 migrations were pasted by hand in the D1 Console (see problem a).
- The dedicated database isolates data, not compute: it is on the same Neon branch and compute as the shared database.
- The Workers AI token is Workers AI Read only, and only npm run embed and the evals use it, from my VPS.

## Not done yet
- The project defence video is not recorded.
- Richer product descriptions (to separate the right products from off-topic ones).
- The CI workflow file (the commands are in RETRIEVAL.md).
- Deleting the Workers AI token after the hackathon.

Practice:

## Reflection (my own words)

- What I learned: I learned how to keep a dedicated database for some clients and a shared database for others in our tenancy app. In this step, the AI worker concept was interesting: it does not give only a yes or no answer, but a full, intelligent answer, so a businessman can benefit and clients will find it helpful for resolving their queries.
- What was hard and how I got past it: It was tough to measure correctness in the previous step.
- What I will learn next on my own:
audit history whatsup communication for client and busnessman queries more product description 
