// Search by meaning: the SQL, the threshold rule, and the one way a policy document is written.
//
// Pure apart from the queries it is handed a client for: it imports only src/vectors.ts, so the
// Worker (src/policy.ts, inside forTenant) and scripts/embed.ts (on your machine, as the
// connector) run exactly the same statements. It never opens a connection or sets the company:
// the caller's transaction already has app.tenant_id set, and row-level security is the wall.
// Every statement still names the company (org_id = $1) as the second guard.
import { toPgVector } from "./vectors.ts";
import type { Passage } from "./passages.ts";

// The little of a pg client this file needs, so both the Worker and the scripts can pass theirs.
export type Queryable = {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
};

// ---------- Searching ----------

// Up to three passages: enough to answer and cite, small enough for the model's context.
export const POLICY_RESULTS = 3;

export type PolicyHit = { document: string; title: string; line: number; content: string; similarity: number };
export type ProductHit = {
  product_id: number; name: string; category: string; list_price: number; description: string; similarity: number;
};

// Nearest passages first. `<=>` is pgvector's cosine distance (0 = same direction); similarity is
// 1 - distance. Only vectors made by the question's model are compared ($3): a vector from another
// model means nothing next to it, even at the same length.
//
// ORDER BY is the distance ALONE: an HNSW index (migration 010) can only hand rows over in
// distance order, and any extra sort key would stop the planner from using it. Ties are put in a
// stable order afterwards, in code (byCloseness).
export const SEARCH_POLICY_SQL = `
  select p.document_id as document, d.title, p.line, p.content,
         (1 - (p.embedding <=> $2::vector))::float8 as similarity
  from policy_passages p
  join policy_documents d on d.org_id = p.org_id and d.document_id = p.document_id
  where p.org_id = $1 and p.embedding_model = $3
  order by p.embedding <=> $2::vector
  limit $4`;

export const FIND_PRODUCTS_SQL = `
  select p.product_id, p.name, cat.name as category, p.list_price::float8 as list_price, p.description,
         (1 - (p.description_embedding <=> $2::vector))::float8 as similarity
  from products p
  join categories cat on cat.org_id = p.org_id and cat.category_id = p.category_id
  where p.org_id = $1 and p.description_embedding_model = $3
  order by p.description_embedding <=> $2::vector
  limit $4`;

export async function nearestPassages(
  db: Queryable, orgId: string, question: number[], model: string, limit: number,
): Promise<PolicyHit[]> {
  const rows = (await db.query<PolicyHit>(SEARCH_POLICY_SQL, [orgId, toPgVector(question), model, limit])).rows;
  return byCloseness(rows, (a, b) => a.document.localeCompare(b.document) || a.line - b.line);
}

export async function nearestProducts(
  db: Queryable, orgId: string, query: number[], model: string, limit: number,
): Promise<ProductHit[]> {
  const rows = (await db.query<ProductHit>(FIND_PRODUCTS_SQL, [orgId, toPgVector(query), model, limit])).rows;
  return byCloseness(rows, (a, b) => a.product_id - b.product_id);
}

// Most similar first; equal similarities in a fixed order (document and line, or product), so the
// same question always lists the same rows in the same order. The retrieval eval ranks this way too.
export function byCloseness<T extends { similarity: number }>(rows: T[], tie: (a: T, b: T) => number): T[] {
  return [...rows].sort((a, b) => b.similarity - a.similarity || tie(a, b));
}

// The threshold rule, in one place for the tools and the eval: keep only hits at or above the
// threshold. If none is left, the search abstains: it returns nothing rather than the closest
// wrong rule.
export function applyThreshold<T extends { similarity: number }>(
  hits: T[], threshold: number,
): { abstained: boolean; hits: T[] } {
  const kept = hits.filter((h) => h.similarity >= threshold);
  return { abstained: kept.length === 0, hits: kept };
}

// ---------- Writing a document ----------

export type DocumentWrite = {
  documentId: string;
  title: string;
  passages: Passage[];
  vectors: number[][]; // one per passage, same order, already checked (checkVectors)
  model: string;
  updatedBy: string;
};

// Replaces one company's document: the document row is created or its version raised, its old
// passages are deleted, and the new ones inserted. Run it inside ONE transaction, so a reader sees
// the old version or the new one, never a mix. Returns the new version and how many passages the
// old version had (0 for a new document).
export async function writeDocument(
  db: Queryable, orgId: string, w: DocumentWrite,
): Promise<{ version: number; replacedPassages: number; replaced: boolean }> {
  if (w.vectors.length !== w.passages.length) throw new Error("one vector per passage is required");

  const doc = await db.query<{ version: number }>(
    `insert into policy_documents (org_id, document_id, title, version, updated_by)
     values ($1, $2, $3, 1, $4)
     on conflict (org_id, document_id) do update
       set title = excluded.title, version = policy_documents.version + 1,
           updated_by = excluded.updated_by, updated_at = now()
     returning version`,
    [orgId, w.documentId, w.title, w.updatedBy],
  );
  const version = doc.rows[0]?.version;
  if (typeof version !== "number") throw new Error("the document row was not written");

  const old = await db.query("delete from policy_passages where org_id = $1 and document_id = $2", [orgId, w.documentId]);

  // One statement for all passages (one round trip through Hyperdrive), from parallel arrays.
  await db.query(
    `insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     select $1, $2, t.line, t.content, t.embedding::vector, $3
     from unnest($4::int[], $5::text[], $6::text[]) as t(line, content, embedding)`,
    [
      orgId, w.documentId, w.model,
      w.passages.map((p) => p.line), w.passages.map((p) => p.content), w.vectors.map(toPgVector),
    ],
  );
  return { version, replacedPassages: old.rowCount ?? 0, replaced: version > 1 };
}
