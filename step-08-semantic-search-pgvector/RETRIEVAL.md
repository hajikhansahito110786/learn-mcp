# RETRIEVAL.md: search by meaning, measured

How this server's search by meaning works, how it is measured, how the threshold was chosen, what `EXPLAIN` shows, and what it costs. Tenant isolation for the same tools is in [TENANCY.md](TENANCY.md). Results marked **not run yet** need the Workers AI token or the Neon branch, and are filled in by the person who runs them.

## 1. What is where

| Piece | File |
|---|---|
| Tables (pgvector, `policy_documents`, `policy_passages`, product descriptions), forced RLS | `db/migrations/009_policy_search.sql` |
| HNSW indexes | `db/migrations/010_hnsw_indexes.sql` |
| One passage per rule, with its line | `src/passages.ts` |
| Model name, 1,024 dimensions, vector checks, thresholds, test embedder | `src/vectors.ts` |
| The only code that calls the model in the Worker | `src/embed.ts` |
| Search SQL, the threshold rule, the one write path | `src/retrieval.ts` |
| The tools: `search_sales_policy`, `find_products`, `add_policy_document` | `src/policy.ts`, `src/tools.ts` |
| Sample policies (Indus Wholesale, Ravi Retail) | `policies/<company>/*.md` |
| Loader for a live company | `scripts/embed.ts` (`npm run embed`) |
| Question set and accepted numbers | `evals/retrieval.json`, `evals/baseline.json` |
| Eval | `scripts/retrieval-eval.ts` (logic), `scripts/eval-retrieval.ts` (`npm run eval:retrieval`), `test/retrieval.spec.ts` (in `npm test`) |
| Hybrid trial | `evals/product-codes.json`, `scripts/try-hybrid.ts` (`npm run try:hybrid`) |
| Plan and sizes | `scripts/explain-search.ts` (`npm run explain:search`) |

## 2. The CI commands

There is no workflow file in this repository. CI (or you, before every commit) runs:

```bash
npm test                              # every spec, including test/retrieval.spec.ts
npm run eval:retrieval -- --check     # the question set with the test embedder; exit 1 on a drop
```

Both use the deterministic test embedder: no network, no token, no Cloudflare login (`remoteBindings: false`, `EMBEDDER=test` in `vitest.config.ts`). `npm test` also needs the Neon variables for the database specs (TENANCY.md, section 7); `npm run eval:retrieval` needs nothing.

The real model is measured by hand, because it needs the token:

```bash
npm run eval:retrieval -- --embedder workers-ai           # report and threshold sweep
npm run eval:retrieval -- --embedder workers-ai --check   # against the bge-m3 baseline, once recorded
```

## 3. How the eval measures

- **The question set** (`evals/retrieval.json`): twelve questions, six per company, written in a user's words rather than the policy's ("knock off", "sign off", "lost the receipt"). Five per company have one expected document and line; one per company is off-topic and expects `abstain`.
- **Found in the top three:** an answerable question counts only if its expected passage is among the passages the tool would actually return, which means in the top three **and** at or above the threshold.
- **Correct abstention:** an off-topic question for which the tool would return nothing.
- **Each question searches its own company only**, as the tools do. `test/retrieval.spec.ts` also checks that a question asked in one company's set with another company's exact rule text still finds only its own company's rule.
- **In memory, not through Neon.** The eval embeds `policies/` (the same files `npm run embed` loads, split the same way) and ranks passages by cosine similarity. That is exactly what pgvector computes, as `1 - (a <=> b)`, in an exact (sequential) scan, which is what the planner uses at this size (section 6). The two can differ only if an HNSW index scan is used, because HNSW is approximate. So the eval needs no database and no secrets, and still measures the same ranking. If the tables grow to where the index is used, re-run the question set through the deployed tool as well.
- **The baseline** (`evals/baseline.json`) holds the accepted numbers per model. `--check` fails if either number drops, or if the question set changed size. Only `--write-baseline` writes it; review that diff before committing.

## 4. Results

### Test embedder (`test-embedder-v1`), threshold 0.15: measured 2026-12-12

| | Result |
|---|---|
| Found in the top three | **8/10** (no wrong abstentions; misses: indus-2 and indus-3, both ranked below other rules that share more words) |
| Correct abstentions | **2/2** |

The test embedder hashes words. It has no idea of meaning: "knock off" and "15% off" share only "off". Its numbers guard the plumbing in CI (splitting, line numbers, ranking, the threshold rule, company scoping). They say nothing about answer quality.

### bge-m3 (`@cf/baai/bge-m3`): **not run yet**

Run `npm run eval:retrieval -- --embedder workers-ai` and record here, and in NOTES.md:

| | Result |
|---|---|
| Threshold chosen | |
| Found in the top three | /10 |
| Correct abstentions | /2 |
| Date | |

Then set `ABSTAIN_THRESHOLDS["@cf/baai/bge-m3"].policy` in `src/vectors.ts` to the chosen threshold, and run `npm run eval:retrieval -- --embedder workers-ai --write-baseline`. Commit both together, with the sweep in your notes.

## 5. Choosing the threshold

The threshold is the lowest similarity the search accepts. Below it, the tool abstains. Raising it trades found answers for abstentions:

- **Too low:** an off-topic question gets the closest wrong rule, and the model presents it as an answer. This is the costly mistake: a discount that wasn't allowed.
- **Too high:** a question the policies do answer gets "not covered". This is annoying but safe: the user asks a manager.

**How to pick it.** Every eval run prints a sweep (0.10 to 0.80) on the same vectors. Choose the **highest** threshold that still finds the most answerable questions, **and** abstains on both off-topic questions. If no threshold does both, prefer abstaining correctly over one more found answer, and say so here. Pick from the sweep, never from three questions tried by hand (practice question 13).

**Test embedder: 0.15.** Its sweep:

| Threshold | Found in top 3 | Wrong abstentions | Correct abstentions |
|---|---|---|---|
| 0.10 | 8/10 | 0 | 1/2 |
| **0.15** | **8/10** | **0** | **2/2** |
| 0.20 | 7/10 | 2 | 2/2 |
| 0.25 | 3/10 | 6 | 2/2 |
| 0.30 | 3/10 | 6 | 2/2 |

0.10 lets an off-topic question through (indus-6's nearest rule scores 0.114). 0.20 starts abstaining on questions the policies answer.

**bge-m3: 0.5 is a starting value, not a measurement.** Similarities from different models live on different scales, so each model has its own threshold (`ABSTAIN_THRESHOLDS`). Replace 0.5 with the value from the real sweep (section 4).

**Products** (`find_products`) have their own threshold, with no question set of their own yet (0.45 for bge-m3, 0.15 for the test embedder). Keep it at or below the policy threshold, and check it by hand in Claude and ChatGPT. Adding product questions to the set is the next improvement.

**The same model on both sides.** A vector from one model can't be compared with one from another, even at the same 1,024 numbers. Every stored vector records its `embedding_model`, and the search compares only vectors made by the model that embedded the question. So switching models never mixes them; it finds nothing until the documents are embedded again.

## 6. Indexes and `EXPLAIN`

Run, with the connector variables exported:

```bash
npm run explain:search                                              # test-matrix-a, shared database
npm run explain:search -- --company <your company id> --database shared
```

It prints the pgvector version, the table and index sizes, and two plans for the real search query, using one of the company's own stored vectors as the question, so no token is needed:

1. **as the planner chooses**: this is what production does;
2. **with sequential scans discouraged**: this shows the index can be used, and what the planner thinks it costs. It's a diagnostic only, never set in the server.

**What to expect at this size.** There are a few dozen passages per company. Plan 1 should use a sequential scan (or the primary-key index on `org_id`), and run in well under a millisecond in the database. Reading a few dozen rows and computing their distances costs less than walking a graph. The scan is also **exact**. Plan 2 should show `Index Scan using policy_passages_embedding_hnsw`.

**Output: not run yet.** Paste both plans' key lines here: the scan type, rows and `Execution Time`, before and after `npm run migrate` applies 010.

**When the index starts to matter.** When the number of rows a search must read grows into the tens of thousands, the exact scan's cost grows with the row count, and the HNSW scan's barely does. Check with `EXPLAIN` again then; don't guess.

**Two traps, both handled in this code:**

- **The extra sort key.** The search orders by the distance **alone**, and puts ties in order afterwards in code (`byCloseness`). With `order by distance, document_id, line`, as first written, the planner can never use an HNSW index, because the index only supplies rows in distance order. `EXPLAIN` shows this immediately.
- **Row-level security and HNSW.** The index holds every company's vectors. An index scan picks the `hnsw.ef_search` (default 40) nearest across **all** companies, then row-level security and the `WHERE` keep this company's rows. With many companies, a search could return fewer than three passages, or none, and wrongly abstain. The fixes for that scale are iterative index scans (pgvector 0.8+, `SET LOCAL hnsw.iterative_scan = relaxed_order` in the search transaction), or a partial index or partition per large company. At this size the planner doesn't use the index, so nothing is needed yet. Check the pgvector version `npm run explain:search` prints before relying on iterative scans.

## 7. Search by words beside search by meaning

`npm run try:hybrid` ranks the 8 sample products three ways, for three questions that name a product by a code (a pack size: the catalogue has no SKUs) and three that describe a need:

- by meaning, as `find_products` does;
- by words, the way Postgres full-text search with the `simple` configuration matches them;
- hybrid: the two merged by reciprocal rank fusion.

### Test embedder: measured 2026-12-12

| First result right | By meaning | By words | Hybrid |
|---|---|---|---|
| Code questions | 0/3 | 3/3 | 2/3 |
| Meaning questions | 2/3 | 3/3 | 2/3 |

Codes such as "10kg" are in the product **names**, which aren't embedded. The descriptions say "10 kg". So search by meaning can't see them, and search by words finds all three. Words also "won" the meaning questions partly by accident: the `simple` configuration keeps words such as "in" and "can", which the cooking oil's description happens to contain.

### bge-m3: **not run yet**

Run `npm run try:hybrid -- --embedder workers-ai`.

**Decision:** hybrid search is **not** added to `find_products` yet. Add it only if, with bge-m3, it wins the code questions and loses nothing on the meaning questions. If it is added, add these questions to a product question set first, so CI keeps measuring it. A cheaper alternative to consider first: embed `name + description` instead of the description alone.

## 8. Cost

**Storage.** A `vector(1024)` holds 1,024 four-byte floats plus 8 bytes of header, so **4,104 bytes per vector**. With the rule text (about 100 to 200 bytes) and row overhead, a passage is about **4.5 KB**. That makes **about 4.5 MB per 1,000 passages** in the table. An HNSW index on it roughly stores each vector again plus its neighbour links, so allow **about 9 to 10 MB per 1,000 passages** with the index. These are estimates: `npm run explain:search` prints the real sizes. Compare them with your Neon plan's storage limit in the Neon console.

**Workers AI** ([pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/), read 2026-12-12): bge-m3 costs **$0.012 per million input tokens** (1,075 neurons per million tokens). Both Workers plans include **10,000 neurons per day free**. Beyond that, the Workers Paid plan is charged $0.011 per 1,000 neurons, and the Free plan can't go past the daily allowance.

- One rule here is roughly 30 to 50 tokens. **Embedding 1,000 passages** is about 50,000 tokens: about **54 neurons**, or **$0.0006**. That's well inside one day's free allowance.
- **Every search embeds one question** of about 15 to 30 tokens, which is about 0.03 neurons. The daily free allowance covers roughly **300,000 questions**.
- Re-embedding everything (a model change) costs the same as the first load. Embeddings are made once per passage, not per search.

## 9. Known limits

- **bge-m3 numbers, threshold and the hybrid decision are pending the real-model run** (sections 4, 5 and 7).
- **The product threshold isn't measured** by a question set (section 5).
- **The eval ranks in memory.** That matches the exact scan the planner uses at this size, but not an HNSW index scan (section 3).
- **The test embedder can't measure meaning.** CI catches broken plumbing, not a worse model or a worse split (section 4).
