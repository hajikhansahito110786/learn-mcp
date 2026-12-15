-- 010: approximate nearest-neighbour indexes (HNSW) for search by meaning (step 8).
--
-- Without an index, a search reads every row the company can see and computes every distance:
-- exact, and fast while the table is small (a few thousand rows). HNSW (a graph of near
-- neighbours) finds near rows without reading them all, at the cost of exactness: it may miss a
-- true neighbour. vector_cosine_ops matches the <=> (cosine distance) operator the searches use;
-- an index built for another operator would never be chosen.
--
-- Whether the planner uses it is shown by EXPLAIN (npm run explain:search; RETRIEVAL.md). At this
-- step's size it usually doesn't, and that is right.
--
-- Row-level security and HNSW: the index holds EVERY company's vectors. An index scan returns the
-- nearest candidates across all companies (hnsw.ef_search of them, 40 by default), and only then
-- do the row-level security policy and the WHERE keep this company's rows. With many companies a
-- search can come back with fewer than three passages. RETRIEVAL.md covers the fixes (iterative
-- index scans in pgvector 0.8+, or partitioning by company); none is needed at this size.
--
-- Runs on every tenant database (npm run migrate). Building an HNSW index on a large table takes
-- time and memory; at this size it is instant.

create index policy_passages_embedding_hnsw
  on policy_passages using hnsw (embedding vector_cosine_ops);

create index products_description_embedding_hnsw
  on products using hnsw (description_embedding vector_cosine_ops);
