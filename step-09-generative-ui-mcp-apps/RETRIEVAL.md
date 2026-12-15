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
| Product question set and eval | `evals/products.json`, `scripts/eval-products.ts` (`npm run eval:products`) |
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
npm run eval:products                                     # find_products' question set, test embedder
npm run eval:products -- --embedder workers-ai            # ... with bge-m3: report and threshold sweep
```

`npm run eval:products` reads the eight sample products' descriptions from migration 009 and needs no database; with `--embedder workers-ai` it needs only `WORKERS_AI_API_TOKEN` and `WORKERS_AI_ACCOUNT_ID` in the environment. It has no baseline or `--check` yet.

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

### bge-m3 (`@cf/baai/bge-m3`), threshold 0.50: measured 2026-12-12

`npm run eval:retrieval -- --embedder workers-ai`:

| | Result |
|---|---|
| Threshold chosen | **0.50** (kept) |
| Found in the top three | **10/10**, every one at rank 1 |
| Correct abstentions | **2/2** |
| Highest off-topic similarity | 0.434 |
| Lowest similarity of a correct passage | 0.583 |
| Safe band in the sweep (10/10 and 2/2) | 0.45 to 0.55 |

### Products (`find_products`), bge-m3, threshold 0.50: measured 2026-12-12

`npm run eval:products -- --embedder workers-ai` on `evals/products.json` (six requests one sample product answers, four the catalogue doesn't: cold storage, laptops, medicine, car parts):

| | Result |
|---|---|
| Threshold chosen | **0.50** (was 0.45, a guess) |
| Found in the top three | **5/6** |
| Correct abstentions | **3/4** (2/4 at the old 0.45) |
| Highest off-topic similarity | 0.502 |
| Lowest similarity of a right product | 0.431 |
| The live cold-storage query | 0.482: now abstains |

Sweep (the run was at the old 0.45; the sweep uses the same vectors):

| Threshold | Found in top 3 | Wrong abstentions | Correct abstentions |
|---|---|---|---|
| 0.10 to 0.40 | 6/6 | 0 | 0/4 |
| 0.45 | 5/6 | 1 | 2/4 |
| **0.50** | **5/6** | **1** | **3/4** |
| 0.55 | 4/6 | 1 | 4/4 |
| 0.60 | 3/6 | 3 | 4/4 |
| 0.65 | 1/6 | 5 | 4/4 |
| 0.70 to 0.80 | 0/6 | 6 | 4/4 |

What the per-question lines show at 0.50:

- **pro-6 (lentils) is the one miss.** Lentils scored 0.431, ranked third behind basmati rice (0.444) and wheat flour (0.435), so it is found only at thresholds up to 0.431, where at most one off-topic request (car parts, 0.423) abstains.
- **pro-abstain-3 (medicine) still gets through**, by 0.002: green tea scored 0.502.
- **pro-2 (strong tea for milky chai) finds black tea at rank 2** (0.546), behind green tea (0.574). It counts as found, and it is also why 0.55 loses it.
- **Right answers still come with weak neighbours.** For example, pro-3 returns cooking oil (0.558) with rice (0.525) and black tea (0.501).

With the test embedder (threshold 0.15, 2026-12-12): 4/6 found, 4/4 correct abstentions. pro-3 ("deep-fry pakoras") and pro-6 ("pulses for cooking dal") share no stemmed word with their product's description, so a word-hashing embedder misses them; as with the policies, this only checks the plumbing.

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

**bge-m3: keep 0.50.** Similarities from different models live on different scales, so each model has its own threshold (`ABSTAIN_THRESHOLDS`). The real sweep (section 4) found 10/10 and abstained on 2/2 at every threshold from 0.45 to 0.55. The highest off-topic question scored **0.434** and the lowest correct passage **0.583**, so 0.50 sits near the middle of that gap: about 0.07 above the off-topic score and 0.08 below the weakest right answer. The rule above ("the highest threshold that still finds the most") would allow 0.55, but 0.55 leaves only 0.03 between the threshold and the weakest right answer, so one rephrased question could fall below it. Twelve questions are too few to trust an edge that close; 0.50 keeps a margin on both sides. Re-check it whenever the question set or the policies change.

**Products** (`find_products`) have their own threshold. It used to be a guess (0.45 for bge-m3, kept below the policy threshold), and the live test showed it is too loose: "Do we sell anything good for cold storage or freezing?" returned five weak matches instead of abstaining. Products now have their own question set (`evals/products.json`, `npm run eval:products`).

**bge-m3 products: 0.50, a trade-off, not a clean cut.** Unlike the policies, the right and off-topic scores **overlap**: the weakest right product scores 0.431 and the strongest off-topic request 0.502. So no threshold finds every product and abstains on every off-topic request. At 0.50 the search finds 5/6 and abstains on 3/4 (up from 2/4 at 0.45), and the live cold-storage query (0.482) now abstains. 0.55 would abstain on 4/4 but find only 4/6. Following the rule above, a wrong product offered as a match costs more than a "not found", but losing a third of the right answers is too much for one more abstention, so 0.50 it is. The threshold can't fix an overlap; better descriptions can (section 9). The test embedder's product threshold stays 0.15.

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

### bge-m3: measured 2026-12-12

`npm run try:hybrid -- --embedder workers-ai`:

| First result right | By meaning | By words | Hybrid |
|---|---|---|---|
| Code questions | 3/3 | 3/3 | 3/3 |
| Meaning questions | 3/3 | 3/3 | 3/3 |

Unlike the test embedder, bge-m3 matches "10kg" to "10 kg" on its own.

**Decision: no hybrid search.** The rule was to add it only if, with bge-m3, it wins the code questions and loses nothing on the meaning questions. All three methods got all six right, so hybrid wins nothing here and would add a second index, a second query and a merge step to `find_products` for no measured gain. Revisit it if the catalogue gains real SKUs (codes such as `IND-RC-05` that no description contains): add those questions to `evals/products.json` first, then re-run this trial. A cheaper alternative to try before hybrid: embed `name + description` instead of the description alone.

## 8. Cost

**Storage.** A `vector(1024)` holds 1,024 four-byte floats plus 8 bytes of header, so **4,104 bytes per vector**. With the rule text (about 100 to 200 bytes) and row overhead, a passage is about **4.5 KB**. That makes **about 4.5 MB per 1,000 passages** in the table. An HNSW index on it roughly stores each vector again plus its neighbour links, so allow **about 9 to 10 MB per 1,000 passages** with the index. These are estimates: `npm run explain:search` prints the real sizes. Compare them with your Neon plan's storage limit in the Neon console.

**Workers AI** ([pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/), read 2026-12-12): bge-m3 costs **$0.012 per million input tokens** (1,075 neurons per million tokens). Both Workers plans include **10,000 neurons per day free**. Beyond that, the Workers Paid plan is charged $0.011 per 1,000 neurons, and the Free plan can't go past the daily allowance.

- One rule here is roughly 30 to 50 tokens. **Embedding 1,000 passages** is about 50,000 tokens: about **54 neurons**, or **$0.0006**. That's well inside one day's free allowance.
- **Every search embeds one question** of about 15 to 30 tokens, which is about 0.03 neurons. The daily free allowance covers roughly **300,000 questions**.
- Re-embedding everything (a model change) costs the same as the first load. Embeddings are made once per passage, not per search.

## 9. Known limits

- **Product descriptions are too thin for a clean threshold** (sections 4 and 5). Each is one short sentence, so a request in a user's words can score below an off-topic one: the lentils say "masoor daal" and "protein-rich staple", but never "dal" or "pulses". The fix is richer descriptions (other names, spellings and uses), then `npm run embed` and `npm run eval:products` again, and a new threshold from the new sweep. **Not done yet.**
- **The question sets are small** (twelve policy questions, ten product questions). They show where the threshold's safe band is, not how wide it really is (section 5).
- **The eval ranks in memory.** That matches the exact scan the planner uses at this size, but not an HNSW index scan (section 3).
- **The test embedder can't measure meaning.** CI catches broken plumbing, not a worse model or a worse split (section 4).
