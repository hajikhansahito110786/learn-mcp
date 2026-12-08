import pg from "pg";

// One connection per request. The error listener makes a dropped connection
// get logged instead of crashing the request as an unhandled error.
export async function withDb<T>(env: Env, fn: (db: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  client.on("error", (e) => console.error("db error:", e.message));
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}
