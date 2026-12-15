// npm run embed: loads one company's policy documents and product descriptions, embedded with
// bge-m3, into its own database. Run it by hand, once per company:
//
//   npm run embed -- --company <company id> --policies policies/indus-wholesale --database shared
//   npm run embed -- --company <company id> --policies policies/ravi-retail --database dedicated
//   npm run embed -- --policies policies/ravi-retail --dry-run      (split only: no network, no database)
//
// --company   the company's ID (the organization id in D1, as list_my_companies' company is)
// --policies  a folder of .md files; each file is one document, its name (without .md) the
//             document_id, its "# " heading the title, and each numbered rule one passage
// --database  shared or dedicated: the company's tier in D1 (the tenant table)
//
// Environment (exported in your shell; nothing is read from a file, nothing is printed):
//   WORKERS_AI_API_TOKEN, WORKERS_AI_ACCOUNT_ID       Workers AI (scripts/workers-ai.ts)
//   CONNECTOR_DATABASE_URL                            --database shared
//   CONNECTOR_DATABASE_URL_DEDICATED                  --database dedicated
//
// It connects as stockroom_connector, the role the Worker uses, NOT the owner: row-level security
// binds it, so a typo can't write rows under another company (WITH CHECK refuses them). It refuses
// to run as any other role, and checks the database matches --database. All embedding happens
// first; then one transaction, with app.tenant_id set to the company, replaces each document
// (the same writeDocument as add_policy_document) and stores the product embeddings. Safe to rerun.
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { splitRules, type Passage } from "../src/passages.ts";
import { writeDocument, type Queryable } from "../src/retrieval.ts";
import { EMBEDDING_MODEL, toPgVector } from "../src/vectors.ts";
import { DEDICATED_DATABASE_NAME, connect, currentDatabase, describeError, readUrl } from "./db-script.ts";
import { embedRemote } from "./workers-ai.ts";

const { values } = parseArgs({
  options: {
    company: { type: "string" },
    policies: { type: "string" },
    database: { type: "string" },
    "dry-run": { type: "boolean", default: false },
  },
});

function fail(message: string): never {
  console.error(`${message} Nothing was changed.`);
  process.exit(1);
}

// ---------- 1. Read and split the documents (no network, no database) ----------

if (!values.policies) fail("Give --policies <folder>, for example --policies policies/indus-wholesale.");
const folder = values.policies;
type Doc = { documentId: string; title: string; passages: Passage[] };
const docs: Doc[] = [];
let files: string[];
try {
  files = readdirSync(folder).filter((f) => f.endsWith(".md")).sort();
} catch {
  fail(`Can't read the folder ${folder}. Run this from the step folder.`);
}
if (files.length === 0) fail(`No .md files in ${folder}.`);
for (const file of files) {
  const documentId = basename(file, ".md");
  if (!/^[a-z0-9-]{1,64}$/.test(documentId)) fail(`${file}: a document's file name must be lowercase a-z, 0-9 and -.`);
  const split = splitRules(readFileSync(join(folder, file), "utf8"));
  if (!split.ok) fail(`${file}: ${split.reason}.`);
  docs.push({ documentId, title: split.title ?? documentId, passages: split.passages });
}
for (const d of docs) console.log(`  ${d.documentId}: "${d.title}", ${d.passages.length} rules`);
if (values["dry-run"]) {
  console.log(`Dry run: ${docs.length} documents split. Nothing was embedded or written.`);
  process.exit(0);
}

// ---------- 2. Check the target before spending anything ----------

const orgId = values.company ?? "";
// The same rule as the tenant context (src/tenant.ts): short, no ':' or spaces.
if (!/^[^:\s]{1,128}$/.test(orgId)) fail("Give --company <company id> (no ':' or spaces).");
// The cross-tenant suite's companies are seeded with the TEST embedder; real vectors there would
// break the suite's checks (and these companies exist only in the local test D1).
if (orgId.startsWith("test-matrix-")) fail("The test-matrix companies are seeded by npm run seed:tenancy and seed:dedicated, not by this script.");
if (values.database !== "shared" && values.database !== "dedicated") fail("Give --database shared or --database dedicated (the company's tier).");
const envVar = values.database === "dedicated" ? "CONNECTOR_DATABASE_URL_DEDICATED" : "CONNECTOR_DATABASE_URL";
const url = readUrl(envVar);
if (url === null) fail(`${envVar} is missing. Export the stockroom_connector connection string for the ${values.database} database.`);

const db = await connect(url);
// pg's Client fits the small Queryable shape src/retrieval.ts needs.
const q = db as unknown as Queryable;
try {
  const who = (await db.query<{ who: string; bypass: boolean }>(
    "select current_user as who, rolbypassrls as bypass from pg_roles where rolname = current_user",
  )).rows[0];
  if (who?.who !== "stockroom_connector" || who.bypass) {
    throw new Error(`${envVar} must log in as stockroom_connector (no BYPASSRLS), not ${who?.who ?? "unknown"}`);
  }
  const name = await currentDatabase(db);
  if ((values.database === "dedicated") !== (name === DEDICATED_DATABASE_NAME)) {
    throw new Error(`--database ${values.database} but ${envVar} reaches the database "${name}"`);
  }

  // The company's product descriptions, read as the company (row-level security shows only its own).
  await db.query("begin");
  await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
  const products = (await db.query<{ product_id: number; description: string }>(
    "select product_id, description from products where org_id = $1 and description is not null order by product_id",
    [orgId],
  )).rows;
  await db.query("commit");

  // ---------- 3. Embed everything first (no transaction is open while the network is used) ----------
  const texts = [...docs.flatMap((d) => d.passages.map((p) => p.content)), ...products.map((p) => p.description)];
  console.log(`Embedding ${texts.length} texts with ${EMBEDDING_MODEL} ...`);
  const vectors = await embedRemote(texts);

  // ---------- 4. Write, in one transaction, as the company ----------
  await db.query("begin");
  try {
    await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    let next = 0;
    for (const d of docs) {
      const docVectors = vectors.slice(next, next + d.passages.length);
      next += d.passages.length;
      const r = await writeDocument(q, orgId, {
        documentId: d.documentId, title: d.title, passages: d.passages, vectors: docVectors,
        model: EMBEDDING_MODEL, updatedBy: "npm run embed",
      });
      console.log(`  ${d.documentId}: version ${r.version}, ${d.passages.length} passages (replaced ${r.replacedPassages})`);
    }
    let described = 0;
    for (const p of products) {
      const r = await db.query(
        `update products set description_embedding = $3::vector, description_embedding_model = $4
          where org_id = $1 and product_id = $2 and description = $5`,
        [orgId, p.product_id, toPgVector(vectors[next++]), EMBEDDING_MODEL, p.description],
      );
      described += r.rowCount ?? 0;
    }
    await db.query("commit");
    console.log(`  products: ${described} of ${products.length} descriptions embedded`);
  } catch (e) {
    await db.query("rollback").catch(() => {});
    throw e;
  }
  if (docs.length > 0 && products.length === 0) {
    console.log("  Note: this company has no product descriptions (seed its sales data first), so find_products will find nothing.");
  }
  console.log(`Done: ${docs.length} documents for one company in the ${values.database} database (${name}).`);
} catch (e) {
  console.error(`FAILED: ${describeError(e, [url])}`);
  process.exitCode = 1;
} finally {
  await db.end().catch(() => {});
}
