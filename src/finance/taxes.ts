import type { Database } from "../db/database.js";
import { inTransaction } from "../db/database.js";
import { audit, type Actor } from "../auth/auth.js";
import { AppError } from "../errors.js";

export const TAX_BUCKETS = [
  "deductible_expense",
  "non_deductible_expense",
  "taxable_income",
  "tax_exempt_income"
] as const;
export type TaxBucket = (typeof TAX_BUCKETS)[number];

function assertYearMonth(yearMonth: string): void {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth)) {
    throw new AppError(400, "VALIDATION_ERROR", "Month must use YYYY-MM format");
  }
}

export function listTaxCategoryMappings(db: Database, workspaceId = 1): unknown[] {
  return db.prepare(`SELECT category, bucket, updated_at AS updatedAt
    FROM tax_category_mappings WHERE workspace_id = ? ORDER BY category COLLATE NOCASE`).all(workspaceId);
}

export function mapTaxCategory(db: Database, actor: Actor, category: string, bucket: TaxBucket): void {
  const normalized = category.trim();
  if (!normalized || normalized.length > 100) {
    throw new AppError(400, "TAX_CATEGORY_INVALID", "Tax category must contain 1 to 100 characters");
  }
  if (!TAX_BUCKETS.includes(bucket)) {
    throw new AppError(400, "TAX_BUCKET_INVALID", "Choose a supported tax bucket");
  }
  const categoryKey = normalized.toLocaleLowerCase("en-US");
  inTransaction(db, () => {
    const before = db.prepare("SELECT category, bucket FROM tax_category_mappings WHERE category_key = ? AND workspace_id = ?")
      .get(categoryKey, actor.workspaceId) as { category: string; bucket: string } | undefined;
    const updatedAt = new Date().toISOString();
    db.prepare(`INSERT INTO tax_category_mappings
      (category_key, category, bucket, created_by, updated_at, workspace_id)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, category_key) DO UPDATE
      SET category = excluded.category, bucket = excluded.bucket, updated_at = excluded.updated_at`)
      .run(categoryKey, normalized, bucket, actor.id, updatedAt, actor.workspaceId);
    audit(db, actor, "tax_category_mapped", "tax_category", categoryKey, before ?? null, {
      category: normalized, bucket, updatedAt
    });
  });
}

export function summarizeTaxCategories(db: Database, yearMonth: string, workspaceId = 1) {
  assertYearMonth(yearMonth);
  const rows = db.prepare(`SELECT m.category, m.bucket, e.currency,
      SUM(CASE WHEN a.type = 'income' THEN e.credit_minor - e.debit_minor
        ELSE e.debit_minor - e.credit_minor END) AS amountMinor,
      COUNT(DISTINCT t.id) AS transactionCount
    FROM ledger_entries e
    JOIN transactions t ON t.id = e.transaction_id AND t.workspace_id = e.workspace_id AND t.status = 'posted'
    JOIN chart_accounts a ON a.id = e.account_id AND a.workspace_id = e.workspace_id
    JOIN tax_category_mappings m ON m.category_key = lower(trim(e.category)) AND m.workspace_id = t.workspace_id
    WHERE e.category IS NOT NULL AND e.workspace_id = ? AND substr(t.occurred_at, 1, 7) = ? AND t.workspace_id = ?
      AND ((a.type = 'expense' AND m.bucket IN ('deductible_expense', 'non_deductible_expense'))
        OR (a.type = 'income' AND m.bucket IN ('taxable_income', 'tax_exempt_income')))
    GROUP BY m.category_key, m.category, m.bucket, e.currency
    ORDER BY e.currency, m.bucket, m.category COLLATE NOCASE`).all(workspaceId, yearMonth, workspaceId) as Array<{
      category: string;
      bucket: TaxBucket;
      currency: string;
      amountMinor: number;
      transactionCount: number;
    }>;
  const grouped = new Map<string, Record<string, number | string>>();
  for (const row of rows) {
    const totals = grouped.get(row.currency) ?? {
      currency: row.currency,
      deductibleExpenseMinor: 0,
      nonDeductibleExpenseMinor: 0,
      taxableIncomeMinor: 0,
      taxExemptIncomeMinor: 0
    };
    const key = {
      deductible_expense: "deductibleExpenseMinor",
      non_deductible_expense: "nonDeductibleExpenseMinor",
      taxable_income: "taxableIncomeMinor",
      tax_exempt_income: "taxExemptIncomeMinor"
    }[row.bucket];
    totals[key] = Number(totals[key]) + row.amountMinor;
    grouped.set(row.currency, totals);
  }
  return { yearMonth, rows, totalsByCurrency: [...grouped.values()] };
}
