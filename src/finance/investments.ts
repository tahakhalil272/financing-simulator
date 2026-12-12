import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../db/database.js";
import { inTransaction } from "../db/database.js";
import { audit, type Actor } from "../auth/auth.js";
import { AppError } from "../errors.js";
import { getCurrencyInfo } from "./currency.js";
import { postBalancedEntries } from "./ledger.js";

const UNIT_SCALE = 1_000_000n;
type Holding = {
  id: string;
  symbol: string;
  name: string;
  currency: string;
  wallet_id: number;
  account_id: number;
  units_micros: number;
  cost_basis_minor: number;
};
type InvestmentEntry = {
  accountId: number;
  debit: number;
  credit: number;
  currency: string;
  memo: string;
  category?: string;
};

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new AppError(400, "INVESTMENT_INVALID_AMOUNT", `${label} must be a positive safe integer`);
  }
}

function assertDate(value: string, label: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new AppError(400, "INVESTMENT_INVALID_DATE", `${label} must use a valid YYYY-MM-DD date`);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new AppError(400, "INVESTMENT_INVALID_DATE", `${label} must use a valid YYYY-MM-DD date`);
  }
}

function roundedMinor(unitsMicros: number, unitPriceMinor: number, allowZero = false): number {
  const amount = (BigInt(unitsMicros) * BigInt(unitPriceMinor) + UNIT_SCALE / 2n) / UNIT_SCALE;
  if ((!allowZero && amount <= 0n) || amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AppError(400, "INVESTMENT_INVALID_AMOUNT", "Trade value must be positive and within the supported range");
  }
  return Number(amount);
}

function returnBasisPoints(marketValueMinor: number, costBasisMinor: number): number {
  const change = BigInt(marketValueMinor) - BigInt(costBasisMinor);
  const numerator = change * 10_000n;
  const denominator = BigInt(costBasisMinor);
  const absolute = (numerator < 0n ? -numerator : numerator);
  const rounded = (absolute + denominator / 2n) / denominator;
  const signed = numerator < 0n ? -rounded : rounded;
  if (signed > BigInt(Number.MAX_SAFE_INTEGER) || signed < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new AppError(400, "INVESTMENT_RETURN_TOO_LARGE", "Investment return is outside the supported range");
  }
  return Number(signed);
}

function holdingById(db: Database, id: string, workspaceId = 1): Holding {
  const holding = db.prepare(`SELECT id, symbol, name, currency, wallet_id, account_id,
      units_micros, cost_basis_minor FROM investment_holdings WHERE id = ? AND workspace_id = ?`)
    .get(id, workspaceId) as Holding | undefined;
  if (!holding) throw new AppError(404, "INVESTMENT_NOT_FOUND", "Investment holding was not found");
  return holding;
}

function recordPrice(
  db: Database,
  actor: Actor,
  investmentId: string,
  priceMinor: number,
  effectiveDate: string
): { id: number; effectiveDate: string } {
  assertPositiveInteger(priceMinor, "Unit price");
  assertDate(effectiveDate, "Price date");
  if (db.prepare("SELECT 1 FROM investment_prices WHERE investment_id = ? AND effective_date = ? AND workspace_id = ?")
    .get(investmentId, effectiveDate, actor.workspaceId)) {
    throw new AppError(409, "INVESTMENT_PRICE_EXISTS", `A price snapshot already exists for this holding on ${effectiveDate}`);
  }
  const result = db.prepare(`INSERT INTO investment_prices
    (investment_id, price_minor, effective_date, created_by, created_at, workspace_id) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(investmentId, priceMinor, effectiveDate, actor.id, new Date().toISOString(), actor.workspaceId);
  audit(db, actor, "investment_price_recorded", "investment_price", String(result.lastInsertRowid), null, {
    investmentId, priceMinor, effectiveDate
  });
  return { id: Number(result.lastInsertRowid), effectiveDate };
}

export function buyInvestment(
  db: Database,
  actor: Actor,
  input: {
    name: string;
    symbol: string;
    walletId: number;
    unitsMicros: number;
    unitPriceMinor: number;
    occurredAt: string;
  }
): { id: string; transactionId: string; costBasisMinor: number } {
  const name = input.name.trim();
  const symbol = input.symbol.trim().toUpperCase();
  if (!name || name.length > 100 || !/^[A-Z0-9.-]{1,12}$/.test(symbol)) {
    throw new AppError(400, "INVESTMENT_INVALID_DETAILS", "Investment name and symbol are invalid");
  }
  assertPositiveInteger(input.walletId, "Wallet id");
  assertPositiveInteger(input.unitsMicros, "Units");
  assertPositiveInteger(input.unitPriceMinor, "Unit price");
  const costBasisMinor = roundedMinor(input.unitsMicros, input.unitPriceMinor);
  const purchasedOn = input.occurredAt.slice(0, 10);
  assertDate(purchasedOn, "Purchase date");

  return inTransaction(db, () => {
    const wallet = db.prepare(`SELECT id, currency, ledger_account_id FROM wallets
      WHERE id = ? AND workspace_id = ? AND is_archived = 0`)
      .get(input.walletId, actor.workspaceId) as { id: number; currency: string; ledger_account_id: number } | undefined;
    if (!wallet) throw new AppError(404, "WALLET_NOT_FOUND", `Wallet ${input.walletId} was not found`);
    getCurrencyInfo(wallet.currency);
    const id = randomUUID();
    const accountCode = `W${actor.workspaceId}-INV-${createHash("sha256").update(id).digest("hex").slice(0, 20).toUpperCase()}`;
    const account = db.prepare(`INSERT INTO chart_accounts (code, name, type, normal_balance, workspace_id)
      VALUES (?, ?, 'asset', 'debit', ?)`).run(accountCode, `${symbol} investment`, actor.workspaceId);
    const accountId = Number(account.lastInsertRowid);
    const transactionId = postBalancedEntries(db, actor, "transfer", `Investment purchase: ${symbol}`, input.occurredAt, [
      { accountId, debit: costBasisMinor, credit: 0, currency: wallet.currency, memo: `Purchase ${symbol}` },
      { accountId: wallet.ledger_account_id, debit: 0, credit: costBasisMinor, currency: wallet.currency, memo: `Purchase ${symbol}` }
    ]);
    db.prepare(`INSERT INTO investment_holdings
      (id, symbol, name, currency, wallet_id, account_id, units_micros, cost_basis_minor, created_by, created_at, workspace_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, symbol, name, wallet.currency, wallet.id, accountId, input.unitsMicros, costBasisMinor, actor.id, new Date().toISOString(), actor.workspaceId);
    recordPrice(db, actor, id, input.unitPriceMinor, purchasedOn);
    audit(db, actor, "investment_purchased", "investment", id, null, {
      symbol, unitsMicros: input.unitsMicros, costBasisMinor, transactionId
    });
    return { id, transactionId, costBasisMinor };
  });
}

export function updateInvestmentPrice(
  db: Database,
  actor: Actor,
  investmentId: string,
  priceMinor: number,
  effectiveDate: string
): { effectiveDate: string } {
  return inTransaction(db, () => {
    holdingById(db, investmentId, actor.workspaceId);
    return recordPrice(db, actor, investmentId, priceMinor, effectiveDate);
  });
}

export function listInvestments(db: Database, asOfDate: string, workspaceId = 1): Array<Record<string, unknown>> {
  assertDate(asOfDate, "As-of date");
  const holdings = db.prepare(`SELECT h.id, h.symbol, h.name, h.currency, h.wallet_id AS walletId,
      w.name AS walletName, h.units_micros AS unitsMicros, h.cost_basis_minor AS costBasisMinor,
      (SELECT p.price_minor FROM investment_prices p
        WHERE p.investment_id = h.id AND p.workspace_id = h.workspace_id AND p.effective_date <= ?
        ORDER BY p.effective_date DESC, p.id DESC LIMIT 1) AS unitPriceMinor,
      COALESCE((SELECT SUM(s.realized_gain_minor) FROM investment_sales s
        WHERE s.investment_id = h.id AND s.workspace_id = h.workspace_id), 0)
        AS realizedGainMinor
    FROM investment_holdings h JOIN wallets w ON w.id = h.wallet_id
    WHERE h.workspace_id = ? ORDER BY h.symbol, h.id`)
    .all(asOfDate, workspaceId) as Array<{
      id: string;
      symbol: string;
      name: string;
      currency: string;
      walletId: number;
      walletName: string;
      unitsMicros: number;
      costBasisMinor: number;
      unitPriceMinor: number | null;
      realizedGainMinor: number;
    }>;
  return holdings.map((holding) => {
    const marketValueMinor = holding.unitPriceMinor === null || holding.unitsMicros === 0
      ? 0
      : roundedMinor(holding.unitsMicros, holding.unitPriceMinor, true);
    return {
      ...holding,
      marketValueMinor,
      unrealizedGainMinor: marketValueMinor - holding.costBasisMinor,
      returnBasisPoints: holding.costBasisMinor === 0
        ? null
        : returnBasisPoints(marketValueMinor, holding.costBasisMinor)
    };
  });
}

export function sellInvestment(
  db: Database,
  actor: Actor,
  investmentId: string,
  unitsMicros: number,
  unitPriceMinor: number,
  occurredAt: string
): { transactionId: string; proceedsMinor: number; costBasisMinor: number; realizedGainMinor: number } {
  assertPositiveInteger(unitsMicros, "Units sold");
  assertPositiveInteger(unitPriceMinor, "Unit price");
  const soldOn = occurredAt.slice(0, 10);
  assertDate(soldOn, "Sale date");

  return inTransaction(db, () => {
    const holding = holdingById(db, investmentId, actor.workspaceId);
    if (unitsMicros > holding.units_micros) {
      throw new AppError(409, "INVESTMENT_INSUFFICIENT_UNITS", "Sale quantity exceeds the available holding");
    }
    const proceedsMinor = roundedMinor(unitsMicros, unitPriceMinor);
    const costBasisMinor = unitsMicros === holding.units_micros
      ? holding.cost_basis_minor
      : Number((BigInt(holding.cost_basis_minor) * BigInt(unitsMicros) + BigInt(holding.units_micros) / 2n) /
        BigInt(holding.units_micros));
    if (costBasisMinor <= 0) {
      throw new AppError(409, "INVESTMENT_COST_BASIS_TOO_SMALL", "Sale quantity is too small to allocate a positive cost basis");
    }
    if (unitsMicros < holding.units_micros && costBasisMinor >= holding.cost_basis_minor) {
      throw new AppError(409, "INVESTMENT_COST_BASIS_TOO_SMALL", "Sell all remaining units to allocate the final cost basis unit");
    }
    const realizedGainMinor = proceedsMinor - costBasisMinor;
    if (!Number.isSafeInteger(realizedGainMinor)) {
      throw new AppError(400, "INVESTMENT_INVALID_AMOUNT", "Realized gain is outside the supported range");
    }
    const wallet = db.prepare(`SELECT ledger_account_id FROM wallets
      WHERE id = ? AND workspace_id = ? AND is_archived = 0`)
      .get(holding.wallet_id, actor.workspaceId) as { ledger_account_id: number } | undefined;
    if (!wallet) throw new AppError(404, "WALLET_NOT_FOUND", "Investment cash wallet was not found");
    const entries: InvestmentEntry[] = [
      { accountId: wallet.ledger_account_id, debit: proceedsMinor, credit: 0, currency: holding.currency, memo: `Sale ${holding.symbol}` },
      { accountId: holding.account_id, debit: 0, credit: costBasisMinor, currency: holding.currency, memo: `Cost basis ${holding.symbol}` }
    ];
    if (realizedGainMinor > 0) {
      const income = db.prepare("SELECT id FROM chart_accounts WHERE type = 'income' AND workspace_id = ? ORDER BY code LIMIT 1")
        .get(actor.workspaceId) as { id: number } | undefined;
      if (!income) throw new AppError(500, "LEDGER_ACCOUNT_MISSING", "Income account is not configured");
      entries.push({
        accountId: income.id, debit: 0, credit: realizedGainMinor, currency: holding.currency,
        memo: `Realized gain ${holding.symbol}`, category: holding.symbol
      });
    } else if (realizedGainMinor < 0) {
      const expense = db.prepare("SELECT id FROM chart_accounts WHERE type = 'expense' AND workspace_id = ? ORDER BY code LIMIT 1")
        .get(actor.workspaceId) as { id: number } | undefined;
      if (!expense) throw new AppError(500, "LEDGER_ACCOUNT_MISSING", "Expense account is not configured");
      entries.push({
        accountId: expense.id, debit: -realizedGainMinor, credit: 0, currency: holding.currency,
        memo: `Realized loss ${holding.symbol}`, category: holding.symbol
      });
    }
    const transactionId = postBalancedEntries(db, actor, "transfer", `Investment sale: ${holding.symbol}`, occurredAt, entries);
    const remainingUnits = holding.units_micros - unitsMicros;
    const remainingBasis = holding.cost_basis_minor - costBasisMinor;
    db.prepare(`UPDATE investment_holdings SET units_micros = ?, cost_basis_minor = ?
      WHERE id = ? AND workspace_id = ?`).run(remainingUnits, remainingBasis, investmentId, actor.workspaceId);
    const saleId = randomUUID();
    db.prepare(`INSERT INTO investment_sales
      (id, investment_id, units_micros, proceeds_minor, cost_basis_minor, realized_gain_minor,
        transaction_id, sold_on, created_by, created_at, workspace_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(saleId, investmentId, unitsMicros, proceedsMinor, costBasisMinor, realizedGainMinor,
        transactionId, soldOn, actor.id, new Date().toISOString(), actor.workspaceId);
    audit(db, actor, "investment_sold", "investment_sale", saleId, null, {
      investmentId, unitsMicros, proceedsMinor, costBasisMinor, realizedGainMinor, transactionId
    });
    return { transactionId, proceedsMinor, costBasisMinor, realizedGainMinor };
  });
}

export function listInvestmentSales(db: Database, investmentId: string, workspaceId = 1): unknown[] {
  holdingById(db, investmentId, workspaceId);
  return db.prepare(`SELECT id, units_micros AS unitsMicros, proceeds_minor AS proceedsMinor,
      cost_basis_minor AS costBasisMinor, realized_gain_minor AS realizedGainMinor,
      transaction_id AS transactionId, sold_on AS soldOn
    FROM investment_sales WHERE investment_id = ? AND workspace_id = ? ORDER BY sold_on DESC, id DESC`)
    .all(investmentId, workspaceId);
}
