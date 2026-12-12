// The cross-tenant suite's policy documents, passages and product descriptions (migration 009),
// shared by scripts/seed-tenancy.mjs (companies A and B) and scripts/seed-dedicated.ts (D).
//
// Every passage and description starts with the company's marker (MATRIX-A, MATRIX-B, MATRIX-D),
// so a tool result that contains another company's marker is a leak. Embeddings come from the
// DETERMINISTIC TEST EMBEDDER, never the real model: the tests run with the test embedder, and a
// search only compares vectors made by the same model. These companies exist only in the local
// test D1, so no real user can ever reach these rows.
//
// test/tenancy/helpers.ts re-exports MATRIX_POLICIES, so the tests check exactly these texts.
import type pg from "pg";
import { TEST_EMBEDDING_MODEL, testEmbed, toPgVector } from "../src/vectors.ts";

export type SeedPolicy = { documentId: string; title: string; rules: { line: number; content: string }[] };
export type SeedCompanyPolicies = { policies: SeedPolicy[]; productDescriptions: Record<number, string> };

export const MATRIX_POLICIES: Record<"A" | "B" | "D", SeedCompanyPolicies> = {
  A: {
    policies: [
      {
        documentId: "discounts",
        title: "MATRIX-A Discounts",
        rules: [
          { line: 3, content: "MATRIX-A discount rule: a new customer may get at most 10 percent off their first order." },
          { line: 4, content: "MATRIX-A discount rule: discounts above 5 percent need a manager's approval." },
        ],
      },
    ],
    productDescriptions: { 1: "MATRIX-A widget: a small steel hand tool for tightening bolts." },
  },
  B: {
    policies: [
      {
        documentId: "discounts",
        title: "MATRIX-B Discounts",
        rules: [
          { line: 3, content: "MATRIX-B discount rule: a new customer may get at most 25 percent off their first order." },
          { line: 4, content: "MATRIX-B discount rule: discounts above 15 percent need a manager's approval." },
        ],
      },
      {
        // Only company B has this document. Company A searching with its exact words must find
        // nothing of B's.
        documentId: "secret-pricing",
        title: "MATRIX-B Secret pricing",
        rules: [{ line: 2, content: "MATRIX-B secret pricing: platinum wholesale partners pay cost plus 3 percent on frozen seafood." }],
      },
    ],
    productDescriptions: {
      1: "MATRIX-B widget: a plastic clip for closing open snack bags.",
      9001: "MATRIX-B secret product: a refrigerated cold storage box for keeping vaccines cold.",
    },
  },
  D: {
    policies: [
      {
        documentId: "discounts",
        title: "MATRIX-D Discounts",
        rules: [
          { line: 3, content: "MATRIX-D discount rule: a new customer may get at most 15 percent off their first order." },
          { line: 4, content: "MATRIX-D discount rule: discounts above 8 percent need a manager's approval." },
        ],
      },
      {
        documentId: "secret-pricing",
        title: "MATRIX-D Secret pricing",
        rules: [{ line: 2, content: "MATRIX-D secret pricing: enterprise accounts pay cost plus 7 percent on bulk rice." }],
      },
    ],
    productDescriptions: {
      1: "MATRIX-D widget: a brass hinge for heavy warehouse doors.",
      9002: "MATRIX-D secret product: an insulated pallet cover for chilled dairy deliveries.",
    },
  },
};

// Deletes the company's policy rows, then writes them again with test-embedder vectors, and sets
// its products' descriptions. Runs inside the caller's transaction, with app.tenant_id already set
// to orgId. Call the delete BEFORE the products are deleted and re-inserted, and the descriptions
// AFTER (see the seed scripts).
export async function deletePolicies(c: pg.Client, orgId: string): Promise<void> {
  await c.query("delete from policy_passages where org_id = $1", [orgId]);
  await c.query("delete from policy_documents where org_id = $1", [orgId]);
}

export async function insertPolicies(c: pg.Client, orgId: string, seed: SeedCompanyPolicies, by: string): Promise<void> {
  for (const doc of seed.policies) {
    await c.query(
      "insert into policy_documents (org_id, document_id, title, version, updated_by) values ($1, $2, $3, 1, $4)",
      [orgId, doc.documentId, doc.title, by],
    );
    for (const rule of doc.rules) {
      await c.query(
        `insert into policy_passages (org_id, document_id, line, content, embedding, embedding_model)
         values ($1, $2, $3, $4, $5::vector, $6)`,
        [orgId, doc.documentId, rule.line, rule.content, toPgVector(testEmbed(rule.content)), TEST_EMBEDDING_MODEL],
      );
    }
  }
  for (const [productId, description] of Object.entries(seed.productDescriptions)) {
    const r = await c.query(
      `update products set description = $3, description_embedding = $4::vector, description_embedding_model = $5
        where org_id = $1 and product_id = $2`,
      [orgId, Number(productId), description, toPgVector(testEmbed(description)), TEST_EMBEDDING_MODEL],
    );
    if (r.rowCount !== 1) throw new Error(`product ${productId} of ${orgId} not found while adding its description`);
  }
}
