import { z } from "zod";
import { forTenant, tenantKey, tenantLog, codeOf, type TenantContext } from "./tenant";

// ---------- Company settings (step 7, phase 3) ----------
//
// Neon (company_settings, migration 008) is the source of truth, under row-level security like
// every business table. Workers KV is a read cache in front of it, one entry per company under
// tenantKey(tenant, "settings") = "org:<orgId>:settings". The company always comes from the
// TenantContext, never from tool input, so a company can only read or clear its own entry.

// One schema for the values: it gives the TypeScript type, the runtime check on tool input and
// on anything read back from KV, and the JSON Schema the model sees.
export const settingsValuesSchema = z.object({
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/, "currency must be a three-letter ISO 4217 code in capitals, for example PKR or USD")
    .describe("Three-letter ISO 4217 currency code, for example PKR, USD or EUR"),
  fiscalYearStartMonth: z
    .number().int().min(1).max(12)
    .describe("Month the fiscal year starts, 1 (January) to 12 (December)"),
  salesThreshold: z
    .number().min(0).max(999_999_999_999)
    .describe("Order total above which a sale counts as large, in the company's currency, 0 or more"),
});
export type SettingsValues = z.infer<typeof settingsValuesSchema>;

// A company that never saved settings gets these. They are not written to Neon until an admin
// changes something, so a company that only reads never creates a row.
export const DEFAULT_SETTINGS: SettingsValues = { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 0 };

export const settingsSchema = settingsValuesSchema.extend({
  isDefault: z.boolean().describe("true if the company has never saved settings and these are the defaults"),
});
export type Settings = z.infer<typeof settingsSchema>;

// What a KV entry holds. orgId is stored too, and checked on every read: if an entry ever
// held another company's values (a bug in key building, a bad hand edit), it is ignored, not
// served. Defence in depth; tenantKey is the first wall.
const cacheEntrySchema = z.object({ orgId: z.string(), settings: settingsSchema });

// Long enough to save Neon a round trip on most reads, short enough that a change made in
// another region (where the KV delete may take up to a minute to arrive) is not stale for long.
const CACHE_TTL_SECONDS = 300;

function cacheKey(tenant: TenantContext): string {
  return tenantKey(tenant, "settings");
}

type SettingsRow = { currency: string; fiscal_year_start_month: number; sales_threshold: number };

function fromRow(row: SettingsRow | undefined): Settings {
  if (!row) return { ...DEFAULT_SETTINGS, isDefault: true };
  return settingsSchema.parse({
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    salesThreshold: row.sales_threshold,
    isDefault: false,
  });
}

// numeric comes back from pg as text, so cast to float8 for a plain number.
const SELECT_SETTINGS_SQL = `
  select currency, fiscal_year_start_month, sales_threshold::float8 as sales_threshold
  from company_settings
  where org_id = $1`;

async function readFromNeon(env: Env, tenant: TenantContext): Promise<Settings> {
  return forTenant(env, tenant, async (db) => {
    const r = await db.query<SettingsRow>(SELECT_SETTINGS_SQL, [tenant.orgId]);
    return fromRow(r.rows[0]);
  });
}

async function readFromCache(env: Env, tenant: TenantContext): Promise<Settings | null> {
  let raw: string | null;
  try {
    raw = await env.TENANT_KV.get(cacheKey(tenant));
  } catch (e) {
    // A cache that can't be read is a miss, not a failure: Neon still answers.
    tenantLog(tenant, "warn", `settings cache read failed, code: ${codeOf(e)}`);
    return null;
  }
  if (raw === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const entry = cacheEntrySchema.safeParse(parsed);
  if (!entry.success || entry.data.orgId !== tenant.orgId) {
    tenantLog(tenant, "warn", "settings cache entry ignored: invalid or not this company's");
    return null;
  }
  return entry.data.settings;
}

async function writeToCache(env: Env, tenant: TenantContext, settings: Settings): Promise<void> {
  try {
    const entry = JSON.stringify({ orgId: tenant.orgId, settings });
    await env.TENANT_KV.put(cacheKey(tenant), entry, { expirationTtl: CACHE_TTL_SECONDS });
  } catch (e) {
    tenantLog(tenant, "warn", `settings cache write failed, code: ${codeOf(e)}`);
  }
}

// Read: KV first, then Neon (and fill KV for next time).
export async function getSettings(
  env: Env,
  tenant: TenantContext,
): Promise<{ settings: Settings; source: "cache" | "database" }> {
  const cached = await readFromCache(env, tenant);
  if (cached) return { settings: cached, source: "cache" };
  const settings = await readFromNeon(env, tenant);
  await writeToCache(env, tenant, settings);
  return { settings, source: "database" };
}

// Update: write Neon inside forTenant (row-level security's WITH CHECK refuses any other
// company's org_id), and only after the commit clear this company's KV entry. Clearing, not
// rewriting, means the next read always comes from Neon, so the cache can't hold a value that
// was never committed. Only the fields given change; the rest keep their current values.
// Returns the values before and after, so a change can be set back.
export async function updateSettings(
  env: Env,
  tenant: TenantContext,
  changes: Partial<SettingsValues>,
): Promise<{ previous: Settings; settings: Settings }> {
  const result = await forTenant(env, tenant, async (db) => {
    // FOR UPDATE: two admins saving at once are applied one after the other, not lost.
    const current = await db.query<SettingsRow>(`${SELECT_SETTINGS_SQL} for update`, [tenant.orgId]);
    const previous = fromRow(current.rows[0]);
    const next = settingsValuesSchema.parse({
      currency: changes.currency ?? previous.currency,
      fiscalYearStartMonth: changes.fiscalYearStartMonth ?? previous.fiscalYearStartMonth,
      salesThreshold: changes.salesThreshold ?? previous.salesThreshold,
    });
    const saved = await db.query<SettingsRow>(
      `insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by, updated_at)
       values ($1, $2, $3, $4, $5, now())
       on conflict (org_id) do update
         set currency = excluded.currency,
             fiscal_year_start_month = excluded.fiscal_year_start_month,
             sales_threshold = excluded.sales_threshold,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at
       returning currency, fiscal_year_start_month, sales_threshold::float8 as sales_threshold`,
      [tenant.orgId, next.currency, next.fiscalYearStartMonth, next.salesThreshold, tenant.userId],
    );
    return { previous, settings: fromRow(saved.rows[0]) };
  });

  try {
    await env.TENANT_KV.delete(cacheKey(tenant));
  } catch (e) {
    // The change is committed; the old entry expires within CACHE_TTL_SECONDS at worst.
    tenantLog(tenant, "warn", `settings cache clear failed, code: ${codeOf(e)}`);
  }
  tenantLog(tenant, "info", "company settings updated");
  return result;
}
