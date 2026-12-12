import { randomUUID } from "node:crypto";
import type { Database } from "../db/database.js";
import { inTransaction } from "../db/database.js";
import { audit, type Actor } from "../auth/auth.js";
import { AppError } from "../errors.js";
import { postBalancedEntries } from "./ledger.js";

export type Frequency = "daily" | "weekly" | "monthly";
export type RecurringInput = {
  name: string;
  kind: "income" | "expense";
  walletId: number;
  amountMinor: number;
  description: string;
  frequency: Frequency;
  startDate: string;
  endDate: string | null;
};
type Rule = RecurringInput & { id: string; nextRunDate: string; status: "active" | "paused" | "completed"; createdBy: number };

function assertDate(value: string, field: string): void {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new AppError(400, "RECURRING_INVALID_DATE", `${field} must be a valid YYYY-MM-DD date`);
  }
}

function validateInput(input: RecurringInput): void {
  if (!input.name.trim() || input.name.length > 100 || !input.description.trim() || input.description.length > 200) {
    throw new AppError(400, "RECURRING_INVALID", "Rule name and description must be non-empty and within their length limits");
  }
  if (!["income", "expense"].includes(input.kind) || !["daily", "weekly", "monthly"].includes(input.frequency)) {
    throw new AppError(400, "RECURRING_INVALID", "Recurring transaction kind or frequency is invalid");
  }
  if (!Number.isSafeInteger(input.walletId) || input.walletId <= 0) {
    throw new AppError(400, "RECURRING_INVALID_WALLET", "Recurring rule requires a valid wallet");
  }
  assertDate(input.startDate, "Start date");
  if (input.endDate !== null) {
    assertDate(input.endDate, "End date");
    if (input.endDate < input.startDate) throw new AppError(400, "RECURRING_INVALID_DATE_RANGE", "End date cannot be before start date");
  }
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new AppError(400, "LEDGER_INVALID_AMOUNT", "Recurring amount must be a positive integer in minor currency units");
  }
}

function fromRow(row: Record<string, unknown>): Rule {
  return {
    id: String(row.id),
    name: String(row.name),
    kind: row.kind as "income" | "expense",
    walletId: Number(row.wallet_id),
    amountMinor: Number(row.amount_minor),
    description: String(row.description),
    frequency: row.frequency as Frequency,
    startDate: String(row.start_date),
    endDate: row.end_date === null ? null : String(row.end_date),
    nextRunDate: String(row.next_run_date),
    status: row.status as Rule["status"],
    createdBy: Number(row.created_by)
  };
}

function getRule(db: Database, id: string, workspaceId = 1): Rule {
  const row = db.prepare("SELECT * FROM recurring_rules WHERE id = ? AND workspace_id = ?")
    .get(id, workspaceId) as Record<string, unknown> | undefined;
  if (!row) throw new AppError(404, "RECURRING_RULE_NOT_FOUND", `Recurring rule ${id} was not found`);
  return fromRow(row);
}

function plusDays(dateText: string, days: number): string {
  const date = new Date(`${dateText}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function nextOccurrence(rule: Pick<Rule, "frequency" | "startDate">, current: string): string {
  if (rule.frequency === "daily") return plusDays(current, 1);
  if (rule.frequency === "weekly") return plusDays(current, 7);
  const currentDate = new Date(`${current}T00:00:00.000Z`);
  const startDay = Number(rule.startDate.slice(8, 10));
  const targetMonth = new Date(Date.UTC(currentDate.getUTCFullYear(), currentDate.getUTCMonth() + 1, 1));
  const year = targetMonth.getUTCFullYear();
  const month = targetMonth.getUTCMonth() + 1;
  const targetLastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, "0")}-${String(Math.min(startDay, targetLastDay)).padStart(2, "0")}`;
}

function publicRule(rule: Rule): object {
  return {
    id: rule.id, name: rule.name, kind: rule.kind, walletId: rule.walletId, amountMinor: rule.amountMinor,
    description: rule.description, frequency: rule.frequency, startDate: rule.startDate,
    endDate: rule.endDate, nextRunDate: rule.nextRunDate, status: rule.status
  };
}

export function createRecurringRule(db: Database, actor: Actor, input: RecurringInput): string {
  validateInput(input);
  const wallet = db.prepare("SELECT id FROM wallets WHERE id = ? AND workspace_id = ? AND is_archived = 0")
    .get(input.walletId, actor.workspaceId);
  if (!wallet) throw new AppError(404, "WALLET_NOT_FOUND", `Wallet ${input.walletId} was not found`);
  const id = randomUUID();
  inTransaction(db, () => {
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO recurring_rules
      (id, name, kind, wallet_id, amount_minor, description, frequency, start_date, end_date,
       next_run_date, status, created_by, created_at, updated_at, workspace_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`)
      .run(id, input.name, input.kind, input.walletId, input.amountMinor, input.description,
        input.frequency, input.startDate, input.endDate, input.startDate, actor.id, now, now, actor.workspaceId);
    audit(db, actor, "recurring_rule_created", "recurring_rule", id, null, input);
  });
  return id;
}

export function updateRecurringRule(db: Database, actor: Actor, id: string, patch: Partial<RecurringInput>): void {
  inTransaction(db, () => {
    const before = getRule(db, id, actor.workspaceId);
    if (before.status === "completed") throw new AppError(409, "RECURRING_RULE_COMPLETED", "Completed recurring rules cannot be edited");
    const updated: RecurringInput = {
      name: patch.name ?? before.name,
      kind: patch.kind ?? before.kind,
      walletId: patch.walletId ?? before.walletId,
      amountMinor: patch.amountMinor ?? before.amountMinor,
      description: patch.description ?? before.description,
      frequency: patch.frequency ?? before.frequency,
      startDate: patch.startDate ?? before.startDate,
      endDate: patch.endDate === undefined ? before.endDate : patch.endDate
    };
    validateInput(updated);
    if (!db.prepare("SELECT 1 FROM wallets WHERE id = ? AND workspace_id = ? AND is_archived = 0")
      .get(updated.walletId, actor.workspaceId)) {
      throw new AppError(404, "WALLET_NOT_FOUND", `Wallet ${updated.walletId} was not found`);
    }
    const nextRunDate = patch.startDate ? updated.startDate : before.nextRunDate;
    const status = updated.endDate !== null && nextRunDate > updated.endDate ? "completed" : before.status;
    db.prepare(`UPDATE recurring_rules SET name = ?, kind = ?, wallet_id = ?, amount_minor = ?, description = ?,
      frequency = ?, start_date = ?, end_date = ?, next_run_date = ?, status = ?, updated_at = ?
      WHERE id = ? AND workspace_id = ?`)
      .run(updated.name, updated.kind, updated.walletId, updated.amountMinor, updated.description, updated.frequency,
        updated.startDate, updated.endDate, nextRunDate, status, new Date().toISOString(), id, actor.workspaceId);
    audit(db, actor, "recurring_rule_updated", "recurring_rule", id, publicRule(before), { ...updated, nextRunDate, status });
  });
}

export function setRecurringRuleStatus(db: Database, actor: Actor, id: string, status: "paused" | "active"): void {
  inTransaction(db, () => {
    const before = getRule(db, id, actor.workspaceId);
    if (before.status === "completed") throw new AppError(409, "RECURRING_RULE_COMPLETED", "Completed recurring rules cannot be changed");
    const nextStatus = status === "active" && before.endDate !== null && before.nextRunDate > before.endDate ? "completed" : status;
    if (nextStatus === "completed") throw new AppError(409, "RECURRING_RULE_COMPLETED", "No scheduled occurrences remain for this rule");
    db.prepare("UPDATE recurring_rules SET status = ?, updated_at = ? WHERE id = ? AND workspace_id = ?")
      .run(nextStatus, new Date().toISOString(), id, actor.workspaceId);
    audit(db, actor, status === "paused" ? "recurring_rule_paused" : "recurring_rule_resumed", "recurring_rule",
      id, publicRule(before), { ...publicRule(before), status: nextStatus });
  });
}

export function listRecurringRules(db: Database, search = "", status = "", workspaceId = 1): unknown[] {
  const rows = db.prepare(`SELECT * FROM recurring_rules
    WHERE workspace_id = ? AND (? = '' OR name LIKE '%' || ? || '%' OR description LIKE '%' || ? || '%')
      AND (? = '' OR status = ?)
    ORDER BY next_run_date, created_at`).all(workspaceId, search, search, search, status, status) as Array<Record<string, unknown>>;
  return rows.map((row) => publicRule(fromRow(row)));
}

export function previewRecurringRule(db: Database, id: string, throughDate: string, limit = 20, workspaceId = 1): string[] {
  assertDate(throughDate, "Preview end date");
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new AppError(400, "RECURRING_INVALID_LIMIT", "Preview limit must be from 1 to 1000");
  }
  const rule = getRule(db, id, workspaceId);
  const dates: string[] = [];
  let date = rule.nextRunDate;
  while (date <= throughDate && dates.length < limit && (rule.endDate === null || date <= rule.endDate)) {
    dates.push(date);
    date = nextOccurrence(rule, date);
  }
  return dates;
}

function postOccurrence(db: Database, actor: Actor, rule: Rule, occurrenceDate: string): string {
  const wallet = db.prepare(`SELECT id, currency, ledger_account_id FROM wallets
    WHERE id = ? AND workspace_id = ? AND is_archived = 0`)
    .get(rule.walletId, actor.workspaceId) as
    | { id: number; currency: string; ledger_account_id: number }
    | undefined;
  if (!wallet) throw new AppError(404, "WALLET_NOT_FOUND", `Wallet ${rule.walletId} was not found`);
  const accountType = rule.kind === "income" ? "income" : "expense";
  const account = db.prepare("SELECT id FROM chart_accounts WHERE type = ? AND workspace_id = ? ORDER BY code LIMIT 1")
    .get(accountType, actor.workspaceId) as { id: number } | undefined;
  if (!account) throw new AppError(500, "LEDGER_ACCOUNT_MISSING", `${accountType} account is not configured`);
  const entries = rule.kind === "income"
    ? [
      { accountId: wallet.ledger_account_id, debit: rule.amountMinor, credit: 0, currency: wallet.currency, memo: rule.description },
      { accountId: account.id, debit: 0, credit: rule.amountMinor, currency: wallet.currency, memo: rule.description }
    ]
    : [
      { accountId: account.id, debit: rule.amountMinor, credit: 0, currency: wallet.currency, memo: rule.description },
      { accountId: wallet.ledger_account_id, debit: 0, credit: rule.amountMinor, currency: wallet.currency, memo: rule.description }
    ];
  return postBalancedEntries(db, actor, rule.kind, `${rule.description} (${rule.name})`,
    `${occurrenceDate}T12:00:00.000Z`, entries);
}

export function runRecurringRules(
  db: Database,
  actor: Actor,
  throughDate: string,
  limit = 100,
  ruleId?: string
): { posted: number; skipped: number; remainingDue: number } {
  assertDate(throughDate, "Run-through date");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new AppError(400, "RECURRING_INVALID_LIMIT", "Run limit must be from 1 to 100");
  }
  const ruleIds = ruleId
    ? [ruleId]
  : (db.prepare(`SELECT id FROM recurring_rules WHERE workspace_id = ? AND status = 'active'
    AND next_run_date <= ? ORDER BY next_run_date, id`)
    .all(actor.workspaceId, throughDate) as Array<{ id: string }>).map((rule) => rule.id);
  let posted = 0;
  let skipped = 0;
  for (const id of ruleIds) {
    while (posted + skipped < limit) {
      const rule = getRule(db, id, actor.workspaceId);
      if (rule.status !== "active" || rule.nextRunDate > throughDate ||
          (rule.endDate !== null && rule.nextRunDate > rule.endDate)) {
        if (rule.status === "active" && rule.endDate !== null && rule.nextRunDate > rule.endDate) {
          inTransaction(db, () => db.prepare(`UPDATE recurring_rules SET status = 'completed', updated_at = ?
            WHERE id = ? AND workspace_id = ?`).run(new Date().toISOString(), id, actor.workspaceId));
        }
        break;
      }
      const occurrence = rule.nextRunDate;
      inTransaction(db, () => {
        const alreadyRun = db.prepare(`SELECT transaction_id FROM recurring_runs
          WHERE rule_id = ? AND occurrence_date = ? AND workspace_id = ?`)
          .get(id, occurrence, actor.workspaceId) as { transaction_id: string } | undefined;
        if (alreadyRun) {
          const nextDate = nextOccurrence(rule, occurrence);
          const status = rule.endDate !== null && nextDate > rule.endDate ? "completed" : "active";
          db.prepare(`UPDATE recurring_rules SET next_run_date = ?, status = ?, updated_at = ?
            WHERE id = ? AND workspace_id = ?`)
            .run(nextDate, status, new Date().toISOString(), id, actor.workspaceId);
          audit(db, actor, "recurring_occurrence_skipped", "recurring_rule", id, { occurrenceDate: occurrence }, { reason: "already_posted" });
          skipped++;
          return;
        }
        const transactionId = postOccurrence(db, actor, rule, occurrence);
        db.prepare(`INSERT INTO recurring_runs (rule_id, occurrence_date, transaction_id, created_at, workspace_id)
          VALUES (?, ?, ?, ?, ?)`).run(id, occurrence, transactionId, new Date().toISOString(), actor.workspaceId);
        const nextDate = nextOccurrence(rule, occurrence);
        const status = rule.endDate !== null && nextDate > rule.endDate ? "completed" : "active";
        db.prepare(`UPDATE recurring_rules SET next_run_date = ?, status = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`)
          .run(nextDate, status, new Date().toISOString(), id, actor.workspaceId);
        audit(db, actor, "recurring_occurrence_posted", "recurring_rule", id, null,
          { occurrenceDate: occurrence, transactionId });
        posted++;
      });
    }
    if (posted + skipped >= limit) break;
  }
  const remainingDue = Number(db.prepare(`SELECT COUNT(*) AS count FROM recurring_rules
    WHERE workspace_id = ? AND status = 'active' AND next_run_date <= ?${ruleId ? " AND id = ?" : ""}`)
    .get(...(ruleId ? [actor.workspaceId, throughDate, ruleId] : [actor.workspaceId, throughDate]))!.count);
  return { posted, skipped, remainingDue };
}
