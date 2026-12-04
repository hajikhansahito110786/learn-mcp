import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";

// Used only by the Better Auth CLI to generate the D1 schema. Not part of the Worker.
const url = "https://learn-mcp-step-04.bootcamp-mcp-pk.workers.dev";

export const auth = betterAuth({
  database: new DatabaseSync(":memory:"),
  baseURL: url,
  emailAndPassword: { enabled: true },
  plugins: [
    jwt(),
    organization(),
    mcp({ resource: `${url}/mcp`, loginPage: "/login", consentPage: "/consent" }),
    cimd({ fetchClientMetadataResource: (input, init) => fetch(input, init) }),
  ],
});
