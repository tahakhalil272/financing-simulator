import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../db/database.js";
import { inTransaction } from "../db/database.js";
import { audit, type Actor } from "../auth/auth.js";
import { AppError } from "../errors.js";
import { getCurrencyInfo } from "./currency.js";

type WalletRow = { id: number; name: string; currency: string; ledger_account_id: number };
type Entry = { accountId: number; debit: number; credit: number; currency: string; memo: string; category?: string };

function assertPositiveMinorUnits(amount: number): void {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new AppError(400, "LEDGER_INVALID_AMOUNT", "Amount must be a positive integer in minor currency units");
  }
}

function ensureMonthOpen(db: Database, occurredAt: string, workspaceId: number): void {
  const month = occurredAt.slice(0, 7);
  if (db.prepare("SELECT 1 FROM month_closures WHERE year_month = ? AND workspace_id = ?").get(month, workspaceId)) {
    throw new AppError(409, "PERIOD_CLOSED", `Accounting period ${month} is closed`);
  }
}

export function postBalancedEntries(
  db: Database,
  actor: Actor,
  kind: string,
  description: string,
  occurredAt: string,
  entries: Entry[],
  beforePost?: (transactionId: string) => void
): string {
  const debit = entries.reduce((sum, entry) => sum + entry.debit, 0);
  const credit = entries.reduce((sum, entry) => sum + entry.credit, 0);
  if (!Number.isSafeInteger(debit) || !Number.isSafeInteger(credit) || debit <= 0) {
    throw new AppError(400, "LEDGER_INVALID_AMOUNT", "Transaction amount must be a positive safe integer in minor units");
  }
  if (debit !== credit) throw new AppError(400, "LEDGER_UNBALANCED", "Every transaction must have equal total debits and credits");
  if (entries.length < 2 || entries.some((entry) =>
    !Number.isSafeInteger(entry.debit) || !Number.isSafeInteger(entry.credit) ||
    entry.debit < 0 || entry.credit < 0 || (entry.debit > 0) === (entry.credit > 0) ||
    !/^[A-Z]{3}$/.test(entry.currency)
  )) {
    throw new AppError(400, "LEDGER_INVALID_ENTRY", "Each ledger row must contain exactly one positive debit or credit");
  }
  ensureMonthOpen(db, occurredAt, actor.workspaceId);

  const id = randomUUID();
  const timestamp = new Date().toISOString();
  db.prepare(`INSERT INTO transactions (id, kind, description, occurred_at, created_by, status, created_at, workspace_id)
    VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)`).run(id, kind, description, occurredAt, actor.id, timestamp, actor.workspaceId);
  const insertEntry = db.prepare(`INSERT INTO ledger_entries
    (transaction_id, account_id, debit_minor, credit_minor, currency, memo, category, workspace_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const entry of entries) {
    insertEntry.run(id, entry.accountId, entry.debit, entry.credit, entry.currency, entry.memo, entry.category ?? null, actor.workspaceId);
  }
  beforePost?.(id);
  db.prepare("UPDATE transactions SET status = 'posted' WHERE id = ?").run(id);
  audit(db, actor, "transaction_posted", "transaction", id, null, { kind, description, amountMinor: debit });
  return id;
}

function post(db: Database, actor: Actor, kind: string, description: string, occurredAt: string, entries: Entry[]): string {
  return postBalancedEntries(db, actor, kind, description, occurredAt, entries);
}

function wallet(db: Database, id: number, workspaceId: number): WalletRow {
  const row = db.prepare(`SELECT id, name, currency, ledger_account_id FROM wallets
    WHERE id = ? AND workspace_id = ? AND is_archived = 0`).get(id, workspaceId) as WalletRow | undefined;
  if (!row) throw new AppError(404, "WALLET_NOT_FOUND", `Wallet ${id} was not found`);
  return row;
}

export function createWalletInTransaction(db: Database, actor: Actor, name: string, currency: string): number {
  getCurrencyInfo(currency);
  const code = `W${actor.workspaceId}-WALLET-${String(Number(db.prepare(
    "SELECT COUNT(*) AS count FROM wallets WHERE workspace_id = ?").get(actor.workspaceId)!.count) + 1).padStart(3, "0")}`;
  const account = db.prepare(`INSERT INTO chart_accounts
    (code, name, type, normal_balance, workspace_id) VALUES (?, ?, 'asset', 'debit', ?)`)
    .run(code, name, actor.workspaceId);
  const result = db.prepare(`INSERT INTO wallets (name, currency, ledger_account_id, created_at, workspace_id)
    VALUES (?, ?, ?, ?, ?)`)
    .run(name, currency, Number(account.lastInsertRowid), new Date().toISOString(), actor.workspaceId);
  const id = Number(result.lastInsertRowid);
  audit(db, actor, "wallet_created", "wallet", String(id), null, { name, currency });
  return id;
}

export function createWorkspaceDefaultsInTransaction(
  db: Database,
  actor: Actor,
  baseCurrency = "USD",
  primaryWalletName = "Main Wallet"
): number {
  getCurrencyInfo(baseCurrency);
  const accountTypes = [
    [`W${actor.workspaceId}-SYS-EQUITY`, "Opening Balance Equity", "equity", "credit"],
    [`W${actor.workspaceId}-SYS-INCOME`, "Income", "income", "credit"],
    [`W${actor.workspaceId}-SYS-EXPENSE`, "General Expense", "expense", "debit"],
    [`W${actor.workspaceId}-SYS-INTEREST`, "Interest expense", "expense", "debit"]
  ] as const;
  for (const [code, name, type, normalBalance] of accountTypes) {
    db.prepare(`INSERT OR IGNORE INTO chart_accounts (code, name, type, normal_balance, workspace_id)
      VALUES (?, ?, ?, ?, ?)`).run(code, name, type, normalBalance, actor.workspaceId);
  }
  const existing = db.prepare("SELECT id FROM wallets WHERE workspace_id = ? AND name = ? LIMIT 1")
    .get(actor.workspaceId, primaryWalletName) as { id: number } | undefined;
  const walletId = existing?.id ?? createWalletInTransaction(db, actor, primaryWalletName, baseCurrency);
  db.prepare("UPDATE workspaces SET base_currency = ?, primary_wallet_id = ? WHERE id = ?")
    .run(baseCurrency, walletId, actor.workspaceId);
  return walletId;
}

export function createWallet(db: Database, actor: Actor, name: string, currency: string): number {
  return inTransaction(db, () => createWalletInTransaction(db, actor, name, currency));
}

export function archiveWallet(db: Database, actor: Actor, walletId: number): void {
  inTransaction(db, () => {
    const target = db.prepare(`SELECT w.id, w.name, w.currency, w.ledger_account_id, w.is_archived,
        ws.primary_wallet_id
      FROM wallets w JOIN workspaces ws ON ws.id = w.workspace_id
      WHERE w.id = ? AND w.workspace_id = ?`)
      .get(walletId, actor.workspaceId) as {
        id: number; name: string; currency: string; ledger_account_id: number;
        is_archived: number; primary_wallet_id: number | null
      } | undefined;
    if (!target) throw new AppError(404, "WALLET_NOT_FOUND", `Wallet ${walletId} was not found`);
    if (target.is_archived) throw new AppError(409, "WALLET_ALREADY_ARCHIVED", "Wallet is already archived");
    const activeCount = Number(db.prepare("SELECT COUNT(*) AS count FROM wallets WHERE workspace_id = ? AND is_archived = 0")
      .get(actor.workspaceId)!.count);
    if (target.primary_wallet_id === walletId || activeCount <= 1) {
      throw new AppError(409, "WALLET_PRIMARY", "Set another wallet as primary before removing this wallet");
    }

    const balanceMinor = Number(db.prepare(`SELECT COALESCE(SUM(e.debit_minor - e.credit_minor), 0) AS balance
      FROM ledger_entries e JOIN transactions t
        ON t.id = e.transaction_id AND t.workspace_id = e.workspace_id AND t.status = 'posted'
      WHERE e.account_id = ? AND e.currency = ? AND e.workspace_id = ? AND t.workspace_id = ?`)
      .get(target.ledger_account_id, target.currency, actor.workspaceId, actor.workspaceId)!.balance);
    if (balanceMinor !== 0) {
      throw new AppError(409, "WALLET_NONZERO_BALANCE", "Transfer or spend the wallet balance before removing it");
    }
    const hasActiveRecurring = db.prepare(`SELECT 1 FROM recurring_rules
      WHERE wallet_id = ? AND workspace_id = ? AND status = 'active' LIMIT 1`)
      .get(walletId, actor.workspaceId);
    const hasScheduledDebt = db.prepare(`SELECT 1 FROM debts d JOIN debt_installments i
        ON i.debt_id = d.id AND i.workspace_id = d.workspace_id
      WHERE d.payment_wallet_id = ? AND d.workspace_id = ? AND i.status = 'scheduled' LIMIT 1`)
      .get(walletId, actor.workspaceId);
    const hasInvestmentHoldings = db.prepare(`SELECT 1 FROM investment_holdings
      WHERE wallet_id = ? AND workspace_id = ? AND units_micros > 0 LIMIT 1`)
      .get(walletId, actor.workspaceId);
    if (hasActiveRecurring || hasScheduledDebt || hasInvestmentHoldings) {
      throw new AppError(409, "WALLET_ACTIVE_DEPENDENCIES",
        "Reassign or deactivate active recurring rules, debt payments, or investment holdings first");
    }

    db.prepare("UPDATE wallets SET is_archived = 1 WHERE id = ? AND workspace_id = ?")
      .run(walletId, actor.workspaceId);
    audit(db, actor, "wallet_archived", "wallet", String(walletId), {
      id: target.id, name: target.name, currency: target.currency, balanceMinor
    }, { isArchived: true });
  });
}

export function createIncome(
  db: Database,
  actor: Actor,
  walletId: number,
  amountMinor: number,
  description: string,
  occurredAt: string,
  category?: string
): string {
  assertPositiveMinorUnits(amountMinor);
  const normalizedCategory = category?.trim();
  if (category !== undefined && (!normalizedCategory || normalizedCategory.length > 100)) {
    throw new AppError(400, "INCOME_INVALID_CATEGORY", "Income category must contain 1 to 100 characters");
  }
  return inTransaction(db, () => {
    const target = wallet(db, walletId, actor.workspaceId);
    const income = db.prepare(`SELECT id FROM chart_accounts
      WHERE type = 'income' AND workspace_id = ? ORDER BY code LIMIT 1`).get(actor.workspaceId) as { id: number } | undefined;
    if (!income) throw new AppError(500, "LEDGER_ACCOUNT_MISSING", "Income account is not configured");
    return post(db, actor, "income", description, occurredAt, [
      { accountId: target.ledger_account_id, debit: amountMinor, credit: 0, currency: target.currency, memo: description },
      { accountId: income.id, debit: 0, credit: amountMinor, currency: target.currency, memo: description, category: normalizedCategory }
    ]);
  });
}

export function createExpense(
  db: Database,
  actor: Actor,
  walletId: number,
  amountMinor: number,
  category: string,
  description: string,
  occurredAt: string
): string {
  assertPositiveMinorUnits(amountMinor);
  const normalizedCategory = category.trim();
  if (!normalizedCategory || normalizedCategory.length > 100) {
    throw new AppError(400, "EXPENSE_INVALID_CATEGORY", "Expense category must contain 1 to 100 characters");
  }
  return inTransaction(db, () => {
    const source = wallet(db, walletId, actor.workspaceId);
    const expense = db.prepare(`SELECT id FROM chart_accounts
      WHERE type = 'expense' AND workspace_id = ? ORDER BY code LIMIT 1`).get(actor.workspaceId) as { id: number } | undefined;
    if (!expense) throw new AppError(500, "LEDGER_ACCOUNT_MISSING", "Expense account is not configured");
    return post(db, actor, "expense", description, occurredAt, [
      { accountId: expense.id, debit: amountMinor, credit: 0, currency: source.currency, memo: description, category: normalizedCategory },
      { accountId: source.ledger_account_id, debit: 0, credit: amountMinor, currency: source.currency, memo: description }
    ]);
  });
}

export function createSplitExpense(
  db: Database,
  actor: Actor,
  walletId: number,
  splits: Array<{ category: string; amountMinor: number }>,
  description: string,
  occurredAt: string
): string {
  if (splits.length < 2 || splits.length > 20) {
    throw new AppError(400, "SPLIT_INVALID", "An expense split must contain between 2 and 20 lines");
  }
  const categories = new Set<string>();
  let total = 0;
  for (const split of splits) {
    assertPositiveMinorUnits(split.amountMinor);
    const category = split.category.trim().toLocaleLowerCase("en-US");
    if (!category || categories.has(category)) {
      throw new AppError(400, "SPLIT_INVALID", "Each split requires a unique, non-empty category");
    }
    categories.add(category);
    total += split.amountMinor;
    if (!Number.isSafeInteger(total)) {
      throw new AppError(400, "LEDGER_INVALID_AMOUNT", "Split total exceeds the supported amount range");
    }
  }
  return inTransaction(db, () => {
    const source = wallet(db, walletId, actor.workspaceId);
    const entries: Entry[] = splits.map((split) => {
      const normalizedCategory = split.category.trim().toLocaleLowerCase("en-US");
      const accountCode = `W${actor.workspaceId}-EXP-${createHash("sha256").update(normalizedCategory).digest("hex").slice(0, 20)}`;
      let account = db.prepare("SELECT id FROM chart_accounts WHERE code = ? AND workspace_id = ?")
        .get(accountCode, actor.workspaceId) as { id: number } | undefined;
      if (!account) {
        const inserted = db.prepare(`INSERT INTO chart_accounts
          (code, name, type, normal_balance, workspace_id) VALUES (?, ?, 'expense', 'debit', ?)`)
          .run(accountCode, split.category.trim(), actor.workspaceId);
        account = { id: Number(inserted.lastInsertRowid) };
        audit(db, actor, "expense_category_created", "chart_account", String(account.id), null, { category: split.category.trim() });
      }
      return {
        accountId: account.id,
        debit: split.amountMinor,
        credit: 0,
        currency: source.currency,
        memo: split.category.trim(),
        category: split.category.trim()
      };
    });
    entries.push({
      accountId: source.ledger_account_id,
      debit: 0,
      credit: total,
      currency: source.currency,
      memo: description
    });
    return post(db, actor, "expense", description, occurredAt, entries);
  });
}

export function depositToWallet(
  db: Database,
  actor: Actor,
  walletId: number,
  amountMinor: number,
  description: string,
  occurredAt: string
): string {
  assertPositiveMinorUnits(amountMinor);
  return inTransaction(db, () => {
    const target = wallet(db, walletId, actor.workspaceId);
    const equity = db.prepare(`SELECT id FROM chart_accounts
      WHERE workspace_id = ? AND type = 'equity' ORDER BY code LIMIT 1`).get(actor.workspaceId) as
      | { id: number }
      | undefined;
    if (!equity) throw new AppError(500, "LEDGER_ACCOUNT_MISSING", "Opening balance equity account is not configured");
    return post(db, actor, "opening", description, occurredAt, [
      { accountId: target.ledger_account_id, debit: amountMinor, credit: 0, currency: target.currency, memo: description },
      { accountId: equity.id, debit: 0, credit: amountMinor, currency: target.currency, memo: description }
    ]);
  });
}

export function createTransfer(db: Database, actor: Actor, fromId: number, toId: number, amountMinor: number, description: string, occurredAt: string): string {
  assertPositiveMinorUnits(amountMinor);
  if (fromId === toId) throw new AppError(400, "TRANSFER_SAME_WALLET", "Source and destination wallets must be different");
  return inTransaction(db, () => {
    const source = wallet(db, fromId, actor.workspaceId);
    const destination = wallet(db, toId, actor.workspaceId);
    if (source.currency !== destination.currency) {
      throw new AppError(400, "TRANSFER_CURRENCY_MISMATCH", "Transfers require wallets with matching currencies");
    }
    const balance = Number(db.prepare(`SELECT COALESCE(SUM(e.debit_minor - e.credit_minor), 0) AS balance
      FROM ledger_entries e JOIN transactions t ON t.id = e.transaction_id AND t.status = 'posted'
      WHERE e.account_id = ? AND e.currency = ? AND e.workspace_id = ? AND t.workspace_id = ?`)
      .get(source.ledger_account_id, source.currency, actor.workspaceId, actor.workspaceId)!.balance);
    if (amountMinor > balance) {
      throw new AppError(409, "WALLET_INSUFFICIENT_FUNDS", "Transfer amount exceeds the source wallet balance");
    }
    return post(db, actor, "transfer", description, occurredAt, [
      { accountId: destination.ledger_account_id, debit: amountMinor, credit: 0, currency: source.currency, memo: description },
      { accountId: source.ledger_account_id, debit: 0, credit: amountMinor, currency: source.currency, memo: description }
    ]);
  });
}

export function listWallets(db: Database, workspaceId = 1): unknown[] {
  return db.prepare(`SELECT w.id, w.name, w.currency, w.is_archived,
    CASE WHEN ws.primary_wallet_id = w.id THEN 1 ELSE 0 END AS is_primary,
    COALESCE(SUM(CASE WHEN t.id IS NOT NULL THEN
      e.debit_minor - e.credit_minor
    ELSE 0 END), 0) AS balance_minor
    FROM wallets w
    JOIN workspaces ws ON ws.id = w.workspace_id
    LEFT JOIN ledger_entries e ON e.account_id = w.ledger_account_id
      AND e.currency = w.currency AND e.workspace_id = w.workspace_id
    LEFT JOIN transactions t ON t.id = e.transaction_id AND t.workspace_id = w.workspace_id AND t.status = 'posted'
    WHERE w.workspace_id = ?
    GROUP BY w.id ORDER BY w.id`).all(workspaceId);
}

export function listTransactions(db: Database, search = "", kind = "", workspaceId = 1): unknown[] {
  return db.prepare(`SELECT t.id, t.kind, t.description, t.occurred_at, t.created_by,
      (SELECT group_concat(category, ', ') FROM (
        SELECT DISTINCT category FROM ledger_entries
        WHERE transaction_id = t.id AND workspace_id = t.workspace_id AND category IS NOT NULL
        ORDER BY category COLLATE NOCASE
      )) AS category,
      COALESCE(fx.source_minor, SUM(e.debit_minor)) AS amount_minor,
      COALESCE(fx.from_currency, MIN(e.currency)) AS currency,
      fx.target_minor, fx.to_currency, fx.rate_scaled, fx.rate_scale, fx.effective_date AS rate_date, fx.rounding_rule
    FROM transactions t JOIN ledger_entries e ON e.transaction_id = t.id AND e.workspace_id = t.workspace_id
    LEFT JOIN transaction_fx fx ON fx.transaction_id = t.id
    WHERE t.status = 'posted' AND t.workspace_id = ? AND e.workspace_id = ?
      AND (? = '' OR t.description LIKE '%' || ? || '%')
      AND (? = '' OR t.kind = ?)
    GROUP BY t.id ORDER BY t.occurred_at DESC, t.id DESC LIMIT 500`)
    .all(workspaceId, workspaceId, search, search, kind, kind);
}

export function deleteTransaction(db: Database, actor: Actor, transactionId: string): void {
  if (!transactionId.trim() || transactionId.length > 100) {
    throw new AppError(400, "TRANSACTION_INVALID_ID", "Transaction id is invalid");
  }
  inTransaction(db, () => {
    const transaction = db.prepare(`SELECT id, kind, description, occurred_at, status
      FROM transactions WHERE id = ? AND workspace_id = ?`).get(transactionId, actor.workspaceId) as {
      id: string; kind: string; description: string; occurred_at: string; status: string
    } | undefined;
    if (!transaction) throw new AppError(404, "TRANSACTION_NOT_FOUND", "Transaction was not found");
    if (transaction.status !== "posted") {
      throw new AppError(409, "TRANSACTION_NOT_POSTED", "Only posted transactions can be deleted");
    }
    const month = transaction.occurred_at.slice(0, 7);
    if (db.prepare("SELECT 1 FROM month_closures WHERE year_month = ? AND workspace_id = ?").get(month, actor.workspaceId)) {
      throw new AppError(409, "PERIOD_CLOSED", `Accounting period ${month} is closed`);
    }

    const debtInstallment = db.prepare(`SELECT debt_id, installment_number FROM debt_installments
      WHERE transaction_id = ? AND workspace_id = ?`).get(transactionId, actor.workspaceId) as
      | { debt_id: string; installment_number: number }
      | undefined;
    if (debtInstallment) {
      const laterPaidInstallment = db.prepare(`SELECT 1 FROM debt_installments
        WHERE debt_id = ? AND installment_number > ? AND status = 'paid' AND workspace_id = ? LIMIT 1`)
        .get(debtInstallment.debt_id, debtInstallment.installment_number, actor.workspaceId);
      if (laterPaidInstallment) {
        throw new AppError(409, "TRANSACTION_HAS_DEPENDENCIES",
          "Delete later debt installment transactions before deleting this payment");
      }
    }

    const debt = db.prepare(`SELECT id, liability_account_id FROM debts
      WHERE origination_transaction_id = ? AND workspace_id = ?`).get(transactionId, actor.workspaceId) as
      | { id: string; liability_account_id: number }
      | undefined;
    if (debt) {
      const paidInstallments = db.prepare(`SELECT COUNT(*) AS count FROM debt_installments
        WHERE debt_id = ? AND status = 'paid' AND workspace_id = ?`).get(debt.id, actor.workspaceId) as { count: number };
      if (paidInstallments.count > 0) {
        throw new AppError(409, "TRANSACTION_HAS_DEPENDENCIES",
          "Delete this debt's payment transactions before deleting its origination transaction");
      }
      const otherDebtEntries = db.prepare(`SELECT 1 FROM ledger_entries
        WHERE account_id = ? AND transaction_id != ? AND workspace_id = ? LIMIT 1`)
        .get(debt.liability_account_id, transactionId, actor.workspaceId);
      if (otherDebtEntries) {
        throw new AppError(409, "TRANSACTION_HAS_DEPENDENCIES", "This debt has other posted ledger activity");
      }
    }

    const sale = db.prepare(`SELECT investment_id, units_micros, cost_basis_minor
      FROM investment_sales WHERE transaction_id = ? AND workspace_id = ?`).get(transactionId, actor.workspaceId) as
      | { investment_id: string; units_micros: number; cost_basis_minor: number }
      | undefined;
    if (sale) {
      const holding = db.prepare(`SELECT units_micros, cost_basis_minor
        FROM investment_holdings WHERE id = ? AND workspace_id = ?`).get(sale.investment_id, actor.workspaceId) as
        | { units_micros: number; cost_basis_minor: number }
        | undefined;
      if (!holding ||
          !Number.isSafeInteger(holding.units_micros + sale.units_micros) ||
          !Number.isSafeInteger(holding.cost_basis_minor + sale.cost_basis_minor)) {
        throw new AppError(409, "INVESTMENT_RESTORE_INVALID", "Investment balances cannot be safely restored");
      }
      db.prepare(`UPDATE investment_holdings SET units_micros = ?, cost_basis_minor = ?
        WHERE id = ? AND workspace_id = ?`).run(
        holding.units_micros + sale.units_micros,
        holding.cost_basis_minor + sale.cost_basis_minor,
        sale.investment_id, actor.workspaceId
      );
      db.prepare("DELETE FROM investment_sales WHERE transaction_id = ? AND workspace_id = ?")
        .run(transactionId, actor.workspaceId);
    }

    const purchasedHolding = db.prepare(`SELECT h.id, h.account_id FROM investment_holdings h
      JOIN ledger_entries e ON e.account_id = h.account_id
      WHERE e.transaction_id = ? AND e.debit_minor > 0 AND e.workspace_id = ? AND h.workspace_id = ?`)
      .get(transactionId, actor.workspaceId, actor.workspaceId) as
      | { id: string; account_id: number }
      | undefined;
    if (purchasedHolding) {
      const hasSales = db.prepare("SELECT 1 FROM investment_sales WHERE investment_id = ? AND workspace_id = ? LIMIT 1")
        .get(purchasedHolding.id, actor.workspaceId);
      const otherHoldingEntries = db.prepare(`SELECT 1 FROM ledger_entries
        WHERE account_id = ? AND transaction_id != ? AND workspace_id = ? LIMIT 1`)
        .get(purchasedHolding.account_id, transactionId, actor.workspaceId);
      if (hasSales || otherHoldingEntries) {
        throw new AppError(409, "TRANSACTION_HAS_DEPENDENCIES",
          "Delete this investment's sale transactions before deleting its purchase");
      }
    }

    const entrySummary = db.prepare("SELECT COUNT(*) AS count FROM ledger_entries WHERE transaction_id = ? AND workspace_id = ?")
      .get(transactionId, actor.workspaceId) as { count: number };

    // The schema's restore context is the explicit exception for immutable posted ledger rows.
    db.prepare("INSERT INTO restore_context (id) VALUES (1)").run();
    db.prepare("DELETE FROM recurring_runs WHERE transaction_id = ? AND workspace_id = ?")
      .run(transactionId, actor.workspaceId);
    db.prepare("DELETE FROM goal_movements WHERE transaction_id = ? AND workspace_id = ?")
      .run(transactionId, actor.workspaceId);
    db.prepare(`UPDATE debt_installments
      SET status = 'scheduled', transaction_id = NULL, paid_at = NULL
      WHERE transaction_id = ? AND workspace_id = ?`).run(transactionId, actor.workspaceId);
    db.prepare(`UPDATE bank_reconciliation_lines
      SET status = 'unmatched', matched_entry_id = NULL
      WHERE workspace_id = ? AND matched_entry_id IN
        (SELECT id FROM ledger_entries WHERE transaction_id = ? AND workspace_id = ?)`)
      .run(actor.workspaceId, transactionId, actor.workspaceId);
    db.prepare("DELETE FROM transaction_fx WHERE transaction_id = ?").run(transactionId);
    if (debt) db.prepare("DELETE FROM debts WHERE id = ? AND workspace_id = ?").run(debt.id, actor.workspaceId);
    if (purchasedHolding) {
      db.prepare("DELETE FROM investment_prices WHERE investment_id = ? AND workspace_id = ?")
        .run(purchasedHolding.id, actor.workspaceId);
      db.prepare("DELETE FROM investment_holdings WHERE id = ? AND workspace_id = ?")
        .run(purchasedHolding.id, actor.workspaceId);
    }
    db.prepare("DELETE FROM ledger_entries WHERE transaction_id = ? AND workspace_id = ?")
      .run(transactionId, actor.workspaceId);
    const deleted = db.prepare("DELETE FROM transactions WHERE id = ? AND workspace_id = ?")
      .run(transactionId, actor.workspaceId);
    if (Number(deleted.changes) === 0) {
      throw new AppError(404, "TRANSACTION_NOT_FOUND", "Transaction was not found");
    }
    if (debt) db.prepare("DELETE FROM chart_accounts WHERE id = ? AND workspace_id = ?").run(debt.liability_account_id, actor.workspaceId);
    if (purchasedHolding) db.prepare("DELETE FROM chart_accounts WHERE id = ? AND workspace_id = ?").run(purchasedHolding.account_id, actor.workspaceId);
    db.prepare("DELETE FROM restore_context WHERE id = 1").run();
    audit(db, actor, "transaction_deleted", "transaction", transactionId, {
      kind: transaction.kind,
      description: transaction.description,
      occurredAt: transaction.occurred_at,
      ledgerEntryCount: entrySummary.count
    }, null);
  });
}

export function ledgerRows(db: Database, workspaceId = 1): unknown[] {
  return db.prepare(`SELECT t.id AS transaction_id, t.kind, t.description, t.occurred_at,
      a.code AS account_code, a.name AS account_name, e.debit_minor, e.credit_minor, e.currency
    FROM ledger_entries e JOIN transactions t ON t.id = e.transaction_id AND t.workspace_id = e.workspace_id
    JOIN chart_accounts a ON a.id = e.account_id AND a.workspace_id = e.workspace_id
    WHERE t.status = 'posted' AND t.workspace_id = ? AND e.workspace_id = ? ORDER BY t.occurred_at, t.id, e.id`)
    .all(workspaceId, workspaceId);
}

export function listTransactionSplits(db: Database, transactionId: string, workspaceId = 1): unknown[] {
  const transaction = db.prepare("SELECT id, kind, status FROM transactions WHERE id = ? AND workspace_id = ?")
    .get(transactionId, workspaceId) as
    | { id: string; kind: string; status: string }
    | undefined;
  if (!transaction || transaction.status !== "posted") throw new AppError(404, "TRANSACTION_NOT_FOUND", "Posted transaction was not found");
  if (transaction.kind !== "expense") throw new AppError(409, "SPLITS_NOT_AVAILABLE", "This transaction does not contain expense splits");
  return db.prepare(`SELECT a.name AS category, e.debit_minor AS amount_minor, e.currency, e.memo
    FROM ledger_entries e JOIN chart_accounts a ON a.id = e.account_id AND a.workspace_id = e.workspace_id
    WHERE e.transaction_id = ? AND e.workspace_id = ? AND e.debit_minor > 0 AND a.type = 'expense'
    ORDER BY e.id`).all(transactionId, workspaceId);
}
