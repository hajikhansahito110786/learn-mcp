// Embeds texts with bge-m3 through the Workers AI REST API, for the scripts that run on your
// machine (npm run embed, npm run eval:retrieval -- --embedder workers-ai). The deployed Worker
// uses the AI binding instead (src/embed.ts); both send the same input and check the same way.
//
// Reads WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID from the environment only. Not
// CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID: Wrangler picks those up for every command,
// deploys included, and this token should be able to run models and nothing else.
// The token is never printed: errors show the HTTP status and Cloudflare's error codes only.
import { EMBEDDING_MODEL, EmbeddingError, checkVectors } from "../src/vectors.ts";
import { readUrl } from "./db-script.ts";

const BATCH_SIZE = 50; // the same batch size as src/embed.ts

export function workersAiCredentials(): { token: string; accountId: string } {
  const token = readUrl("WORKERS_AI_API_TOKEN");
  const accountId = readUrl("WORKERS_AI_ACCOUNT_ID");
  const missing = [token ? null : "WORKERS_AI_API_TOKEN", accountId ? null : "WORKERS_AI_ACCOUNT_ID"].filter(Boolean);
  if (missing.length > 0) throw new EmbeddingError(`missing environment variable(s): ${missing.join(", ")}`);
  if (!/^[0-9a-f]{32}$/.test(accountId as string)) throw new EmbeddingError("WORKERS_AI_ACCOUNT_ID must be 32 hex characters");
  return { token: token as string, accountId: accountId as string };
}

type CfResponse = { success?: boolean; result?: { data?: unknown }; errors?: { code?: number; message?: string }[] };

export async function embedRemote(texts: string[]): Promise<number[][]> {
  const { token, accountId } = workersAiCredentials();
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`;
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      // truncate_inputs: false, as in the Worker: a text too long for the model is an error.
      body: JSON.stringify({ text: batch, truncate_inputs: false }),
    });
    const body = (await res.json().catch(() => ({}))) as CfResponse;
    if (!res.ok || body.success === false) {
      const codes = (body.errors ?? []).map((e) => `${e.code ?? "?"}: ${(e.message ?? "").split(token).join("[redacted]")}`);
      const hint = res.status === 401 || res.status === 403
        ? " Check that the token has Account > Workers AI permission for this account, and hasn't expired."
        : "";
      throw new EmbeddingError(`Workers AI answered HTTP ${res.status} (${codes.join("; ") || "no error detail"}).${hint}`);
    }
    vectors.push(...checkVectors(body.result?.data, batch.length));
  }
  return vectors;
}
