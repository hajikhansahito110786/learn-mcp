// Shared pieces of the owner-only scripts (migrate-all.ts, seed-dedicated.ts).
//
// Connection strings come ONLY from environment variables (process.env). These helpers never
// print one: output names the variable and the database, and error text is scrubbed of the
// string's user, password and host before it is shown.
import pg from "pg";

// Every tenant database the server uses. A new dedicated database means one more entry here,
// one more Hyperdrive binding in wrangler.jsonc and one more line in DATABASE_BY_TIER.
// expected: the database name the connection must report. For shared, only "not a dedicated
// one" is checked, because the shared database keeps Neon's default name.
export type TenantDatabase = { label: "shared" | "dedicated"; envVar: string; expected: string | null };

export const DEDICATED_DATABASE_NAME = "stockroom_dedicated";

export const TENANT_DATABASES: readonly TenantDatabase[] = [
  { label: "shared", envVar: "OWNER_DATABASE_URL", expected: null },
  { label: "dedicated", envVar: "OWNER_DATABASE_URL_DEDICATED", expected: DEDICATED_DATABASE_NAME },
];

// Reads the variable or returns null. Never logs its value.
export function readUrl(envVar: string): string | null {
  const value = process.env[envVar];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

// Removes anything that could identify or unlock the database from a message: the whole string,
// and its user, password and host on their own (a DNS error quotes the host, for example).
export function scrub(message: string, urls: string[]): string {
  let out = message;
  for (const url of urls) {
    const secrets = [url];
    try {
      const u = new URL(url);
      secrets.push(u.password, decodeURIComponent(u.password), u.username, u.hostname, u.host);
    } catch {
      // Not a URL: the whole string is still removed.
    }
    for (const s of secrets.filter((x) => x.length >= 3).sort((a, b) => b.length - a.length)) {
      out = out.split(s).join("[redacted]");
    }
  }
  return out;
}

// The Postgres error code and a scrubbed message, for printing.
export function describeError(e: unknown, urls: string[]): string {
  const code = (e as { code?: unknown } | null)?.code;
  const message = e instanceof Error ? e.message : String(e);
  return `${typeof code === "string" ? code : "no-code"}: ${scrub(message, urls)}`;
}

export async function connect(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  // A dropped socket must not crash the script with the raw error (which may quote the host).
  client.on("error", (e) => console.error(`db connection error: ${describeError(e, [url])}`));
  await client.connect();
  return client;
}

export async function currentDatabase(client: pg.Client): Promise<string> {
  return (await client.query<{ db: string }>("select current_database() as db")).rows[0].db;
}
