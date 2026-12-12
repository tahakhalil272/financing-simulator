import { randomUUID } from "node:crypto";
import type { Database } from "../db/database.js";
import { inTransaction } from "../db/database.js";
import { audit, type Actor } from "../auth/auth.js";
import { AppError } from "../errors.js";
import { getCurrencyInfo } from "./currency.js";
import { postBalancedEntries } from "./ledger.js";

export type DebtInput = {
  name: string;
  principalMinor: number;
  annualRateBps: number;
  termMonths: number;
  walletId: number;
  startDate: string;
};

type AmortizationItem = {
  installmentNumber: number;
  dueDate: string;
  paymentMinor: number;
  principalMinor: number;
  interestMinor: number;
  balanceAfterMinor: number;
};

type DebtRow = {
  id: string;
  name: string;
  principal_minor: number;
  annual_rate_bps: number;
  term_months: number;
  currency: string;
  liability_account_id: number;
  payment_wallet_id: number;
  start_date: string;
};

function assertDate(value: string): void {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new AppError(400, "DEBT_INVALID_DATE", "Start date must be a valid YYYY-MM-DD date");
  }
}

function addMonthsClamped(origin: string, monthOffset: number): string {
  const [yearText, monthText, dayText] = origin.split("-");
  const targetMonth = new Date(Date.UTC(Number(yearText), Number(monthText) - 1 + monthOffset, 1));
  const year = targetMonth.getUTCFullYear();
  const month = targetMonth.getUTCMonth() + 1;
  const finalDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = Math.min(Number(dayText), finalDay);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function assertSafeAmount(amount: number, field: string): void {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new AppError(400, "DEBT_INVALID_AMOUNT", `${field} must be a positive safe integer in minor currency units`);
  }
}

export function generateAmortizationSchedule(
  principalMinor: number,
  annualRateBps: number,
  termMonths: number,
  startDate: string
): AmortizationItem[] {
  assertSafeAmount(principalMinor, "Principal");
  if (!Number.isInteger(annualRateBps) || annualRateBps < 0 || annualRateBps > 100000) {
    throw new AppError(400, "DEBT_INVALID_RATE", "Annual rate must be an integer from 0 to 100000 basis points");
  }
  if (!Number.isInteger(termMonths) || termMonths < 1 || termMonths > 600) {
    throw new AppError(400, "DEBT_INVALID_TERM", "Term must be from 1 to 600 months");
  }
  assertDate(startDate);

  const monthlyRate = annualRateBps / 120000;
  const payment = monthlyRate === 0
    ? principalMinor / termMonths
    : principalMinor * monthlyRate / (1 - Math.pow(1 + monthlyRate, -termMonths));
  if (!Number.isFinite(payment) || payment > Number.MAX_SAFE_INTEGER) {
    throw new AppError(400, "DEBT_AMOUNT_TOO_LARGE", "The requested debt exceeds the supported schedule range");
  }

  const rows: AmortizationItem[] = [];
  let balance = principalMinor;
  for (let installmentNumber = 1; installmentNumber <= termMonths; installmentNumber++) {
    const interest = Number(
      (BigInt(balance) * BigInt(annualRateBps) + 60000n) / 120000n
    );
    const principal = installmentNumber === termMonths
      ? balance
      : Math.min(balance, Math.round(payment) - interest);
    if (!Number.isSafeInteger(interest) || interest < 0 || !Number.isSafeInteger(principal) || principal <= 0) {
      throw new AppError(400, "DEBT_SCHEDULE_INVALID", "The debt terms cannot produce a valid amortization schedule");
    }
    const paymentMinor = principal + interest;
    if (!Number.isSafeInteger(paymentMinor)) {
      throw new AppError(400, "DEBT_AMOUNT_TOO_LARGE", "The requested debt exceeds the supported schedule range");
    }
    balance -= principal;
    rows.push({
      installmentNumber,
      dueDate: addMonthsClamped(startDate, installmentNumber),
      paymentMinor,
      principalMinor: principal,
      interestMinor: interest,
      balanceAfterMinor: balance
    });
  }
  if (balance !== 0) throw new AppError(500, "DEBT_SCHEDULE_INVALID", "Amortization schedule did not fully repay principal");
  return rows;
}

function getDebt(db: Database, id: string, workspaceId = 1): DebtRow {
  const row = db.prepare(`SELECT id, name, principal_minor, annual_rate_bps, term_months, currency,
      liability_account_id, payment_wallet_id, start_date
    FROM debts WHERE id = ? AND workspace_id = ?`).get(id, workspaceId) as DebtRow | undefined;
  if (!row) throw new AppError(404, "DEBT_NOT_FOUND", `Debt ${id} was not found`);
  return row;
}

export function createDebt(db: Database, actor: Actor, input: DebtInput): string {
  const name = input.name.trim();
  if (!name || name.length > 100) {
    throw new AppError(400, "DEBT_INVALID_NAME", "Debt name must contain 1 to 100 characters");
  }
  assertSafeAmount(input.principalMinor, "Principal");
  if (!Number.isInteger(input.annualRateBps) || input.annualRateBps < 0 || input.annualRateBps > 100000) {
    throw new AppError(400, "DEBT_INVALID_RATE", "Annual rate must be an integer from 0 to 100000 basis points");
  }
  if (!Number.isInteger(input.termMonths) || input.termMonths < 1 || input.termMonths > 600) {
    throw new AppError(400, "DEBT_INVALID_TERM", "Term must be from 1 to 600 months");
  }
  if (!Number.isSafeInteger(input.walletId) || input.walletId <= 0) {
    throw new AppError(400, "DEBT_INVALID_WALLET", "A valid proceeds wallet is required");
  }
  assertDate(input.startDate);
  const schedule = generateAmortizationSchedule(
    input.principalMinor, input.annualRateBps, input.termMonths, input.startDate
  );
  const debtId = randomUUID();

  return inTransaction(db, () => {
    const wallet = db.prepare(`SELECT id, currency, ledger_account_id FROM wallets
      WHERE id = ? AND workspace_id = ? AND is_archived = 0`)
      .get(input.walletId, actor.workspaceId) as { id: number; currency: string; ledger_account_id: number } | undefined;
    if (!wallet) throw new AppError(404, "WALLET_NOT_FOUND", `Wallet ${input.walletId} was not found`);
    getCurrencyInfo(wallet.currency);

    const accountCode = `W${actor.workspaceId}-DEBT-${debtId.replace(/-/g, "").slice(0, 20).toUpperCase()}`;
    const account = db.prepare(`INSERT INTO chart_accounts (code, name, type, normal_balance, workspace_id)
      VALUES (?, ?, 'liability', 'credit', ?)`).run(accountCode, name, actor.workspaceId);
    const liabilityAccountId = Number(account.lastInsertRowid);
    const transactionId = postBalancedEntries(db, actor, "opening", `Loan proceeds: ${name}`,
      `${input.startDate}T12:00:00.000Z`, [
        { accountId: wallet.ledger_account_id, debit: input.principalMinor, credit: 0, currency: wallet.currency, memo: name },
        { accountId: liabilityAccountId, debit: 0, credit: input.principalMinor, currency: wallet.currency, memo: name }
      ]);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO debts
      (id, name, principal_minor, annual_rate_bps, term_months, currency, liability_account_id,
       payment_wallet_id, start_date, origination_transaction_id, created_by, created_at, workspace_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(debtId, name, input.principalMinor, input.annualRateBps, input.termMonths, wallet.currency,
        liabilityAccountId, wallet.id, input.startDate, transactionId, actor.id, now, actor.workspaceId);
    const insertInstallment = db.prepare(`INSERT INTO debt_installments
      (debt_id, installment_number, due_date, payment_minor, principal_minor, interest_minor, balance_after_minor, workspace_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const item of schedule) {
      insertInstallment.run(debtId, item.installmentNumber, item.dueDate, item.paymentMinor,
        item.principalMinor, item.interestMinor, item.balanceAfterMinor, actor.workspaceId);
    }
    audit(db, actor, "debt_created", "debt", debtId, null, {
      name, principalMinor: input.principalMinor, annualRateBps: input.annualRateBps,
      termMonths: input.termMonths, walletId: wallet.id, currency: wallet.currency
    });
    return debtId;
  });
}

export function listDebts(db: Database, search = "", workspaceId = 1): unknown[] {
  return db.prepare(`SELECT d.id, d.name, d.principal_minor AS principalMinor,
      d.annual_rate_bps AS annualRateBps, d.term_months AS termMonths, d.currency,
      d.payment_wallet_id AS walletId, d.start_date AS startDate,
      COALESCE(SUM(CASE WHEN t.id IS NOT NULL THEN e.credit_minor - e.debit_minor ELSE 0 END), 0) AS balanceMinor,
      (SELECT MIN(i.due_date) FROM debt_installments i
        WHERE i.debt_id = d.id AND i.workspace_id = d.workspace_id AND i.status = 'scheduled') AS nextDueDate,
      (SELECT COUNT(*) FROM debt_installments i
        WHERE i.debt_id = d.id AND i.workspace_id = d.workspace_id AND i.status = 'scheduled') AS remainingInstallments
    FROM debts d
    LEFT JOIN ledger_entries e ON e.account_id = d.liability_account_id AND e.currency = d.currency AND e.workspace_id = d.workspace_id
    LEFT JOIN transactions t ON t.id = e.transaction_id AND t.workspace_id = d.workspace_id AND t.status = 'posted'
    WHERE d.workspace_id = ? AND (? = '' OR d.name LIKE '%' || ? || '%')
    GROUP BY d.id ORDER BY d.start_date DESC, d.id`).all(workspaceId, search, search);
}

export function listDebtSchedule(db: Database, debtId: string, workspaceId = 1): unknown[] {
  getDebt(db, debtId, workspaceId);
  return db.prepare(`SELECT installment_number AS installmentNumber, due_date AS dueDate,
      payment_minor AS paymentMinor, principal_minor AS principalMinor, interest_minor AS interestMinor,
      balance_after_minor AS balanceAfterMinor, status, transaction_id AS transactionId, paid_at AS paidAt
    FROM debt_installments WHERE debt_id = ? AND workspace_id = ? ORDER BY installment_number`).all(debtId, workspaceId);
}

export function payDebtInstallment(db: Database, actor: Actor, debtId: string, installmentNumber: number): string {
  if (!Number.isInteger(installmentNumber) || installmentNumber < 1 || installmentNumber > 600) {
    throw new AppError(400, "DEBT_INVALID_INSTALLMENT", "Installment number must be from 1 to 600");
  }
  return inTransaction(db, () => {
    const debt = getDebt(db, debtId, actor.workspaceId);
    const installment = db.prepare(`SELECT installment_number, due_date, payment_minor, principal_minor,
        interest_minor, status FROM debt_installments
      WHERE debt_id = ? AND installment_number = ? AND workspace_id = ?`)
      .get(debtId, installmentNumber, actor.workspaceId) as {
        installment_number: number; due_date: string; payment_minor: number; principal_minor: number;
        interest_minor: number; status: string
      } | undefined;
    if (!installment) throw new AppError(404, "DEBT_INSTALLMENT_NOT_FOUND", "Debt installment was not found");
    if (installment.status === "paid") throw new AppError(409, "DEBT_INSTALLMENT_ALREADY_PAID", "This installment has already been paid");
    const earlierDue = db.prepare(`SELECT 1 FROM debt_installments
      WHERE debt_id = ? AND installment_number < ? AND status != 'paid' AND workspace_id = ? LIMIT 1`)
      .get(debtId, installmentNumber, actor.workspaceId);
    if (earlierDue) throw new AppError(409, "DEBT_INSTALLMENT_ORDER", "Pay earlier installments before this one");

    const wallet = db.prepare(`SELECT id, currency, ledger_account_id FROM wallets
      WHERE id = ? AND workspace_id = ? AND is_archived = 0`)
      .get(debt.payment_wallet_id, actor.workspaceId) as { id: number; currency: string; ledger_account_id: number } | undefined;
    if (!wallet || wallet.currency !== debt.currency) {
      throw new AppError(409, "DEBT_WALLET_CURRENCY_MISMATCH", "Debt payment wallet must use the debt currency");
    }
    const interestAccount = db.prepare("SELECT id FROM chart_accounts WHERE workspace_id = ? AND code = ?")
      .get(actor.workspaceId, actor.workspaceId === 1 ? "SYS-INTEREST" : `W${actor.workspaceId}-SYS-INTEREST`) as { id: number } | undefined;
    if (!interestAccount) throw new AppError(500, "LEDGER_ACCOUNT_MISSING", "Interest expense account is not configured");

    const entries = [
      {
        accountId: debt.liability_account_id, debit: installment.principal_minor, credit: 0,
        currency: debt.currency, memo: `Principal: ${debt.name}`
      },
      ...(installment.interest_minor > 0 ? [{
        accountId: interestAccount.id, debit: installment.interest_minor, credit: 0,
        currency: debt.currency, memo: `Interest: ${debt.name}`, category: "Debt interest"
      }] : []),
      {
        accountId: wallet.ledger_account_id, debit: 0, credit: installment.payment_minor,
        currency: debt.currency, memo: `Payment: ${debt.name}`
      }
    ];
    const transactionId = postBalancedEntries(db, actor, "expense",
      `Debt payment: ${debt.name} (${installment.installment_number}/${debt.term_months})`,
      `${installment.due_date}T12:00:00.000Z`, entries);
    const paidAt = new Date().toISOString();
    db.prepare(`UPDATE debt_installments
      SET status = 'paid', transaction_id = ?, paid_at = ?
      WHERE debt_id = ? AND installment_number = ? AND status = 'scheduled' AND workspace_id = ?`)
      .run(transactionId, paidAt, debtId, installmentNumber, actor.workspaceId);
    audit(db, actor, "debt_installment_paid", "debt_installment", `${debtId}:${installmentNumber}`,
      null, { transactionId, paymentMinor: installment.payment_minor });
    return transactionId;
  });
}
