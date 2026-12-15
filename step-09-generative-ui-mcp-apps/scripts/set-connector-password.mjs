import pg from "pg";
import { randomBytes } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

const owner = process.env.OWNER_DATABASE_URL;
if (!owner) { console.error("OWNER_DATABASE_URL is missing"); process.exit(1); }
if (readFileSync(".dev.vars", "utf8").includes("CONNECTOR_DATABASE_URL=")) {
  console.error("CONNECTOR_DATABASE_URL is already in .dev.vars; remove that line first to reset it");
  process.exit(1);
}

const pw = randomBytes(24).toString("base64url");
const c = new pg.Client({ connectionString: owner });
c.on("error", (e) => console.error("db error:", e.message));
await c.connect();
await c.query(`alter role stockroom_connector with password ${c.escapeLiteral(pw)}`);
await c.end();

const u = new URL(owner);
u.username = "stockroom_connector";
u.password = pw;
appendFileSync(".dev.vars", `CONNECTOR_DATABASE_URL=${u.toString()}\n`);
console.log("connector password set and CONNECTOR_DATABASE_URL added to .dev.vars");
