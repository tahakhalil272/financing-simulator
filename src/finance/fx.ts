import type { Database } from "../db/database.js";
import { inTransaction } from "../db/database.js";
import { audit, type Actor } from "../auth/auth.js";
import { AppError } from "../errors.js";
import { createWalletInTransaction, postBalancedEntries } from "./ledger.js";
import { getCurrencyInfo, minorUnitScale } from "./currency.js";

export const RATE_SCALE = 100_000_000;

type Wallet = { id: number; name: string; currency: string; ledger_account_id: number };
type Rate = { id: number; from_currency: string; to_currency: string; effective_date: string; rate_scaled: number };

function assertDate(value: string, label: string): void {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new AppError(400, "FX_INVALID_DATE", `${label} must be a valid YYYY-MM-DD date`);
  }
}

export function rateToScaled(value: string): number {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d{0,4})(?:\.\d{1,8})?$/.test(value)) {
    throw new AppError(400, "FX_INVALID_RATE", "Rate must be a positive decimal with at most 8 fractional digits");
  }
  const [whole, fraction = ""] = value.split(".");
  const scaled = BigInt(whole) * BigInt(RATE_SCALE) + BigInt(fraction.padEnd(8, "0") || "0");
  if (scaled <= 0n || scaled > 1_000_000_000_000n) {
    throw new AppError(400, "FX_INVALID_RATE", "Rate must be greater than zero and no more than 10000");
  }
  return Number(scaled);
}

export function addExchangeRate(db: Database, actor: Actor, fromCurrency: string, toCurrency: string, effectiveDate: string, rate: string): number {
  if (!/^[A-Z]{3}$/.test(fromCurrency) || !/^[A-Z]{3}$/.test(toCurrency) || fromCurrency === toCurrency) {
    throw new AppError(400, "FX_INVALID_CURRENCY", "Choose two different three-letter uppercase currency codes");
  }
  getCurrencyInfo(fromCurrency);
  getCurrencyInfo(toCurrency);
  assertDate(effectiveDate, "Rate date");
  const rateScaled = rateToScaled(rate);
  return inTransaction(db, () => {
    const result = db.prepare(`INSERT INTO exchange_rates
      (from_currency, to_currency, effective_date, rate_scaled, created_by, created_at, workspace_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(fromCurrency, toCurrency, effectiveDate, rateScaled, actor.id, new Date().toISOString(), actor.workspaceId);
    const id = Number(result.lastInsertRowid);
    audit(db, actor, "exchange_rate_created", "exchange_rate", String(id), null, {
      fromCurrency, toCurrency, effectiveDate, rateScaled, rateScale: RATE_SCALE
    });
    return id;
  });
}

export function listExchangeRates(db: Database, fromCurrency = "", toCurrency = "", workspaceId = 1): unknown[] {
  return db.prepare(`SELECT id, from_currency, to_currency, effective_date,
      rate_scaled,       rate_scaled * 1.0 / ? AS rate, created_at
    FROM exchange_rates WHERE workspace_id IN (1, ?) AND (? = '' OR from_currency = ?) AND (? = '' OR to_currency = ?)
    ORDER BY effective_date DESC, from_currency, to_currency LIMIT 500`)
    .all(RATE_SCALE, workspaceId, fromCurrency, fromCurrency, toCurrency, toCurrency);
}

function getWallet(db: Database, id: number, workspaceId: number): Wallet {
  const wallet = db.prepare(`SELECT id, name, currency, ledger_account_id FROM wallets
    WHERE id = ? AND workspace_id = ? AND is_archived = 0`)
    .get(id, workspaceId) as Wallet | undefined;
  if (!wallet) throw new AppError(404, "WALLET_NOT_FOUND", `Wallet ${id} was not found`);
  return wallet;
}

function getRate(db: Database, fromCurrency: string, toCurrency: string, date: string, workspaceId: number): Rate {
  const rate = db.prepare(`SELECT id, from_currency, to_currency, effective_date, rate_scaled
    FROM exchange_rates WHERE from_currency = ? AND to_currency = ? AND effective_date <= ?
      AND workspace_id IN (1, ?)
    ORDER BY effective_date DESC, (workspace_id = ?) DESC LIMIT 1`)
    .get(fromCurrency, toCurrency, date, workspaceId, workspaceId) as Rate | undefined;
  if (!rate) {
    throw new AppError(422, "FX_RATE_NOT_FOUND", `No ${fromCurrency}/${toCurrency} rate is available on or before ${date}`);
  }
  return rate;
}

function getOrCreateConversionRate(
  db: Database,
  actor: Actor,
  fromCurrency: string,
  toCurrency: string,
  date: string,
  value: string
): Rate {
  const rateScaled = rateToScaled(value);
  const existing = db.prepare(`SELECT id, from_currency, to_currency, effective_date, rate_scaled
    FROM exchange_rates WHERE from_currency = ? AND to_currency = ? AND effective_date = ?`)
    .get(fromCurrency, toCurrency, date) as Rate | undefined;
  if (existing) {
    if (existing.rate_scaled !== rateScaled) {
      throw new AppError(409, "FX_RATE_ALREADY_EXISTS", `A different ${fromCurrency}/${toCurrency} rate is already saved for ${date}`);
    }
    return existing;
  }
  const result = db.prepare(`INSERT INTO exchange_rates
    (from_currency, to_currency, effective_date, rate_scaled, created_by, created_at, workspace_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(fromCurrency, toCurrency, date, rateScaled, actor.id, new Date().toISOString(), actor.workspaceId);
  const id = Number(result.lastInsertRowid);
  audit(db, actor, "exchange_rate_created", "exchange_rate", String(id), null, {
    fromCurrency, toCurrency, effectiveDate: date, rateScaled, rateScale: RATE_SCALE, source: "conversion"
  });
  return { id, from_currency: fromCurrency, to_currency: toCurrency, effective_date: date, rate_scaled: rateScaled };
}

export function convertMinorUnits(sourceMinor: number, rateScaled: number, fromCurrency: string, toCurrency: string): number {
  if (!Number.isSafeInteger(sourceMinor) || sourceMinor <= 0) {
    throw new AppError(400, "LEDGER_INVALID_AMOUNT", "Conversion amount must be a positive integer in minor currency units");
  }
  if (!Number.isSafeInteger(rateScaled) || rateScaled <= 0) {
    throw new AppError(400, "FX_INVALID_RATE", "Conversion rate must be positive");
  }
  const sourceScale = BigInt(minorUnitScale(fromCurrency));
  const targetScale = BigInt(minorUnitScale(toCurrency));
  const denominator = BigInt(RATE_SCALE) * sourceScale;
  const numerator = BigInt(sourceMinor) * BigInt(rateScaled) * targetScale;
  const rounded = (numerator + denominator / 2n) / denominator;
  if (rounded <= 0n || rounded > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AppError(400, "FX_AMOUNT_OUT_OF_RANGE", "Converted amount is outside the supported range after half-up rounding");
  }
  return Number(rounded);
}

function clearingAccount(db: Database, currency: string, workspaceId: number): number {
  const accountCode = `W${workspaceId}-FX-CLEAR-${currency}`;
  const existing = db.prepare("SELECT id, type, normal_balance FROM chart_accounts WHERE code = ? AND workspace_id = ?")
    .get(accountCode, workspaceId) as
    | { id: number; type: string; normal_balance: string }
    | undefined;
  if (existing) {
    if (existing.type !== "asset" || existing.normal_balance !== "debit") {
      throw new AppError(500, "LEDGER_ACCOUNT_INVALID", `FX clearing account for ${currency} must be a debit-normal asset`);
    }
    return existing.id;
  }
  const result = db.prepare(`INSERT INTO chart_accounts (code, name, type, normal_balance, workspace_id)
    VALUES (?, ?, 'asset', 'debit', ?)`).run(accountCode, `FX clearing (${currency})`, workspaceId);
  return Number(result.lastInsertRowid);
}

export function convertWalletBalance(
  db: Database,
  actor: Actor,
  sourceWalletId: number,
  targetWalletId: number | null,
  sourceMinor: number,
  occurredAt: string,
  description: string,
  targetCurrency?: string,
  rateValue?: string
): { transactionId: string; targetWalletId: number; targetMinor: number; rateScaled: number; rateDate: string; rounding: "half_up" } {
  if (!Number.isSafeInteger(sourceMinor) || sourceMinor <= 0) {
    throw new AppError(400, "LEDGER_INVALID_AMOUNT", "Conversion amount must be a positive integer in minor currency units");
  }
  const date = occurredAt.slice(0, 10);
  assertDate(date, "Transaction date");
  if (targetWalletId !== null && sourceWalletId === targetWalletId) {
    throw new AppError(400, "FX_SAME_WALLET", "Source and destination wallets must be different");
  }

  return inTransaction(db, () => {
    const source = getWallet(db, sourceWalletId, actor.workspaceId);
    let destinationId = targetWalletId;
    if (destinationId === null) {
      if (!targetCurrency) throw new AppError(400, "FX_TARGET_REQUIRED", "A destination wallet or currency is required");
      getCurrencyInfo(targetCurrency);
      if (targetCurrency === source.currency) {
        throw new AppError(400, "FX_SAME_CURRENCY", "Source and destination wallets must use different currencies");
      }
      const existing = db.prepare(`SELECT id FROM wallets
        WHERE currency = ? AND workspace_id = ? AND is_archived = 0 ORDER BY id LIMIT 1`)
        .get(targetCurrency, actor.workspaceId) as { id: number } | undefined;
      destinationId = existing?.id ?? createWalletInTransaction(db, actor, `${targetCurrency} Wallet`, targetCurrency);
    }
    const target = getWallet(db, destinationId, actor.workspaceId);
    if (source.currency === target.currency) {
      throw new AppError(400, "FX_SAME_CURRENCY", "Conversion wallets must use different currencies");
    }
    getCurrencyInfo(source.currency);
    getCurrencyInfo(target.currency);
    const rate = rateValue === undefined
      ? getRate(db, source.currency, target.currency, date, actor.workspaceId)
      : getOrCreateConversionRate(db, actor, source.currency, target.currency, date, rateValue);
    const targetMinor = convertMinorUnits(sourceMinor, rate.rate_scaled, source.currency, target.currency);
    const id = postBalancedEntries(db, actor, "transfer", description, occurredAt, [
      { accountId: clearingAccount(db, source.currency, actor.workspaceId), debit: sourceMinor, credit: 0, currency: source.currency, memo: "FX clearing" },
      { accountId: source.ledger_account_id, debit: 0, credit: sourceMinor, currency: source.currency, memo: description },
      { accountId: target.ledger_account_id, debit: targetMinor, credit: 0, currency: target.currency, memo: description },
      { accountId: clearingAccount(db, target.currency, actor.workspaceId), debit: 0, credit: targetMinor, currency: target.currency, memo: "FX clearing" }
    ], (transactionId) => {
      db.prepare(`INSERT INTO transaction_fx
        (transaction_id, exchange_rate_id, source_wallet_id, target_wallet_id, from_currency, to_currency,
         source_minor, target_minor, rate_scaled, rate_scale, effective_date, rounding_rule)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'half_up')`)
        .run(transactionId, rate.id, source.id, target.id, source.currency, target.currency,
          sourceMinor, targetMinor, rate.rate_scaled, RATE_SCALE, rate.effective_date);
    });
    audit(db, actor, "currency_converted", "transaction", id, null, {
      fromCurrency: source.currency,
      toCurrency: target.currency,
      sourceMinor,
      targetMinor,
      exchangeRateId: rate.id,
      rateScaled: rate.rate_scaled,
      rateScale: RATE_SCALE,
      rateDate: rate.effective_date,
      rounding: "half_up"
    });
    return {
      transactionId: id, targetWalletId: target.id, targetMinor,
      rateScaled: rate.rate_scaled, rateDate: rate.effective_date, rounding: "half_up"
    };
  });
}

export function conversionSnapshot(db: Database, transactionId: string, workspaceId = 1): unknown {
  return db.prepare(`SELECT x.transaction_id, x.source_wallet_id, x.target_wallet_id,
      x.from_currency, x.to_currency, x.source_minor, x.target_minor,
      x.rate_scaled, x.rate_scale, x.effective_date, x.rounding_rule, r.id AS rate_id
    FROM transaction_fx x JOIN exchange_rates r ON r.id = x.exchange_rate_id
    JOIN transactions t ON t.id = x.transaction_id
    WHERE x.transaction_id = ? AND t.workspace_id = ?`).get(transactionId, workspaceId) ?? null;
}
