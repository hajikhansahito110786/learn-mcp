// Search by meaning for the signed-in company: policies (search_sales_policy), products
// (find_products) and adding a document (add_policy_document).
//
// The company comes only from the tenant context; no function here takes a company from its
// caller's input. Text is embedded BEFORE forTenant opens its transaction, so no database
// connection waits on the model. Inside forTenant, app.tenant_id is set and row-level security
// shows only this company's passages and products; the SQL names the company as well.
import { forTenant, tenantLog, type TenantContext } from "./tenant";
import { embed } from "./embed";
import { splitRules, type Passage } from "./passages.ts";
import {
  POLICY_RESULTS, applyThreshold, nearestPassages, nearestProducts, writeDocument, type PolicyHit, type ProductHit,
} from "./retrieval.ts";
import { ABSTAIN_THRESHOLDS } from "./vectors.ts";

export { POLICY_RESULTS };

const round3 = (x: number) => Math.round(x * 1000) / 1000;

export type SearchResult<T> = {
  abstained: boolean;
  hits: T[];
  threshold: number;
  // The best similarity found, even when it was below the threshold: for tuning and the logs.
  closest: number | null;
};

export async function searchPolicy(env: Env, tenant: TenantContext, question: string): Promise<SearchResult<PolicyHit>> {
  const { model, vectors } = await embed(env, [question]);
  const threshold = ABSTAIN_THRESHOLDS[model].policy;
  const nearest = await forTenant(env, tenant, (db) => nearestPassages(db, tenant.orgId, vectors[0], model, POLICY_RESULTS));
  const { abstained, hits } = applyThreshold(nearest, threshold);
  const closest = nearest[0] ? round3(nearest[0].similarity) : null;
  // Counts and scores only: never the question or a passage's text.
  tenantLog(tenant, "info", `policy search: ${nearest.length} nearest, ${hits.length} kept, closest ${closest ?? "none"}, threshold ${threshold}${abstained ? ", abstained" : ""}`);
  return { abstained, hits: hits.map((h) => ({ ...h, similarity: round3(h.similarity) })), threshold, closest };
}

export async function findProducts(
  env: Env, tenant: TenantContext, description: string, limit: number,
): Promise<SearchResult<ProductHit>> {
  const { model, vectors } = await embed(env, [description]);
  const threshold = ABSTAIN_THRESHOLDS[model].product;
  const nearest = await forTenant(env, tenant, (db) => nearestProducts(db, tenant.orgId, vectors[0], model, limit));
  const { abstained, hits } = applyThreshold(nearest, threshold);
  const closest = nearest[0] ? round3(nearest[0].similarity) : null;
  tenantLog(tenant, "info", `product search: ${nearest.length} nearest, ${hits.length} kept, closest ${closest ?? "none"}, threshold ${threshold}${abstained ? ", abstained" : ""}`);
  return { abstained, hits: hits.map((h) => ({ ...h, similarity: round3(h.similarity) })), threshold, closest };
}

export type AddDocumentResult =
  | { ok: true; documentId: string; title: string; version: number; passages: Passage[]; replaced: boolean; replacedPassages: number }
  | { ok: false; reason: string };

// Splits the text into one passage per rule, embeds every passage with the AI binding, then, in
// ONE transaction, replaces this company's previous version of the document. Nothing is written
// unless the split and every embedding succeed.
export async function addPolicyDocument(
  env: Env, tenant: TenantContext, input: { documentId: string; title: string; text: string },
): Promise<AddDocumentResult> {
  const split = splitRules(input.text);
  if (!split.ok) return { ok: false, reason: split.reason };
  const { model, vectors } = await embed(env, split.passages.map((p) => p.content));
  const written = await forTenant(env, tenant, (db) =>
    writeDocument(db, tenant.orgId, {
      documentId: input.documentId, title: input.title, passages: split.passages, vectors, model,
      updatedBy: tenant.userId,
    }),
  );
  tenantLog(tenant, "info", `policy document written: version ${written.version}, ${split.passages.length} passages, replaced ${written.replacedPassages}`);
  return { ok: true, documentId: input.documentId, title: input.title, passages: split.passages, ...written };
}
