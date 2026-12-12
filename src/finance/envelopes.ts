import { randomUUID } from "node:crypto";
import type { Database } from "../db/database.js";
import { inTransaction } from "../db/database.js";
import { audit, type Actor } from "../auth/auth.js";
import { AppError } from "../errors.js";
import { getCurrencyInfo } from "./currency.js";

export type EnvelopeInput = {
  name: string;
  category: string;
  periodMonth: string;
  currency: string;
  limitMinor: number;
};

function validateEnvelope(input: EnvelopeInput): void {
  getCurrencyInfo(input.currency);
  if (!input.name.trim() || !input.category.trim() || input.name.length > 100 || input.category.length > 100) {
    throw new AppError(400, "ENVELOPE_INVALID", "Envelope name and category must contain 1 to 100 characters");
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.periodMonth)) {
    throw new AppError(400, "ENVELOPE_INVALID_PERIOD", "Envelope period must use YYYY-MM format");
  }
  if (!/^[A-Z]{3}$/.test(input.currency)) {
    throw new AppError(400, "ENVELOPE_INVALID_CURRENCY", "Currency must be a three-letter uppercase code");
  }
  if (!Number.isSafeInteger(input.limitMinor) || input.limitMinor <= 0) {
    throw new AppError(400, "ENVELOPE_INVALID_LIMIT", "Envelope limit must be a positive integer in minor currency units");
  }
}

export function createEnvelope(db: Database, actor: Actor, input: EnvelopeInput): string {
  validateEnvelope(input);
  const id = randomUUID();
  inTransaction(db, () => {
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO budget_envelopes
      (id, name, category, period_month, currency, limit_minor, created_by, created_at, updated_at, workspace_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.name.trim(), input.category.trim(), input.periodMonth, input.currency, input.limitMinor, actor.id, now, now, actor.workspaceId);
    audit(db, actor, "budget_envelope_created", "budget_envelope", id, null, input);
  });
  return id;
}

export function updateEnvelope(db: Database, actor: Actor, id: string, patch: Partial<EnvelopeInput>): void {
  inTransaction(db, () => {
    const before = db.prepare(`SELECT id, name, category, period_month, currency, limit_minor
      FROM budget_envelopes WHERE id = ? AND workspace_id = ?`)
      .get(id, actor.workspaceId) as { id: string; name: string; category: string; period_month: string; currency: string; limit_minor: number } | undefined;
    if (!before) throw new AppError(404, "ENVELOPE_NOT_FOUND", `Envelope ${id} was not found`);
    const updated: EnvelopeInput = {
      name: patch.name ?? before.name,
      category: patch.category ?? before.category,
      periodMonth: patch.periodMonth ?? before.period_month,
      currency: patch.currency ?? before.currency,
      limitMinor: patch.limitMinor ?? before.limit_minor
    };
    validateEnvelope(updated);
    db.prepare(`UPDATE budget_envelopes SET name = ?, category = ?, period_month = ?, currency = ?,
      limit_minor = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`)
      .run(updated.name.trim(), updated.category.trim(), updated.periodMonth, updated.currency,
        updated.limitMinor, new Date().toISOString(), id, actor.workspaceId);
    audit(db, actor, "budget_envelope_updated", "budget_envelope", id, before, updated);
  });
}

export function listEnvelopes(db: Database, search = "", periodMonth = "", currency = "", workspaceId = 1): unknown[] {
  return db.prepare(`SELECT b.id, b.name, b.category, b.period_month, b.currency, b.limit_minor,
      COALESCE(SUM(CASE WHEN t.id IS NOT NULL THEN e.debit_minor ELSE 0 END), 0) AS spent_minor,
      b.limit_minor - COALESCE(SUM(CASE WHEN t.id IS NOT NULL THEN e.debit_minor ELSE 0 END), 0) AS remaining_minor,
      CASE
        WHEN COALESCE(SUM(CASE WHEN t.id IS NOT NULL THEN e.debit_minor ELSE 0 END), 0) > b.limit_minor THEN 'over_budget'
        WHEN COALESCE(SUM(CASE WHEN t.id IS NOT NULL THEN e.debit_minor ELSE 0 END), 0) = b.limit_minor THEN 'complete'
        ELSE 'within_budget'
      END AS status
    FROM budget_envelopes b
    LEFT JOIN ledger_entries e ON lower(trim(e.category)) = lower(trim(b.category))
      AND e.currency = b.currency AND e.debit_minor > 0 AND e.workspace_id = b.workspace_id
    LEFT JOIN transactions t ON t.id = e.transaction_id AND t.workspace_id = b.workspace_id AND t.status = 'posted'
      AND t.kind = 'expense'
      AND substr(t.occurred_at, 1, 7) = b.period_month
    WHERE b.workspace_id = ? AND (? = '' OR b.name LIKE '%' || ? || '%' OR b.category LIKE '%' || ? || '%')
      AND (? = '' OR b.period_month = ?) AND (? = '' OR b.currency = ?)
    GROUP BY b.id ORDER BY b.period_month DESC, b.category, b.name`)
    .all(workspaceId, search, search, search, periodMonth, periodMonth, currency, currency);
}

export function listEnvelopeCategories(db: Database, workspaceId = 1): string[] {
  return (db.prepare(`SELECT category FROM budget_envelopes
    WHERE workspace_id = ? GROUP BY category COLLATE NOCASE ORDER BY category COLLATE NOCASE`)
    .all(workspaceId) as Array<{ category: string }>)
    .map((row) => row.category);
}
