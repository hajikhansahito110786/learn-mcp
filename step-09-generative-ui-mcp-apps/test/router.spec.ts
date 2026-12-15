// The tenant router (databaseFor in src/tenant.ts): the tier picks the database, and anything
// it doesn't recognize is refused before a connection is opened. Never a fallback to shared.
//
// These tests use FAKE bindings with made-up strings that no database answers. They need no
// Neon database and no secrets. The real routing, against Neon, is checked in
// test/tenancy/dedicated.spec.ts.
import { describe, expect, it } from "vitest";
import { DATABASE_BY_TIER, databaseFor, forTenant, parseTier, type TenantContext } from "../src/tenant";

const SHARED_FAKE = "postgres://fake-shared@127.0.0.1:1/fake_shared";
const DEDICATED_FAKE = "postgres://fake-dedicated@127.0.0.1:1/fake_dedicated";

// A fake env whose bindings record every time their connection string is read, so a test can
// prove a binding was NOT used (no silent fallback).
function fakeEnv(bindings: { shared?: string | null; dedicated?: string | null }) {
  const reads: string[] = [];
  const binding = (name: string, value: string | null | undefined) =>
    value === null
      ? undefined
      : {
          get connectionString() {
            reads.push(name);
            return value;
          },
        };
  const env = {
    HYPERDRIVE: binding("HYPERDRIVE", bindings.shared === undefined ? SHARED_FAKE : bindings.shared),
    HYPERDRIVE_DEDICATED: binding(
      "HYPERDRIVE_DEDICATED",
      bindings.dedicated === undefined ? DEDICATED_FAKE : bindings.dedicated,
    ),
  } as unknown as Env;
  return { env, reads };
}

function ctx(tier: unknown): TenantContext {
  return { orgId: "org-router-test", userId: "u", role: "member", tier: tier as TenantContext["tier"], requestId: "r" };
}

describe("databaseFor picks the database from the tier", () => {
  it("shared tier -> HYPERDRIVE, and only that binding is read", () => {
    const { env, reads } = fakeEnv({});
    expect(databaseFor(env, ctx("shared"))).toEqual({ binding: "HYPERDRIVE", connectionString: SHARED_FAKE });
    expect(reads).toEqual(["HYPERDRIVE"]);
  });

  it("dedicated tier -> HYPERDRIVE_DEDICATED, and only that binding is read", () => {
    const { env, reads } = fakeEnv({});
    expect(databaseFor(env, ctx("dedicated"))).toEqual({
      binding: "HYPERDRIVE_DEDICATED",
      connectionString: DEDICATED_FAKE,
    });
    expect(reads).toEqual(["HYPERDRIVE_DEDICATED"]);
  });

  it("maps exactly the two tiers, to two different bindings", () => {
    expect(DATABASE_BY_TIER).toEqual({ shared: "HYPERDRIVE", dedicated: "HYPERDRIVE_DEDICATED" });
  });
});

describe("databaseFor fails closed", () => {
  for (const tier of ["enterprise", "gold", "", "SHARED", "toString", "__proto__", null, undefined, 1]) {
    it(`refuses the tier ${JSON.stringify(tier)} without reading any binding`, () => {
      const { env, reads } = fakeEnv({});
      expect(() => databaseFor(env, ctx(tier))).toThrow(/unknown tier/);
      expect(reads).toEqual([]);
    });
  }

  it("refuses a dedicated company when its binding is missing, and never falls back to shared", () => {
    const { env, reads } = fakeEnv({ dedicated: null });
    expect(() => databaseFor(env, ctx("dedicated"))).toThrow(/HYPERDRIVE_DEDICATED is missing/);
    expect(reads).not.toContain("HYPERDRIVE");
  });

  it("refuses a dedicated company when its binding's connection string is empty", () => {
    const { env, reads } = fakeEnv({ dedicated: "" });
    expect(() => databaseFor(env, ctx("dedicated"))).toThrow(/refusing to fall back/);
    expect(reads).not.toContain("HYPERDRIVE");
  });

  it("refuses a shared company when the shared binding is missing, and never uses the dedicated one", () => {
    const { env, reads } = fakeEnv({ shared: null });
    expect(() => databaseFor(env, ctx("shared"))).toThrow(/HYPERDRIVE is missing/);
    expect(reads).not.toContain("HYPERDRIVE_DEDICATED");
  });
});

describe("forTenant goes through the router", () => {
  it("rejects an unknown tier before opening any connection", async () => {
    const { env, reads } = fakeEnv({});
    let ran = false;
    await expect(
      forTenant(env, ctx("enterprise"), async () => {
        ran = true;
      }),
    ).rejects.toThrow(/unknown tier/);
    expect(ran).toBe(false);
    expect(reads).toEqual([]);
  });

  it("rejects a dedicated company with no dedicated binding, without touching the shared one", async () => {
    const { env, reads } = fakeEnv({ dedicated: null });
    await expect(forTenant(env, ctx("dedicated"), async () => 1)).rejects.toThrow(/refusing to fall back/);
    expect(reads).toEqual([]);
  });
});

describe("parseTier (the tier read from D1) fails closed", () => {
  it("accepts exactly shared and dedicated", () => {
    expect(parseTier("shared")).toBe("shared");
    expect(parseTier("dedicated")).toBe("dedicated");
  });

  it("refuses a missing tier instead of assuming shared", () => {
    expect(parseTier(null)).toBeNull();
    expect(parseTier(undefined)).toBeNull();
  });

  it("refuses the old name, unknown names and other types", () => {
    for (const raw of ["enterprise", "gold", "", "Shared", " shared", 0, true, {}]) {
      expect(parseTier(raw), JSON.stringify(raw)).toBeNull();
    }
  });
});
