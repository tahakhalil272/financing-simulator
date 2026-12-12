import { randomUUID } from "node:crypto";
import type { Database } from "../db/database.js";
import { inTransaction } from "../db/database.js";
import { audit, type Actor } from "../auth/auth.js";
import { AppError } from "../errors.js";
import { postBalancedEntries } from "./ledger.js";
import { getCurrencyInfo } from "./currency.js";

type Goal = { id: string; name: string; target_minor: number; currency: string; target_date: string | null; account_id: number };

function goalById(db: Database, id: string, workspaceId = 1): Goal {
  const goal = db.prepare(`SELECT g.id, g.name, g.target_minor, g.currency, g.target_date, ga.account_id
    FROM goals g JOIN goal_accounts ga ON ga.goal_id = g.id
    WHERE g.id = ? AND g.workspace_id = ?`).get(id, workspaceId) as Goal | undefined;
  if (!goal) throw new AppError(404, "GOAL_NOT_FOUND", `Savings goal ${id} was not found`);
  return goal;
}

function validDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function createSavingsGoal(
  db: Database,
  actor: Actor,
  name: string,
  targetMinor: number,
  currency: string,
  targetDate: string | null
): string {
  if (!name.trim() || name.length > 100) throw new AppError(400, "GOAL_INVALID", "Goal name must contain 1 to 100 characters");
  if (!Number.isSafeInteger(targetMinor) || targetMinor <= 0) {
    throw new AppError(400, "GOAL_INVALID_TARGET", "Goal target must be a positive integer in minor currency units");
  }
  getCurrencyInfo(currency);
  if (!/^[A-Z]{3}$/.test(currency)) throw new AppError(400, "GOAL_INVALID_CURRENCY", "Currency must be a three-letter uppercase code");
  if (targetDate !== null && !validDate(targetDate)) throw new AppError(400, "GOAL_INVALID_DATE", "Target date must be a valid YYYY-MM-DD date");

  const id = randomUUID();
  const accountCode = `GOAL-${Buffer.from(id.slice(0, 16), "utf8").toString("hex")}`;
  inTransaction(db, () => {
    const now = new Date().toISOString();
    const account = db.prepare(`INSERT INTO chart_accounts (code, name, type, normal_balance, workspace_id)
      VALUES (?, ?, 'asset', 'debit', ?)`).run(`W${actor.workspaceId}-${accountCode}`, `Savings goal: ${name.trim()}`, actor.workspaceId);
    db.prepare(`INSERT INTO goals (id, name, target_minor, currency, target_date, created_by, created_at, workspace_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, name.trim(), targetMinor, currency, targetDate, actor.id, now, actor.workspaceId);
    db.prepare("INSERT INTO goal_accounts (goal_id, account_id, workspace_id) VALUES (?, ?, ?)")
      .run(id, Number(account.lastInsertRowid), actor.workspaceId);
    audit(db, actor, "savings_goal_created", "goal", id, null, { name: name.trim(), targetMinor, currency, targetDate });
  });
  return id;
}

export function listSavingsGoals(db: Database, search = "", status = "", workspaceId = 1): unknown[] {
  const rows = db.prepare(`SELECT g.id, g.name, g.target_minor, g.currency, g.target_date,
      COALESCE(SUM(CASE WHEN t.id IS NOT NULL THEN e.debit_minor - e.credit_minor ELSE 0 END), 0) AS saved_minor
    FROM goals g JOIN goal_accounts ga ON ga.goal_id = g.id AND ga.workspace_id = g.workspace_id
    LEFT JOIN ledger_entries e ON e.account_id = ga.account_id AND e.workspace_id = g.workspace_id
    LEFT JOIN transactions t ON t.id = e.transaction_id AND t.workspace_id = g.workspace_id AND t.status = 'posted'
    WHERE g.workspace_id = ? AND (? = '' OR g.name LIKE '%' || ? || '%')
    GROUP BY g.id ORDER BY g.target_date, g.name`)
    .all(workspaceId, search, search) as Array<{
      id: string; name: string; target_minor: number; currency: string; target_date: string | null; saved_minor: number
    }>;
  return rows.map((goal) => ({
    ...goal,
    remaining_minor: Math.max(0, goal.target_minor - goal.saved_minor),
    progress_percent: Math.min(100, Math.round(goal.saved_minor / goal.target_minor * 10000) / 100),
    status: goal.saved_minor >= goal.target_minor ? "completed" : "in_progress"
  })).filter((goal) => status === "" || goal.status === status);
}

export function moveGoalFunds(
  db: Database,
  actor: Actor,
  goalId: string,
  walletId: number,
  amountMinor: number,
  kind: "contribution" | "withdrawal"
): string {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new AppError(400, "LEDGER_INVALID_AMOUNT", "Goal movement must be a positive integer in minor currency units");
  }
  return inTransaction(db, () => {
    const goal = goalById(db, goalId, actor.workspaceId);
    const wallet = db.prepare(`SELECT id, currency, ledger_account_id FROM wallets
      WHERE id = ? AND workspace_id = ? AND is_archived = 0`)
      .get(walletId, actor.workspaceId) as
      | { id: number; currency: string; ledger_account_id: number }
      | undefined;
    if (!wallet) throw new AppError(404, "WALLET_NOT_FOUND", `Wallet ${walletId} was not found`);
    if (wallet.currency !== goal.currency) {
      throw new AppError(400, "GOAL_CURRENCY_MISMATCH", "Goal movements require a wallet with the goal currency");
    }
    if (kind === "withdrawal") {
      const saved = Number(db.prepare(`SELECT COALESCE(SUM(e.debit_minor - e.credit_minor), 0) AS balance
        FROM ledger_entries e JOIN transactions t ON t.id = e.transaction_id
        WHERE e.account_id = ? AND t.status = 'posted' AND t.workspace_id = ?`)
        .get(goal.account_id, actor.workspaceId)!.balance);
      if (amountMinor > saved) throw new AppError(409, "GOAL_INSUFFICIENT_FUNDS", "Withdrawal exceeds the current goal balance");
    }
    const occurredAt = new Date().toISOString();
    const description = kind === "contribution" ? `Savings goal contribution: ${goal.name}` : `Savings goal withdrawal: ${goal.name}`;
    const entries = kind === "contribution"
      ? [
        { accountId: goal.account_id, debit: amountMinor, credit: 0, currency: goal.currency, memo: description },
        { accountId: wallet.ledger_account_id, debit: 0, credit: amountMinor, currency: goal.currency, memo: description }
      ]
      : [
        { accountId: wallet.ledger_account_id, debit: amountMinor, credit: 0, currency: goal.currency, memo: description },
        { accountId: goal.account_id, debit: 0, credit: amountMinor, currency: goal.currency, memo: description }
      ];
    const transactionId = postBalancedEntries(db, actor, "transfer", description, occurredAt, entries);
    db.prepare(`INSERT INTO goal_movements
      (goal_id, wallet_id, transaction_id, kind, amount_minor, created_by, created_at, workspace_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(goalId, walletId, transactionId, kind, amountMinor, actor.id, occurredAt, actor.workspaceId);
    audit(db, actor, `goal_${kind}`, "goal", goalId, null, { transactionId, walletId, amountMinor });
    return transactionId;
  });
}

export function goalMovements(db: Database, goalId: string, workspaceId = 1): unknown[] {
  goalById(db, goalId, workspaceId);
  return db.prepare(`SELECT m.id, m.kind, m.amount_minor, m.wallet_id, m.transaction_id, m.created_at, w.name AS wallet_name
    FROM goal_movements m JOIN wallets w ON w.id = m.wallet_id AND w.workspace_id = m.workspace_id
    WHERE m.goal_id = ? AND m.workspace_id = ? ORDER BY m.id DESC`).all(goalId, workspaceId);
}
