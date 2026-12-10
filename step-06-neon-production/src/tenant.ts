import pg from "pg";

// Who is calling. The user comes from the verified token; the company and role are looked up
// in D1 on every request (see identify in tools.ts). No tool input ever sets these.
export type Who = { userId: string; orgId: string; role: string };

// Log only the Postgres error code (for example 23505 or 57P01), never the message or detail:
// those can quote row values or query parameters.
function codeOf(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

// The one way tools reach Neon (book lesson 19.9).
//
// It opens a connection through Hyperdrive as the connector role (stockroom_connector,
// NOBYPASSRLS), starts a transaction and sets app.tenant_id to the company from the verified
// token. The `true` in set_config makes the setting local to this transaction, so it ends at
// COMMIT or ROLLBACK and can never leak to the next request on the same pooled connection.
// Row-level security then filters every query in fn to this company's rows.
export async function forTenant<T>(
  env: Env,
  who: Who,
  fn: (db: pg.Client) => Promise<T>,
): Promise<T> {
  // Fail closed: an empty company would match no rows anyway, but refuse it before connecting.
  if (!who.orgId) throw new Error("forTenant called without a company");

  const client = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString });
  // A dropped socket emits "error" on the client. Without a listener it would crash the request.
  client.on("error", (e) => console.error("db connection error, code:", codeOf(e)));

  try {
    await client.connect();
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [who.orgId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (e) {
      // If the connection is already gone, ROLLBACK fails too; the original error matters more.
      await client.query("ROLLBACK").catch((re: unknown) =>
        console.error("db rollback failed, code:", codeOf(re)),
      );
      throw e;
    }
  } finally {
    // Always close the connection, and never let a closed socket become an unhandled rejection.
    try {
      await client.end();
    } catch (e) {
      console.error("db close failed, code:", codeOf(e));
    }
  }
}
