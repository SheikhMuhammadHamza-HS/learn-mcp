import { z } from "zod";
import { forTenant } from "./db";
import type { TenantContext } from "./tenant";

// A company's playbook: its sales targets, product terms and sign-off steps,
// stored in Neon (company_playbook, migration 0011) under row-level security.
// The company-playbook skill is built from it on every request.
//
// Not cached in KV on purpose: the skill's published digest and the bytes a
// client reads next must come from the same data, and a cache that is up to a
// minute stale in another location could serve old bytes under a new digest.

// One line of plain text: no line breaks or other control characters, so an
// item can never start a new heading or break out of its quoted line in the
// skill. Trimmed and never empty.
const playbookLine = (max: number, what: string) =>
  z
    .string()
    .trim()
    .min(1, `${what} can't be empty.`)
    .max(max, `${what} must be ${max} characters or fewer.`)
    // Control characters are spelled out as ranges, not \p{Cc}: this pattern
    // is published in the tool's JSON Schema, and not every client's regex
    // engine reads Unicode property escapes.
    .regex(/^[^\u0000-\u001F\u007F-\u009F]*$/, `${what} must be one line of plain text, with no line breaks or control characters.`);

export const companyPlaybookSchema = z.object({
  monthlyRevenueTarget: z
    .number()
    .min(0)
    .max(1_000_000_000)
    .nullable()
    .describe("The company's revenue target for one month, in its own currency (see get_company_settings), or null for none."),
  salesTargets: z
    .array(playbookLine(160, "A sales target"))
    .max(5)
    .describe("Up to 5 other sales targets, one short line each, e.g. 'Grow repeat orders from pharmacies by 10% this quarter'."),
  productTerms: z
    .array(playbookLine(200, "A product term"))
    .max(10)
    .describe("Up to 10 product terms, one line each, e.g. 'Cold-chain boxes ship only on weekdays'."),
  signOffSteps: z
    .array(playbookLine(200, "A sign-off step"))
    .max(8)
    .describe("Up to 8 sign-off steps for a large order, in order, one line each, e.g. 'Finance approves any order over the large-sale threshold'."),
});

export type CompanyPlaybook = z.infer<typeof companyPlaybookSchema>;

interface PlaybookRow {
  monthly_revenue_target: string | null;
  sales_targets: string[];
  product_terms: string[];
  sign_off_steps: string[];
}

function fromRow(row: PlaybookRow): CompanyPlaybook {
  return {
    monthlyRevenueTarget: row.monthly_revenue_target === null ? null : Number(row.monthly_revenue_target),
    salesTargets: row.sales_targets,
    productTerms: row.product_terms,
    signOffSteps: row.sign_off_steps,
  };
}

const SELECT_PLAYBOOK =
  "select monthly_revenue_target, sales_targets, product_terms, sign_off_steps from company_playbook where org_id = $1";

/** The caller's company's playbook, read from Neon now, or undefined if its admin never set one. */
export async function getPlaybook(tenant: TenantContext): Promise<CompanyPlaybook | undefined> {
  return forTenant(tenant, async (client) => {
    const { rows } = await client.query<PlaybookRow>(SELECT_PLAYBOOK, [tenant.orgId]);
    return rows[0] ? fromRow(rows[0]) : undefined;
  });
}

/** Changes the given fields, keeps the rest, and returns the whole new playbook. */
export async function updatePlaybook(tenant: TenantContext, patch: Partial<CompanyPlaybook>): Promise<CompanyPlaybook> {
  return forTenant(tenant, async (client) => {
    const { rows } = await client.query<PlaybookRow>(`${SELECT_PLAYBOOK} for update`, [tenant.orgId]);
    const current: CompanyPlaybook = rows[0]
      ? fromRow(rows[0])
      : { monthlyRevenueTarget: null, salesTargets: [], productTerms: [], signOffSteps: [] };
    const next: CompanyPlaybook = {
      monthlyRevenueTarget: patch.monthlyRevenueTarget !== undefined ? patch.monthlyRevenueTarget : current.monthlyRevenueTarget,
      salesTargets: patch.salesTargets ?? current.salesTargets,
      productTerms: patch.productTerms ?? current.productTerms,
      signOffSteps: patch.signOffSteps ?? current.signOffSteps,
    };
    await client.query(
      `insert into company_playbook (org_id, monthly_revenue_target, sales_targets, product_terms, sign_off_steps, updated_by)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (org_id) do update set
         monthly_revenue_target = excluded.monthly_revenue_target,
         sales_targets = excluded.sales_targets,
         product_terms = excluded.product_terms,
         sign_off_steps = excluded.sign_off_steps,
         updated_at = now(),
         updated_by = excluded.updated_by`,
      [tenant.orgId, next.monthlyRevenueTarget, next.salesTargets, next.productTerms, next.signOffSteps, tenant.userId],
    );
    return next;
  });
}
