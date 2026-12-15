// npm run explain:search: shows how Postgres runs search_sales_policy's query, and whether it uses
// the HNSW index (migration 010). Read-only: it runs EXPLAIN ANALYZE on the SELECT inside a
// transaction that is rolled back.
//
//   npm run explain:search                                          company test-matrix-a, shared
//   npm run explain:search -- --company <id> --database shared|dedicated
//
// No token and no model: the query vector is one of the company's own stored passage embeddings,
// so the plan is the real one for a real vector of the right model. Connects as stockroom_connector
// (CONNECTOR_DATABASE_URL or CONNECTOR_DATABASE_URL_DEDICATED) with the company set, exactly as the
// tool does; prints plans, counts and sizes, never a connection string.
//
// It runs the query twice:
//   1. as the planner chooses (what production does);
//   2. with sequential scans discouraged (enable_seqscan = off), to show the index CAN be used and
//      what the planner thinks it costs. Never set this in the server: it is a diagnostic only.
import { parseArgs } from "node:util";
import { POLICY_RESULTS, SEARCH_POLICY_SQL } from "../src/retrieval.ts";
import { DEDICATED_DATABASE_NAME, connect, currentDatabase, describeError, readUrl } from "./db-script.ts";

const { values } = parseArgs({
  options: { company: { type: "string", default: "test-matrix-a" }, database: { type: "string", default: "shared" } },
});
if (values.database !== "shared" && values.database !== "dedicated") {
  console.error("--database must be shared or dedicated.");
  process.exit(1);
}
const orgId = values.company;
if (!/^[^:\s]{1,128}$/.test(orgId)) {
  console.error("--company must be a company ID (no ':' or spaces).");
  process.exit(1);
}
const envVar = values.database === "dedicated" ? "CONNECTOR_DATABASE_URL_DEDICATED" : "CONNECTOR_DATABASE_URL";
const url = readUrl(envVar);
if (url === null) {
  console.error(`${envVar} is missing. Export the stockroom_connector connection string.`);
  process.exit(1);
}

const db = await connect(url);
try {
  const name = await currentDatabase(db);
  if ((values.database === "dedicated") !== (name === DEDICATED_DATABASE_NAME)) {
    throw new Error(`--database ${values.database} but ${envVar} reaches "${name}"`);
  }
  const who = (await db.query<{ who: string }>("select current_user as who")).rows[0].who;
  if (who !== "stockroom_connector") throw new Error(`${envVar} must log in as stockroom_connector, not ${who}`);

  const version = (await db.query<{ v: string | null }>("select extversion as v from pg_extension where extname = 'vector'")).rows[0]?.v;
  // Sizes and the planner's row estimate come from the catalog (not row-secured): the whole table,
  // all companies. Row counts below are this company's only.
  const sizes = (await db.query<{ relname: string; bytes: string; estimate: number }>(
    `select c.relname, pg_total_relation_size(c.oid)::text as bytes, c.reltuples::int as estimate
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname in ('policy_passages', 'policy_passages_pkey', 'policy_passages_embedding_hnsw')
      order by c.relname`,
  )).rows;

  await db.query("begin");
  await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
  const mine = (await db.query<{ n: number }>("select count(*)::int as n from policy_passages")).rows[0].n;
  const sample = (await db.query<{ v: string; model: string }>(
    "select embedding::text as v, embedding_model as model from policy_passages where org_id = $1 order by document_id, line limit 1",
    [orgId],
  )).rows[0];
  if (!sample) throw new Error(`company ${orgId} has no passages in the ${values.database} database (run the seeds or npm run embed)`);

  const params = [orgId, sample.v, sample.model, POLICY_RESULTS];
  const plan = async () =>
    (await db.query<{ "QUERY PLAN": string }>(`explain (analyze, buffers, costs) ${SEARCH_POLICY_SQL}`, params)).rows
      .map((r) => r["QUERY PLAN"]).join("\n");

  const chosen = await plan();
  await db.query("set local enable_seqscan = off");
  const forced = await plan();
  await db.query("rollback");

  const usesIndex = (p: string) => p.includes("policy_passages_embedding_hnsw");
  console.log(`pgvector ${version ?? "not installed"} in ${values.database} database; company ${orgId}: ${mine} passages (model ${sample.model})`);
  for (const s of sizes) console.log(`  ${s.relname.padEnd(32)} ${(Number(s.bytes) / 1024).toFixed(0).padStart(6)} KB   planner estimate ${s.estimate} rows (all companies)`);
  if (!sizes.some((s) => s.relname === "policy_passages_embedding_hnsw")) console.log("  (no HNSW index yet: run npm run migrate for migration 010)");
  console.log(`\n1. As the planner chooses (production). Uses the HNSW index: ${usesIndex(chosen) ? "YES" : "no"}\n`);
  console.log(chosen);
  console.log(`\n2. With sequential scans discouraged (diagnostic only). Uses the HNSW index: ${usesIndex(forced) ? "YES" : "no"}\n`);
  console.log(forced);
} catch (e) {
  await db.query("rollback").catch(() => {});
  console.error(`FAILED: ${describeError(e, [url])}`);
  process.exitCode = 1;
} finally {
  await db.end().catch(() => {});
}
