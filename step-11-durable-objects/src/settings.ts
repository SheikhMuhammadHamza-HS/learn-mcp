import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db";
import { tenantKey, type TenantContext } from "./tenant";

// A company's own settings. Stored in Neon (row-level security, in the
// company's own database), and cached in Workers KV under the company's
// key so a read normally never leaves the edge.

export const companySettingsSchema = z.object({
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/, "Use a three-letter ISO currency code in capitals, for example USD or PKR.")
    .describe("The company's currency, as a three-letter ISO code such as USD or PKR."),
  fiscalYearStartMonth: z
    .number()
    .int()
    .min(1)
    .max(12)
    .describe("The month the company's fiscal year starts: 1 for January up to 12 for December."),
  salesThreshold: z
    .number()
    .min(0)
    .max(1_000_000_000)
    .describe("An order total at or above this amount counts as a large sale, in the company's currency."),
});

export type CompanySettings = z.infer<typeof companySettingsSchema>;

/** What a company without a settings row gets. */
export const DEFAULT_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThreshold: 1000,
};

// KV is eventually consistent across locations, so a cleared entry can
// still be served for up to about a minute elsewhere. A short life bounds
// how long a stale value can survive if a clear is ever missed.
const CACHE_SECONDS = 300;

export function settingsCacheKey(tenant: Pick<TenantContext, "orgId">): string {
  return tenantKey(tenant, "settings");
}

function parseCached(raw: string | null): CompanySettings | undefined {
  if (!raw) return undefined;
  try {
    const parsed = companySettingsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The company's settings: from KV when cached, else from Neon (then cached). */
export async function getSettings(tenant: TenantContext): Promise<{ settings: CompanySettings; source: "cache" | "database" }> {
  const key = settingsCacheKey(tenant);
  const cached = parseCached(await env.SETTINGS.get(key));
  if (cached) return { settings: cached, source: "cache" };

  const settings = await forTenant(tenant, async (client) => {
    const { rows } = await client.query<{ currency: string; fiscal_year_start_month: number; sales_threshold: string }>(
      "select currency, fiscal_year_start_month, sales_threshold from company_settings where org_id = $1",
      [tenant.orgId],
    );
    const row = rows[0];
    if (!row) return DEFAULT_SETTINGS;
    return {
      currency: row.currency,
      fiscalYearStartMonth: row.fiscal_year_start_month,
      salesThreshold: Number(row.sales_threshold),
    };
  });
  await env.SETTINGS.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
  return { settings, source: "database" };
}

/** Changes the given fields, keeps the rest, and clears the cache entry. Returns the new settings. */
export async function updateSettings(tenant: TenantContext, patch: Partial<CompanySettings>): Promise<CompanySettings> {
  const updated = await forTenant(tenant, async (client) => {
    const { rows } = await client.query<{ currency: string; fiscal_year_start_month: number; sales_threshold: string }>(
      "select currency, fiscal_year_start_month, sales_threshold from company_settings where org_id = $1 for update",
      [tenant.orgId],
    );
    const current: CompanySettings = rows[0]
      ? {
          currency: rows[0].currency,
          fiscalYearStartMonth: rows[0].fiscal_year_start_month,
          salesThreshold: Number(rows[0].sales_threshold),
        }
      : DEFAULT_SETTINGS;
    const next: CompanySettings = {
      currency: patch.currency ?? current.currency,
      fiscalYearStartMonth: patch.fiscalYearStartMonth ?? current.fiscalYearStartMonth,
      salesThreshold: patch.salesThreshold ?? current.salesThreshold,
    };
    await client.query(
      `insert into company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
       values ($1, $2, $3, $4, $5)
       on conflict (org_id) do update set
         currency = excluded.currency,
         fiscal_year_start_month = excluded.fiscal_year_start_month,
         sales_threshold = excluded.sales_threshold,
         updated_at = now(),
         updated_by = excluded.updated_by`,
      [tenant.orgId, next.currency, next.fiscalYearStartMonth, next.salesThreshold, tenant.userId],
    );
    return next;
  });
  // After the commit, so a reader can never re-cache the old value from
  // Neon after the delete and before the new row is visible.
  await env.SETTINGS.delete(settingsCacheKey(tenant));
  return updated;
}
