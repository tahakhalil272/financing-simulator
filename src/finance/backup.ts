import { createHash, timingSafeEqual } from "node:crypto";
import type { Database } from "../db/database.js";
import { inTransaction } from "../db/database.js";
import { audit, type Actor } from "../auth/auth.js";
import { AppError } from "../errors.js";
import { isCurrencyCode, minorUnitScale } from "./currency.js";
import { generateAmortizationSchedule } from "./debts.js";

const tables = [
  "chart_accounts", "wallets", "transactions", "ledger_entries", "debts", "debt_installments",
  "bank_imports", "bank_reconciliation_lines", "exchange_rates", "transaction_fx",
  "month_closures", "budgets", "budget_envelopes", "goals", "goal_accounts", "goal_movements",
  "investment_holdings", "investment_prices", "investment_sales", "tax_category_mappings",
  "recurring_rules", "recurring_runs", "audit_log"
] as const;
type TableName = (typeof tables)[number];
const optionalLegacyTables = new Set<TableName>([
  "debts", "debt_installments", "bank_imports", "bank_reconciliation_lines",
  "investment_holdings", "investment_prices", "investment_sales", "tax_category_mappings"
]);
const columns: Record<TableName, string[]> = {
  chart_accounts: ["id", "code", "name", "type", "normal_balance"],
  wallets: ["id", "name", "currency", "ledger_account_id", "created_at", "is_archived"],
  transactions: ["id", "kind", "description", "occurred_at", "created_by", "status", "created_at"],
  ledger_entries: ["id", "transaction_id", "account_id", "debit_minor", "credit_minor", "currency", "memo", "category"],
  debts: ["id", "name", "principal_minor", "annual_rate_bps", "term_months", "currency", "liability_account_id", "payment_wallet_id", "start_date", "origination_transaction_id", "created_by", "created_at"],
  debt_installments: ["debt_id", "installment_number", "due_date", "payment_minor", "principal_minor", "interest_minor", "balance_after_minor", "status", "transaction_id", "paid_at"],
  bank_imports: ["id", "wallet_id", "csv_hash", "total_rows", "imported_rows", "duplicate_rows", "imported_by", "imported_at"],
  bank_reconciliation_lines: ["id", "import_id", "wallet_id", "row_number", "fingerprint", "posted_on", "description", "amount_minor", "currency", "status", "matched_entry_id", "duplicate_of_line_id", "created_at"],
  exchange_rates: ["id", "from_currency", "to_currency", "effective_date", "rate_scaled", "created_by", "created_at"],
  transaction_fx: ["transaction_id", "exchange_rate_id", "source_wallet_id", "target_wallet_id", "from_currency", "to_currency", "source_minor", "target_minor", "rate_scaled", "rate_scale", "effective_date", "rounding_rule"],
  month_closures: ["year_month", "closed_by", "closed_at"],
  budgets: ["id", "name", "category", "amount_minor", "currency", "year_month", "created_by", "created_at"],
  goals: ["id", "name", "target_minor", "currency", "target_date", "created_by", "created_at"],
  budget_envelopes: ["id", "name", "category", "period_month", "currency", "limit_minor", "created_by", "created_at", "updated_at"],
  goal_accounts: ["goal_id", "account_id"],
  goal_movements: ["id", "goal_id", "wallet_id", "transaction_id", "kind", "amount_minor", "created_by", "created_at"],
  investment_holdings: ["id", "symbol", "name", "currency", "wallet_id", "account_id", "units_micros", "cost_basis_minor", "created_by", "created_at"],
  investment_prices: ["id", "investment_id", "price_minor", "effective_date", "created_by", "created_at"],
  investment_sales: ["id", "investment_id", "units_micros", "proceeds_minor", "cost_basis_minor", "realized_gain_minor", "transaction_id", "sold_on", "created_by", "created_at"],
  tax_category_mappings: ["category_key", "category", "bucket", "created_by", "updated_at"],
  recurring_rules: ["id", "name", "kind", "wallet_id", "amount_minor", "description", "frequency", "start_date", "end_date", "next_run_date", "status", "created_by", "created_at", "updated_at"],
  recurring_runs: ["id", "rule_id", "occurrence_date", "transaction_id", "created_at"],
  audit_log: ["id", "actor_id", "actor_username", "actor_role", "action", "entity", "entity_id", "before_json", "after_json", "occurred_at"]
};
type SnapshotPayload = { format: "finance-snapshot-v1"; createdAt: string; tables: Record<TableName, unknown[]> };

function checksum(payload: SnapshotPayload): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function createBackup(db: Database): object {
  const data = Object.fromEntries(tables.map((table) => [
    table,
    table === "transaction_fx"
      ? db.prepare(`SELECT ${columns[table].join(", ")} FROM transaction_fx x
        JOIN transactions t ON t.id = x.transaction_id WHERE t.workspace_id = 1 ORDER BY 1`).all()
      : db.prepare(`SELECT ${columns[table].join(", ")} FROM ${table} WHERE workspace_id = 1 ORDER BY 1`).all()
  ])) as Record<TableName, unknown[]>;
  const payload: SnapshotPayload = { format: "finance-snapshot-v1", createdAt: new Date().toISOString(), tables: data };
  return { ...payload, checksum: checksum(payload) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validDateOnly(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function dateCouldMatchLocalDay(timestamp: string, dateOnly: string): boolean {
  const timestampDay = Math.floor(Date.parse(timestamp) / 86_400_000);
  const statementDay = Math.floor(Date.parse(`${dateOnly}T00:00:00.000Z`) / 86_400_000);
  return Math.abs(timestampDay - statementDay) <= 1;
}

function validMonth(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

function addMonthsClamped(origin: string, monthOffset: number): string {
  const [yearText, monthText, dayText] = origin.split("-");
  const targetMonth = new Date(Date.UTC(Number(yearText), Number(monthText) - 1 + monthOffset, 1));
  const year = targetMonth.getUTCFullYear();
  const month = targetMonth.getUTCMonth() + 1;
  const finalDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, "0")}-${String(Math.min(Number(dayText), finalDay)).padStart(2, "0")}`;
}

function validJsonText(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

function validateSnapshot(input: unknown): SnapshotPayload {
  if (!isRecord(input) || input.format !== "finance-snapshot-v1" || typeof input.createdAt !== "string" ||
      !isRecord(input.tables) || typeof input.checksum !== "string" || !/^[a-f0-9]{64}$/.test(input.checksum)) {
    throw new AppError(400, "BACKUP_INVALID_FORMAT", "Backup format or checksum field is invalid");
  }
  const actualNames = Object.keys(input.tables).sort();
  const actualNameSet = new Set(actualNames);
  const requiredNames = tables.filter((table) => !optionalLegacyTables.has(table));
  const validTableSet = actualNames.every((name) => (tables as readonly string[]).includes(name)) &&
    requiredNames.every((name) => actualNameSet.has(name));
  if (!validDate(input.createdAt) || !validTableSet) {
    throw new AppError(400, "BACKUP_INVALID_FORMAT", "Backup timestamp or table set is invalid");
  }
  const originalPayload = {
    format: input.format as SnapshotPayload["format"],
    createdAt: input.createdAt,
    tables: input.tables as Record<TableName, unknown[]>
  };
  const expected = checksum(originalPayload);
  const supplied = Buffer.from(input.checksum, "hex");
  const actual = Buffer.from(expected, "hex");
  if (supplied.length !== actual.length || !timingSafeEqual(supplied, actual)) {
    throw new AppError(400, "BACKUP_CHECKSUM_MISMATCH", "Backup integrity check failed");
  }
  const payload: SnapshotPayload = { format: "finance-snapshot-v1", createdAt: input.createdAt, tables: {} as Record<TableName, unknown[]> };
  for (const table of tables) {
    const rows = table in input.tables ? input.tables[table] :
      (optionalLegacyTables.has(table) ? [] : undefined);
    if (!Array.isArray(rows) || rows.some((row) => !isRecord(row))) {
      throw new AppError(400, "BACKUP_INVALID_FORMAT", `Backup table ${table} is missing or invalid`);
    }
    if (rows.some((row) => {
      const keys = Object.keys(row as Record<string, unknown>).sort();
      const expected = [...columns[table]].sort();
      const legacyLedgerEntry = table === "ledger_entries" &&
        JSON.stringify(keys) === JSON.stringify(expected.filter((column) => column !== "category"));
      const legacyWallet = table === "wallets" &&
        JSON.stringify(keys) === JSON.stringify(expected.filter((column) => column !== "is_archived"));
      return JSON.stringify(keys) !== JSON.stringify(expected) && !legacyLedgerEntry && !legacyWallet;
    })) {
      throw new AppError(400, "BACKUP_INVALID_DATA", `Backup table ${table} has an invalid row shape`);
    }
    payload.tables[table] = rows;
  }
  payload.tables.ledger_entries = (payload.tables.ledger_entries as Array<Record<string, unknown>>)
    .map((row) => row.category === undefined ? { ...row, category: null } : row);
  payload.tables.wallets = (payload.tables.wallets as Array<Record<string, unknown>>)
    .map((row) => row.is_archived === undefined ? { ...row, is_archived: 0 } : row);
  const accounts = new Set<number>();
  const accountCodes = new Set<string>();
  const accountTypes = new Map<number, string>();
  const accountNormalBalances = new Map<number, string>();
  const transactions = new Set<string>();
  const transactionKinds = new Map<string, string>();
  const transactionDates = new Map<string, string>();
  for (const row of payload.tables.chart_accounts as Array<Record<string, unknown>>) {
    if (!Number.isSafeInteger(row.id) || Number(row.id) < 1 || typeof row.code !== "string" || typeof row.name !== "string" ||
        !["asset", "liability", "equity", "income", "expense"].includes(String(row.type)) ||
        !["debit", "credit"].includes(String(row.normal_balance))) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid chart account");
    }
    if (accounts.has(row.id as number) || accountCodes.has(row.code)) throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains duplicate chart accounts");
    accounts.add(row.id as number);
    accountCodes.add(row.code);
    accountTypes.set(row.id as number, String(row.type));
    accountNormalBalances.set(row.id as number, String(row.normal_balance));
  }
  const interestAccount = (payload.tables.chart_accounts as Array<Record<string, unknown>>)
    .find((row) => row.code === "SYS-INTEREST");
  if (interestAccount && (interestAccount.type !== "expense" || interestAccount.normal_balance !== "debit")) {
    throw new AppError(400, "BACKUP_INVALID_DATA", "Interest expense account has an invalid classification");
  }
  for (const row of payload.tables.transactions as Array<Record<string, unknown>>) {
    if (typeof row.id !== "string" || !row.id || !["income", "expense", "transfer", "opening"].includes(String(row.kind)) ||
        typeof row.description !== "string" || !row.description || !validDate(row.occurred_at) ||
        !validDate(row.created_at) || row.status !== "posted" ||
        (row.created_by !== null && (!Number.isSafeInteger(row.created_by) || Number(row.created_by) < 1))) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid or unposted transaction");
    }
    if (transactions.has(row.id)) throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains duplicate transaction ids");
    transactions.add(row.id);
    transactionKinds.set(row.id, String(row.kind));
    transactionDates.set(row.id, row.occurred_at);
  }
  const totals = new Map<string, { debit: number; credit: number; count: number; byCurrency: Map<string, { debit: number; credit: number }> }>();
  const transactionCurrencies = new Map<string, Set<string>>();
  const entryIds = new Set<number>();
  for (const row of payload.tables.ledger_entries as Array<Record<string, unknown>>) {
    if (typeof row.transaction_id !== "string" || !transactions.has(row.transaction_id) ||
        !Number.isSafeInteger(row.id) || Number(row.id) < 1 || entryIds.has(row.id as number) ||
        !Number.isSafeInteger(row.account_id) || !accounts.has(row.account_id as number) ||
        !Number.isSafeInteger(row.debit_minor) || !Number.isSafeInteger(row.credit_minor) ||
        Number(row.debit_minor) < 0 || Number(row.credit_minor) < 0 ||
        (Number(row.debit_minor) > 0) === (Number(row.credit_minor) > 0) ||
        (row.category !== null && (typeof row.category !== "string" ||
          row.category.trim() !== row.category || row.category.length < 1 || row.category.length > 100)) ||
        typeof row.currency !== "string" || !isCurrencyCode(row.currency)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid ledger entry or reference");
    }
    entryIds.add(row.id as number);
    const total = totals.get(row.transaction_id) ?? { debit: 0, credit: 0, count: 0, byCurrency: new Map() };
    total.debit += row.debit_minor as number;
    total.credit += row.credit_minor as number;
    total.count++;
    const currencyTotal = total.byCurrency.get(row.currency as string) ?? { debit: 0, credit: 0 };
    currencyTotal.debit += row.debit_minor as number;
    currencyTotal.credit += row.credit_minor as number;
    total.byCurrency.set(row.currency as string, currencyTotal);
    if (!Number.isSafeInteger(total.debit) || !Number.isSafeInteger(total.credit)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup ledger totals exceed the supported amount range");
    }
    totals.set(row.transaction_id, total);
    const currencies = transactionCurrencies.get(row.transaction_id) ?? new Set<string>();
    currencies.add(row.currency);
    transactionCurrencies.set(row.transaction_id, currencies);
  }
  const rates = new Map<number, { from: string; to: string; date: string; scaled: number }>();
  const rateKeys = new Set<string>();
  for (const row of payload.tables.exchange_rates as Array<Record<string, unknown>>) {
    const key = `${row.from_currency}:${row.to_currency}:${row.effective_date}`;
    if (!Number.isSafeInteger(row.id) || Number(row.id) < 1 || rates.has(row.id as number) ||
        typeof row.from_currency !== "string" || !isCurrencyCode(row.from_currency) ||
        typeof row.to_currency !== "string" || !isCurrencyCode(row.to_currency) || row.from_currency === row.to_currency ||
        !validDateOnly(row.effective_date) || !Number.isSafeInteger(row.rate_scaled) ||
        Number(row.rate_scaled) <= 0 || Number(row.rate_scaled) > 1_000_000_000_000 ||
        !Number.isSafeInteger(row.created_by) || !validDate(row.created_at) || rateKeys.has(key)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid or duplicate exchange rate");
    }
    rates.set(row.id as number, {
      from: row.from_currency, to: row.to_currency, date: row.effective_date, scaled: row.rate_scaled as number
    });
    rateKeys.add(key);
  }
  const fxSnapshots = new Map<string, Record<string, unknown>>();
  for (const row of payload.tables.transaction_fx as Array<Record<string, unknown>>) {
    const rate = rates.get(row.exchange_rate_id as number);
    if (typeof row.transaction_id !== "string" || !transactions.has(row.transaction_id) ||
        fxSnapshots.has(row.transaction_id) || !rate || transactionKinds.get(row.transaction_id) !== "transfer" ||
        row.from_currency !== rate.from || row.to_currency !== rate.to ||
        !validDateOnly(row.effective_date) || row.effective_date !== rate.date ||
        row.effective_date > transactionDates.get(row.transaction_id)! || row.rate_scaled !== rate.scaled ||
        !Number.isSafeInteger(row.source_wallet_id) || !Number.isSafeInteger(row.target_wallet_id) ||
        row.source_wallet_id === row.target_wallet_id ||
        !Number.isSafeInteger(row.source_minor) || Number(row.source_minor) <= 0 ||
        !Number.isSafeInteger(row.target_minor) || Number(row.target_minor) <= 0 ||
        row.rate_scale !== 100000000 || row.rounding_rule !== "half_up" ||
        row.from_currency === row.to_currency ||
        typeof row.from_currency !== "string" || !isCurrencyCode(row.from_currency) ||
        typeof row.to_currency !== "string" || !isCurrencyCode(row.to_currency)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid FX transaction snapshot");
    }
    const sourceScale = BigInt(minorUnitScale(row.from_currency as string));
    const targetScale = BigInt(minorUnitScale(row.to_currency as string));
    const denominator = 100000000n * sourceScale;
    const numerator = BigInt(row.source_minor as number) * BigInt(row.rate_scaled as number) * targetScale;
    const expectedTarget = (numerator + denominator / 2n) / denominator;
    if (expectedTarget !== BigInt(row.target_minor as number)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "FX snapshot target amount does not match the stored rate and rounding rule");
    }
    fxSnapshots.set(row.transaction_id, row);
  }
  for (const id of transactions) {
    const total = totals.get(id);
    if (!total || total.count < 2 || total.debit <= 0 || total.debit !== total.credit) {
      throw new AppError(400, "BACKUP_UNBALANCED_LEDGER", `Backup transaction ${id} is not balanced`);
    }
    if ([...total.byCurrency.values()].some((value) => value.debit !== value.credit)) {
      throw new AppError(400, "BACKUP_UNBALANCED_LEDGER", `Backup transaction ${id} is not balanced by currency`);
    }
    const currencies = transactionCurrencies.get(id)?.size;
    if ((currencies === 2) !== fxSnapshots.has(id) || (currencies !== 1 && currencies !== 2)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", `Backup transaction ${id} mixes currencies`);
    }
  }
  const walletIds = new Set<number>();
  const walletAccounts = new Set<number>();
  const walletCurrencies = new Map<number, string>();
  const walletsById = new Map<number, Record<string, unknown>>();
  for (const row of payload.tables.wallets as Array<Record<string, unknown>>) {
    if (!Number.isSafeInteger(row.id) || Number(row.id) < 1 || walletIds.has(row.id as number) ||
        !Number.isSafeInteger(row.ledger_account_id) || !accounts.has(row.ledger_account_id as number) ||
        accountTypes.get(row.ledger_account_id as number) !== "asset" ||
        accountNormalBalances.get(row.ledger_account_id as number) !== "debit" ||
        walletAccounts.has(row.ledger_account_id as number) ||
        ![0, 1].includes(row.is_archived as number) ||
        typeof row.name !== "string" || !row.name || typeof row.currency !== "string" || !isCurrencyCode(row.currency) ||
        !validDate(row.created_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid wallet");
    }
    walletIds.add(row.id as number);
    walletAccounts.add(row.ledger_account_id as number);
    walletCurrencies.set(row.ledger_account_id as number, row.currency);
    walletsById.set(row.id as number, row);
  }
  for (const row of payload.tables.ledger_entries as Array<Record<string, unknown>>) {
    const expectedCurrency = walletCurrencies.get(row.account_id as number);
    if (expectedCurrency && expectedCurrency !== row.currency) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Wallet ledger entry currency does not match its wallet");
    }
  }
  for (const [transactionId, row] of fxSnapshots) {
    const source = (payload.tables.wallets as Array<Record<string, unknown>>)
      .find((wallet) => wallet.id === row.source_wallet_id);
    const target = (payload.tables.wallets as Array<Record<string, unknown>>)
      .find((wallet) => wallet.id === row.target_wallet_id);
    const entries = (payload.tables.ledger_entries as Array<Record<string, unknown>>)
      .filter((entry) => entry.transaction_id === transactionId);
    if (!source || !target || source.currency !== row.from_currency || target.currency !== row.to_currency ||
        !entries.some((entry) => entry.account_id === source.ledger_account_id &&
          entry.currency === row.from_currency && entry.credit_minor === row.source_minor) ||
        !entries.some((entry) => entry.account_id === target.ledger_account_id &&
          entry.currency === row.to_currency && entry.debit_minor === row.target_minor)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "FX snapshot does not match the transaction wallet ledger entries");
    }
  }
  const months = new Set<string>();
  for (const row of payload.tables.month_closures as Array<Record<string, unknown>>) {
    if (!validMonth(row.year_month) || months.has(row.year_month) ||
        !Number.isSafeInteger(row.closed_by) || Number(row.closed_by) < 1 || !validDate(row.closed_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid month closure");
    }
    months.add(row.year_month);
  }
  const budgetIds = new Set<string>();
  for (const row of payload.tables.budgets as Array<Record<string, unknown>>) {
    if (typeof row.id !== "string" || !row.id || budgetIds.has(row.id) || typeof row.name !== "string" || !row.name ||
        typeof row.category !== "string" || !row.category || !Number.isSafeInteger(row.amount_minor) ||
        Number(row.amount_minor) <= 0 || typeof row.currency !== "string" || !isCurrencyCode(row.currency) ||
        !validMonth(row.year_month) || !Number.isSafeInteger(row.created_by) || Number(row.created_by) < 1 || !validDate(row.created_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid budget");
    }
    budgetIds.add(row.id);
  }
  const goalIds = new Set<string>();
  for (const row of payload.tables.goals as Array<Record<string, unknown>>) {
    if (typeof row.id !== "string" || !row.id || goalIds.has(row.id) || typeof row.name !== "string" || !row.name ||
        !Number.isSafeInteger(row.target_minor) || Number(row.target_minor) <= 0 ||
        typeof row.currency !== "string" || !isCurrencyCode(row.currency) ||
        (row.target_date !== null && typeof row.target_date !== "string") ||
        !Number.isSafeInteger(row.created_by) || Number(row.created_by) < 1 || !validDate(row.created_at) ||
        (row.target_date !== null && !validDate(row.target_date))) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid goal");
    }
    goalIds.add(row.id);
  }
  const goalAccountIds = new Set<string>();
  const goalLinkedAccounts = new Set<number>();
  const goalAccounts = new Map<string, number>();
  for (const row of payload.tables.goal_accounts as Array<Record<string, unknown>>) {
    if (typeof row.goal_id !== "string" || !goalIds.has(row.goal_id) ||
        !Number.isSafeInteger(row.account_id) || !accounts.has(row.account_id as number) ||
        accountTypes.get(row.account_id as number) !== "asset" ||
        goalAccountIds.has(row.goal_id) || goalLinkedAccounts.has(row.account_id as number)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid savings goal account mapping");
    }
    goalAccountIds.add(row.goal_id);
    goalLinkedAccounts.add(row.account_id as number);
    goalAccounts.set(row.goal_id, row.account_id as number);
  }
  if ([...goalIds].some((id) => !goalAccountIds.has(id))) {
    throw new AppError(400, "BACKUP_INVALID_DATA", "Every savings goal must have a ledger account");
  }
  const envelopeIds = new Set<string>();
  for (const row of payload.tables.budget_envelopes as Array<Record<string, unknown>>) {
    if (typeof row.id !== "string" || !row.id || envelopeIds.has(row.id) ||
        typeof row.name !== "string" || !row.name || typeof row.category !== "string" || !row.category ||
        !validMonth(row.period_month) || typeof row.currency !== "string" || !isCurrencyCode(row.currency) ||
        !Number.isSafeInteger(row.limit_minor) || Number(row.limit_minor) <= 0 ||
        !Number.isSafeInteger(row.created_by) || !validDate(row.created_at) || !validDate(row.updated_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid budget envelope");
    }
    envelopeIds.add(row.id);
  }
  const recurringIds = new Set<string>();
  for (const row of payload.tables.recurring_rules as Array<Record<string, unknown>>) {
    if (typeof row.id !== "string" || !row.id || recurringIds.has(row.id) ||
        typeof row.name !== "string" || !row.name || !["income", "expense"].includes(String(row.kind)) ||
        !walletIds.has(row.wallet_id as number) || !Number.isSafeInteger(row.amount_minor) || Number(row.amount_minor) <= 0 ||
        typeof row.description !== "string" || !["daily", "weekly", "monthly"].includes(String(row.frequency)) ||
        !validDateOnly(row.start_date) || !validDateOnly(row.next_run_date) ||
        (row.end_date !== null && !validDateOnly(row.end_date)) ||
        (row.end_date !== null && (row.end_date as string) < (row.start_date as string)) ||
        !["active", "paused", "completed"].includes(String(row.status)) ||
        !Number.isSafeInteger(row.created_by) || !validDate(row.created_at) || !validDate(row.updated_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid recurring rule");
    }
    recurringIds.add(row.id);
  }
  const runKeys = new Set<string>();
  const runTransactionIds = new Set<string>();
  for (const row of payload.tables.recurring_runs as Array<Record<string, unknown>>) {
    const key = `${row.rule_id}:${row.occurrence_date}`;
    if (!Number.isSafeInteger(row.id) || Number(row.id) < 1 || typeof row.rule_id !== "string" ||
        !recurringIds.has(row.rule_id) || !validDateOnly(row.occurrence_date) ||
        typeof row.transaction_id !== "string" || !transactions.has(row.transaction_id) ||
        runKeys.has(key) || runTransactionIds.has(row.transaction_id) || !validDate(row.created_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid or duplicate recurring occurrence");
    }
    runKeys.add(key);
    runTransactionIds.add(row.transaction_id);
  }
  const movementTransactions = new Set<string>();
  for (const row of payload.tables.goal_movements as Array<Record<string, unknown>>) {
    if (!Number.isSafeInteger(row.id) || Number(row.id) < 1 || typeof row.goal_id !== "string" ||
        !goalIds.has(row.goal_id) || !walletIds.has(row.wallet_id as number) ||
        typeof row.transaction_id !== "string" || !transactions.has(row.transaction_id) ||
        movementTransactions.has(row.transaction_id) || !["contribution", "withdrawal"].includes(String(row.kind)) ||
        !Number.isSafeInteger(row.amount_minor) || Number(row.amount_minor) <= 0 ||
        !Number.isSafeInteger(row.created_by) || !validDate(row.created_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid savings goal movement");
    }
    const goalAccountId = goalAccounts.get(row.goal_id);
    const wallet = (payload.tables.wallets as Array<Record<string, unknown>>)
      .find((item) => item.id === row.wallet_id);
    const ledger = (payload.tables.ledger_entries as Array<Record<string, unknown>>)
      .filter((entry) => entry.transaction_id === row.transaction_id);
    const goalDebit = ledger.some((entry) => entry.account_id === goalAccountId &&
      entry.debit_minor === row.amount_minor && entry.credit_minor === 0);
    const goalCredit = ledger.some((entry) => entry.account_id === goalAccountId &&
      entry.credit_minor === row.amount_minor && entry.debit_minor === 0);
    const walletDebit = wallet && ledger.some((entry) => entry.account_id === wallet.ledger_account_id &&
      entry.debit_minor === row.amount_minor && entry.currency === wallet.currency);
    const walletCredit = wallet && ledger.some((entry) => entry.account_id === wallet.ledger_account_id &&
      entry.credit_minor === row.amount_minor && entry.currency === wallet.currency);
    if (!wallet || (row.kind === "contribution" ? !goalDebit || !walletCredit : !goalCredit || !walletDebit)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Savings goal movement does not match its wallet and goal ledger entries");
    }
    movementTransactions.add(row.transaction_id);
  }

  const debtIds = new Set<string>();
  const debtAccountIds = new Set<number>();
  const debtRows = new Map<string, Record<string, unknown>>();
  const originationTransactions = new Set<string>();
  for (const row of payload.tables.debts as Array<Record<string, unknown>>) {
    const wallet = walletsById.get(row.payment_wallet_id as number);
    const liabilityId = row.liability_account_id as number;
    if (typeof row.id !== "string" || !row.id || debtIds.has(row.id) ||
        typeof row.name !== "string" || !row.name.trim() || row.name.length > 100 ||
        !Number.isSafeInteger(row.principal_minor) || Number(row.principal_minor) <= 0 ||
        !Number.isSafeInteger(row.annual_rate_bps) || Number(row.annual_rate_bps) < 0 || Number(row.annual_rate_bps) > 100000 ||
        !Number.isSafeInteger(row.term_months) || Number(row.term_months) < 1 || Number(row.term_months) > 600 ||
        typeof row.currency !== "string" || !isCurrencyCode(row.currency) ||
        !accounts.has(liabilityId) || accountTypes.get(liabilityId) !== "liability" ||
        accountNormalBalances.get(liabilityId) !== "credit" || debtAccountIds.has(liabilityId) ||
        !wallet || wallet.currency !== row.currency || !validDateOnly(row.start_date) ||
        typeof row.origination_transaction_id !== "string" || !transactions.has(row.origination_transaction_id) ||
        transactionKinds.get(row.origination_transaction_id) !== "opening" ||
        originationTransactions.has(row.origination_transaction_id) ||
        !Number.isSafeInteger(row.created_by) || Number(row.created_by) < 1 || !validDate(row.created_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid debt or reference");
    }
    const fundingEntries = (payload.tables.ledger_entries as Array<Record<string, unknown>>)
      .filter((entry) => entry.transaction_id === row.origination_transaction_id);
    if (!fundingEntries.some((entry) => entry.account_id === wallet.ledger_account_id &&
          entry.debit_minor === row.principal_minor && entry.currency === row.currency) ||
        !fundingEntries.some((entry) => entry.account_id === liabilityId &&
          entry.credit_minor === row.principal_minor && entry.currency === row.currency)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Debt origination does not match the funding ledger entries");
    }
    debtIds.add(row.id);
    debtAccountIds.add(liabilityId);
    debtRows.set(row.id, row);
    originationTransactions.add(row.origination_transaction_id);
  }
  const installmentsByDebt = new Map<string, Map<number, Record<string, unknown>>>();
  const paidInstallmentTransactions = new Set<string>();
  for (const row of payload.tables.debt_installments as Array<Record<string, unknown>>) {
    const debtId = row.debt_id as string;
    const debt = debtRows.get(debtId);
    const number = row.installment_number as number;
    const installments = installmentsByDebt.get(debtId) ?? new Map<number, Record<string, unknown>>();
    if (!debt || !Number.isSafeInteger(number) || number < 1 ||
        number > (debt.term_months as number) || installments.has(number) ||
        !validDateOnly(row.due_date) || row.due_date !== addMonthsClamped(debt.start_date as string, number) ||
        !Number.isSafeInteger(row.payment_minor) || Number(row.payment_minor) <= 0 ||
        !Number.isSafeInteger(row.principal_minor) || Number(row.principal_minor) <= 0 ||
        !Number.isSafeInteger(row.interest_minor) || Number(row.interest_minor) < 0 ||
        row.payment_minor !== (row.principal_minor as number) + (row.interest_minor as number) ||
        !Number.isSafeInteger(row.balance_after_minor) || Number(row.balance_after_minor) < 0 ||
        !["scheduled", "paid"].includes(String(row.status)) ||
        (row.status === "scheduled" && (row.transaction_id !== null || row.paid_at !== null)) ||
        (row.status === "paid" && (typeof row.transaction_id !== "string" ||
          !transactions.has(row.transaction_id) || transactionKinds.get(row.transaction_id) !== "expense" ||
          !validDate(row.paid_at) || paidInstallmentTransactions.has(row.transaction_id)))) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid debt installment");
    }
    if (row.status === "paid") {
      const debtWallet = walletsById.get(debt.payment_wallet_id as number)!;
      const paymentEntries = (payload.tables.ledger_entries as Array<Record<string, unknown>>)
        .filter((entry) => entry.transaction_id === row.transaction_id);
      const interestAccount = (payload.tables.chart_accounts as Array<Record<string, unknown>>)
        .find((account) => account.code === "SYS-INTEREST");
      const interestMatches = row.interest_minor === 0 || (interestAccount !== undefined &&
        paymentEntries.some((entry) => entry.account_id === interestAccount.id &&
          entry.debit_minor === row.interest_minor && entry.currency === debt.currency));
      if (!paymentEntries.some((entry) => entry.account_id === debt.liability_account_id &&
            entry.debit_minor === row.principal_minor && entry.currency === debt.currency) ||
          !interestMatches ||
          !paymentEntries.some((entry) => entry.account_id === debtWallet.ledger_account_id &&
            entry.credit_minor === row.payment_minor && entry.currency === debt.currency)) {
        throw new AppError(400, "BACKUP_INVALID_DATA", "Debt payment does not match its ledger entries");
      }
      paidInstallmentTransactions.add(row.transaction_id as string);
    }
    installments.set(number, row);
    installmentsByDebt.set(debtId, installments);
  }
  for (const [debtId, debt] of debtRows) {
    const schedule = installmentsByDebt.get(debtId);
    if (!schedule || schedule.size !== debt.term_months) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Debt schedule does not contain every installment");
    }
    const expectedSchedule = generateAmortizationSchedule(
      debt.principal_minor as number,
      debt.annual_rate_bps as number,
      debt.term_months as number,
      debt.start_date as string
    );
    let balance = debt.principal_minor as number;
    let foundScheduled = false;
    for (let number = 1; number <= (debt.term_months as number); number++) {
      const installment = schedule.get(number);
      const expected = expectedSchedule[number - 1];
      if (!installment || (installment.principal_minor as number) > balance ||
          installment.principal_minor !== expected.principalMinor ||
          installment.interest_minor !== expected.interestMinor ||
          installment.payment_minor !== expected.paymentMinor ||
          installment.balance_after_minor !== balance - (installment.principal_minor as number) ||
          installment.balance_after_minor !== expected.balanceAfterMinor ||
          (number === debt.term_months && installment.balance_after_minor !== 0) ||
          (foundScheduled && installment.status === "paid")) {
        throw new AppError(400, "BACKUP_INVALID_DATA", "Debt installments do not form a valid amortization schedule");
      }
      if (installment.status === "scheduled") foundScheduled = true;
      balance = installment.balance_after_minor as number;
    }
  }

  const importIds = new Set<string>();
  const imports = new Map<string, Record<string, unknown>>();
  for (const row of payload.tables.bank_imports as Array<Record<string, unknown>>) {
    if (typeof row.id !== "string" || !row.id || importIds.has(row.id) ||
        !walletsById.has(row.wallet_id as number) ||
        typeof row.csv_hash !== "string" || !/^[a-f0-9]{64}$/.test(row.csv_hash) ||
        !Number.isSafeInteger(row.total_rows) || Number(row.total_rows) < 1 ||
        !Number.isSafeInteger(row.imported_rows) || Number(row.imported_rows) < 0 ||
        !Number.isSafeInteger(row.duplicate_rows) || Number(row.duplicate_rows) < 0 ||
        row.total_rows !== (row.imported_rows as number) + (row.duplicate_rows as number) ||
        !Number.isSafeInteger(row.imported_by) || Number(row.imported_by) < 1 || !validDate(row.imported_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid bank statement import");
    }
    importIds.add(row.id);
    imports.set(row.id, row);
  }
  const bankLineIds = new Set<number>();
  const bankLineKeys = new Set<string>();
  const bankLines = new Map<number, Record<string, unknown>>();
  const matchedEntryIds = new Set<number>();
  const linesByImport = new Map<string, Array<Record<string, unknown>>>();
  for (const row of payload.tables.bank_reconciliation_lines as Array<Record<string, unknown>>) {
    const id = row.id as number;
    const importId = row.import_id as string;
    const importRow = imports.get(importId);
    const wallet = walletsById.get(row.wallet_id as number);
    const key = `${importId}:${row.row_number}`;
    if (!Number.isSafeInteger(id) || id < 1 || bankLineIds.has(id) || !importRow ||
        !wallet || importRow.wallet_id !== row.wallet_id ||
        !Number.isSafeInteger(row.row_number) || Number(row.row_number) < 1 || bankLineKeys.has(key) ||
        typeof row.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(row.fingerprint) ||
        !validDateOnly(row.posted_on) || typeof row.description !== "string" ||
        !row.description.trim() || row.description.trim() !== row.description || row.description.length > 200 ||
        !Number.isSafeInteger(row.amount_minor) || Number(row.amount_minor) === 0 ||
        typeof row.currency !== "string" || !isCurrencyCode(row.currency) || wallet.currency !== row.currency ||
        !["unmatched", "matched", "transfer", "duplicate"].includes(String(row.status)) ||
        (row.status === "matched" && (!Number.isSafeInteger(row.matched_entry_id) ||
          row.duplicate_of_line_id !== null || matchedEntryIds.has(row.matched_entry_id as number))) ||
        (row.status !== "matched" && row.matched_entry_id !== null) ||
        (row.status === "duplicate" && !Number.isSafeInteger(row.duplicate_of_line_id)) ||
        (row.status !== "duplicate" && row.duplicate_of_line_id !== null) || !validDate(row.created_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid bank reconciliation line");
    }
    const expectedFingerprint = createHash("sha256").update([
      row.wallet_id,
      row.posted_on,
      (row.description as string).toLocaleLowerCase("en-US"),
      row.amount_minor,
      row.currency
    ].join("\u001f")).digest("hex");
    if (expectedFingerprint !== row.fingerprint) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Statement line fingerprint does not match its stored values");
    }
    if (row.status === "matched") {
      const entry = (payload.tables.ledger_entries as Array<Record<string, unknown>>)
        .find((candidate) => candidate.id === row.matched_entry_id);
      const walletEntryAccount = wallet.ledger_account_id;
      const amount = Math.abs(row.amount_minor as number);
      const debitDirection = (row.amount_minor as number) > 0;
      const occurredAt = entry ? transactionDates.get(entry.transaction_id as string) : undefined;
      if (!entry || entry.account_id !== walletEntryAccount || entry.currency !== row.currency ||
          (debitDirection ? entry.debit_minor !== amount || entry.credit_minor !== 0 :
            entry.credit_minor !== amount || entry.debit_minor !== 0) ||
          !occurredAt || !dateCouldMatchLocalDay(occurredAt, row.posted_on as string)) {
        throw new AppError(400, "BACKUP_INVALID_DATA", "Matched statement line does not match its ledger entry");
      }
      matchedEntryIds.add(row.matched_entry_id as number);
    }
    bankLineIds.add(id);
    bankLineKeys.add(key);
    bankLines.set(id, row);
    const importLines = linesByImport.get(importId) ?? [];
    importLines.push(row);
    linesByImport.set(importId, importLines);
  }
  for (const [id, row] of bankLines) {
    if (row.status !== "duplicate") continue;
    const original = bankLines.get(row.duplicate_of_line_id as number);
    if (!original || original.status === "duplicate" || original.wallet_id !== row.wallet_id ||
        original.fingerprint !== row.fingerprint || original.id === id) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Duplicate statement line does not reference its original row");
    }
  }
  for (const [id, importRow] of imports) {
    const lines = linesByImport.get(id) ?? [];
    const duplicateCount = lines.filter((line) => line.status === "duplicate").length;
    if (lines.length !== importRow.total_rows || duplicateCount !== importRow.duplicate_rows ||
        lines.length - duplicateCount !== importRow.imported_rows) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Statement import row totals do not match its reconciliation lines");
    }
  }

  const investmentIds = new Set<string>();
  const investmentAccounts = new Set<number>();
  for (const row of payload.tables.investment_holdings as Array<Record<string, unknown>>) {
    const wallet = walletsById.get(row.wallet_id as number);
    const accountId = row.account_id as number;
    const ledgerBalance = (payload.tables.ledger_entries as Array<Record<string, unknown>>)
      .filter((entry) => entry.account_id === accountId && entry.currency === row.currency)
      .reduce((sum, entry) => sum + Number(entry.debit_minor) - Number(entry.credit_minor), 0);
    if (typeof row.id !== "string" || !row.id || investmentIds.has(row.id) ||
        typeof row.symbol !== "string" || !/^[A-Z0-9.-]{1,12}$/.test(row.symbol) ||
        typeof row.name !== "string" || !row.name.trim() || row.name.trim() !== row.name || row.name.length > 100 ||
        typeof row.currency !== "string" || !isCurrencyCode(row.currency) || !wallet || wallet.currency !== row.currency ||
        !Number.isSafeInteger(accountId) || !accounts.has(accountId) ||
        accountTypes.get(accountId) !== "asset" || accountNormalBalances.get(accountId) !== "debit" ||
        investmentAccounts.has(accountId) ||
        !Number.isSafeInteger(row.units_micros) || Number(row.units_micros) < 0 ||
        !Number.isSafeInteger(row.cost_basis_minor) || Number(row.cost_basis_minor) < 0 ||
        ((row.units_micros as number) === 0) !== ((row.cost_basis_minor as number) === 0) ||
        ledgerBalance !== row.cost_basis_minor ||
        !Number.isSafeInteger(row.created_by) || Number(row.created_by) < 1 || !validDate(row.created_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid investment holding");
    }
    investmentIds.add(row.id);
    investmentAccounts.add(accountId);
  }
  const investmentPriceIds = new Set<number>();
  const investmentPriceKeys = new Set<string>();
  for (const row of payload.tables.investment_prices as Array<Record<string, unknown>>) {
    const key = `${row.investment_id}:${row.effective_date}`;
    if (!Number.isSafeInteger(row.id) || Number(row.id) < 1 || investmentPriceIds.has(row.id as number) ||
        typeof row.investment_id !== "string" || !investmentIds.has(row.investment_id) ||
        !Number.isSafeInteger(row.price_minor) || Number(row.price_minor) <= 0 ||
        !validDateOnly(row.effective_date) || investmentPriceKeys.has(key) ||
        !Number.isSafeInteger(row.created_by) || Number(row.created_by) < 1 || !validDate(row.created_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid investment price snapshot");
    }
    investmentPriceIds.add(row.id as number);
    investmentPriceKeys.add(key);
  }
  const saleIds = new Set<string>();
  const saleTransactions = new Set<string>();
  for (const row of payload.tables.investment_sales as Array<Record<string, unknown>>) {
    const holding = (payload.tables.investment_holdings as Array<Record<string, unknown>>)
      .find((candidate) => candidate.id === row.investment_id);
    const wallet = holding ? walletsById.get(holding.wallet_id as number) : undefined;
    const saleEntries = (payload.tables.ledger_entries as Array<Record<string, unknown>>)
      .filter((entry) => entry.transaction_id === row.transaction_id);
    const walletEntry = saleEntries.find((entry) => entry.account_id === wallet?.ledger_account_id);
    const investmentEntry = saleEntries.find((entry) => entry.account_id === holding?.account_id);
    const gainEntry = saleEntries.find((entry) => entry.category === holding?.symbol);
    const realizedGain = Number(row.realized_gain_minor);
    const transactionDate = transactionDates.get(row.transaction_id as string);
    const realizedEntry = realizedGain >= 0
      ? realizedGain === 0 || (gainEntry?.credit_minor === realizedGain && gainEntry.debit_minor === 0)
      : saleEntries.some((entry) => accountTypes.get(entry.account_id as number) === "expense" &&
        entry.debit_minor === -realizedGain && entry.credit_minor === 0);
    if (typeof row.id !== "string" || !row.id || saleIds.has(row.id) ||
        typeof row.investment_id !== "string" || !holding || !wallet ||
        !Number.isSafeInteger(row.units_micros) || Number(row.units_micros) <= 0 ||
        !Number.isSafeInteger(row.proceeds_minor) || Number(row.proceeds_minor) <= 0 ||
        !Number.isSafeInteger(row.cost_basis_minor) || Number(row.cost_basis_minor) <= 0 ||
        !Number.isSafeInteger(row.realized_gain_minor) ||
        realizedGain !== Number(row.proceeds_minor) - Number(row.cost_basis_minor) ||
        typeof row.transaction_id !== "string" || !transactions.has(row.transaction_id) ||
        transactionKinds.get(row.transaction_id) !== "transfer" || saleTransactions.has(row.transaction_id) ||
        !validDateOnly(row.sold_on) || transactionDate?.slice(0, 10) !== row.sold_on ||
        !walletEntry || walletEntry.debit_minor !== row.proceeds_minor || walletEntry.credit_minor !== 0 ||
        !investmentEntry || investmentEntry.credit_minor !== row.cost_basis_minor || investmentEntry.debit_minor !== 0 ||
        !realizedEntry || !Number.isSafeInteger(row.created_by) || Number(row.created_by) < 1 ||
        !validDate(row.created_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid investment sale");
    }
    saleIds.add(row.id);
    saleTransactions.add(row.transaction_id);
  }
  const taxCategoryKeys = new Set<string>();
  const taxBuckets = ["deductible_expense", "non_deductible_expense", "taxable_income", "tax_exempt_income"];
  for (const row of payload.tables.tax_category_mappings as Array<Record<string, unknown>>) {
    if (typeof row.category_key !== "string" || !row.category_key ||
        typeof row.category !== "string" || !row.category.trim() || row.category.trim() !== row.category ||
        row.category.length > 100 || row.category_key !== row.category.toLocaleLowerCase("en-US") ||
        !taxBuckets.includes(String(row.bucket)) || taxCategoryKeys.has(row.category_key) ||
        !Number.isSafeInteger(row.created_by) || Number(row.created_by) < 1 || !validDate(row.updated_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid tax category mapping");
    }
    taxCategoryKeys.add(row.category_key);
  }

  const auditIds = new Set<number>();
  for (const row of payload.tables.audit_log as Array<Record<string, unknown>>) {
    if (!Number.isSafeInteger(row.id) || Number(row.id) < 1 || auditIds.has(row.id as number) ||
        (row.actor_id !== null && (!Number.isSafeInteger(row.actor_id) || Number(row.actor_id) < 1)) ||
        typeof row.actor_username !== "string" ||
        !["owner", "member", "auditor", "anonymous"].includes(String(row.actor_role)) ||
        typeof row.action !== "string" || typeof row.entity !== "string" ||
        (row.entity_id !== null && typeof row.entity_id !== "string") ||
        !validJsonText(row.before_json) || !validJsonText(row.after_json) || !validDate(row.occurred_at)) {
      throw new AppError(400, "BACKUP_INVALID_DATA", "Backup contains an invalid audit event");
    }
    auditIds.add(row.id as number);
  }
  return payload;
}

export function restoreBackup(db: Database, actor: Actor, input: unknown): void {
  const payload = validateSnapshot(input);
  const workspace = db.prepare("SELECT primary_wallet_id AS primaryWalletId FROM workspaces WHERE id = 1")
    .get() as { primaryWalletId: number | null } | undefined;
  const userIds = new Set((db.prepare("SELECT id FROM users WHERE workspace_id = 1").all() as Array<{ id: number }>).map((user) => user.id));
  const references = [
    ...(payload.tables.transactions as Array<Record<string, unknown>>).map((row) => row.created_by),
    ...(payload.tables.exchange_rates as Array<Record<string, unknown>>).map((row) => row.created_by),
    ...(payload.tables.month_closures as Array<Record<string, unknown>>).map((row) => row.closed_by),
    ...(payload.tables.budgets as Array<Record<string, unknown>>).map((row) => row.created_by),
    ...(payload.tables.budget_envelopes as Array<Record<string, unknown>>).map((row) => row.created_by),
    ...(payload.tables.goals as Array<Record<string, unknown>>).map((row) => row.created_by),
    ...(payload.tables.recurring_rules as Array<Record<string, unknown>>).map((row) => row.created_by),
    ...(payload.tables.goal_movements as Array<Record<string, unknown>>).map((row) => row.created_by),
    ...(payload.tables.debts as Array<Record<string, unknown>>).map((row) => row.created_by),
    ...(payload.tables.bank_imports as Array<Record<string, unknown>>).map((row) => row.imported_by),
    ...(payload.tables.investment_holdings as Array<Record<string, unknown>>).map((row) => row.created_by),
    ...(payload.tables.investment_prices as Array<Record<string, unknown>>).map((row) => row.created_by),
    ...(payload.tables.investment_sales as Array<Record<string, unknown>>).map((row) => row.created_by),
    ...(payload.tables.tax_category_mappings as Array<Record<string, unknown>>).map((row) => row.created_by),
    ...(payload.tables.audit_log as Array<Record<string, unknown>>).map((row) => row.actor_id)
  ];
  if (references.some((id) => id !== null && (!Number.isInteger(id) || !userIds.has(id as number)))) {
    throw new AppError(400, "BACKUP_INVALID_REFERENCE", "Backup references users that do not exist in this installation");
  }
  for (const row of payload.tables.exchange_rates as Array<Record<string, unknown>>) {
    const existing = db.prepare(`SELECT rate_scaled FROM exchange_rates
      WHERE from_currency = ? AND to_currency = ? AND effective_date = ?`)
      .get(row.from_currency as string, row.to_currency as string, row.effective_date as string) as { rate_scaled: number } | undefined;
    if (existing && existing.rate_scaled !== row.rate_scaled) {
      throw new AppError(409, "BACKUP_RATE_CONFLICT", `A different ${row.from_currency}/${row.to_currency} rate already exists for ${row.effective_date}`);
    }
  }
  inTransaction(db, () => {
    db.prepare("INSERT INTO restore_context (id) VALUES (1)").run();
    db.prepare("DELETE FROM recurring_runs WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM goal_movements WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM investment_sales WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM investment_prices WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM investment_holdings WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM tax_category_mappings WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM bank_reconciliation_lines WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM bank_imports WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM debt_installments WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM debts WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM recurring_rules WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM goal_accounts WHERE workspace_id = 1").run();
    db.prepare(`DELETE FROM transaction_fx WHERE transaction_id IN
      (SELECT id FROM transactions WHERE workspace_id = 1)`).run();
    db.prepare("DELETE FROM ledger_entries WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM transactions WHERE workspace_id = 1").run();
    db.prepare("UPDATE workspaces SET primary_wallet_id = NULL WHERE id = 1").run();
    db.prepare("DELETE FROM wallets WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM budget_envelopes WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM month_closures WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM budgets WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM goals WHERE workspace_id = 1").run();
    db.prepare("DELETE FROM chart_accounts WHERE workspace_id = 1").run();
    for (const table of tables) {
      const rows = payload.tables[table] as Array<Record<string, unknown>>;
      if (rows.length === 0) continue;
      if (table === "exchange_rates") {
        for (const row of rows) {
          db.prepare(`INSERT OR IGNORE INTO exchange_rates
            (from_currency, to_currency, effective_date, rate_scaled, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?)`).run(
            row.from_currency as string, row.to_currency as string, row.effective_date as string,
            row.rate_scaled as number, row.created_by as number, row.created_at as string
          );
        }
        continue;
      }
      const tableColumns = table === "audit_log" ? columns.audit_log.filter((column) => column !== "id") : columns[table];
      const insert = db.prepare(`INSERT INTO ${table} (${tableColumns.join(", ")}) VALUES (${tableColumns.map(() => "?").join(", ")})`);
      for (const sourceRow of rows) {
        let row = sourceRow;
        if (table !== "audit_log" && (Object.keys(row).length !== tableColumns.length || tableColumns.some((column) => !(column in row)))) {
          throw new AppError(400, "BACKUP_INVALID_DATA", `Backup table ${table} has inconsistent row shapes`);
        }
        if (table === "audit_log") {
          const exists = db.prepare(`SELECT 1 FROM audit_log WHERE actor_username = ? AND actor_role = ? AND action = ?
            AND entity = ? AND entity_id IS ? AND before_json IS ? AND after_json IS ? AND occurred_at = ?`).get(
            row.actor_username as string, row.actor_role as string, row.action as string, row.entity as string,
            row.entity_id as string | null, row.before_json as string | null, row.after_json as string | null, row.occurred_at as string
          );
          if (exists) continue;
        }
        if (table === "transaction_fx") {
          const originalRate = (payload.tables.exchange_rates as Array<Record<string, unknown>>)
            .find((rate) => rate.id === row.exchange_rate_id);
          if (!originalRate) throw new AppError(400, "BACKUP_INVALID_REFERENCE", "FX snapshot has no matching historical rate");
          const restoredRate = db.prepare(`SELECT id FROM exchange_rates
            WHERE from_currency = ? AND to_currency = ? AND effective_date = ? AND rate_scaled = ?`)
            .get(originalRate.from_currency as string, originalRate.to_currency as string,
              originalRate.effective_date as string, originalRate.rate_scaled as number) as { id: number } | undefined;
          if (!restoredRate) throw new AppError(400, "BACKUP_INVALID_REFERENCE", "Historical FX rate could not be restored");
          row = { ...row, exchange_rate_id: restoredRate.id };
        }
        insert.run(...tableColumns.map((column) => row[column] as string | number | null));
      }
    }
    db.prepare(`UPDATE ledger_entries SET category = (
      SELECT a.name FROM chart_accounts a
      WHERE a.id = ledger_entries.account_id AND a.workspace_id = ledger_entries.workspace_id
        AND a.type = 'expense' AND a.code LIKE 'EXP-%'
    ) WHERE workspace_id = 1 AND category IS NULL AND EXISTS (
      SELECT 1 FROM chart_accounts a
      WHERE a.id = ledger_entries.account_id AND a.workspace_id = ledger_entries.workspace_id
        AND a.type = 'expense' AND a.code LIKE 'EXP-%'
    )`).run();
    db.prepare(`INSERT OR IGNORE INTO chart_accounts (code, name, type, normal_balance)
      VALUES ('SYS-INTEREST', 'Interest expense', 'expense', 'debit')`).run();
    const restoredPrimary = workspace?.primaryWalletId == null ? undefined : db.prepare(
      "SELECT id FROM wallets WHERE id = ? AND workspace_id = 1 AND is_archived = 0"
    ).get(workspace.primaryWalletId) as { id: number } | undefined;
    const fallbackPrimary = db.prepare("SELECT id FROM wallets WHERE workspace_id = 1 AND is_archived = 0 ORDER BY id LIMIT 1")
      .get() as { id: number } | undefined;
    db.prepare("UPDATE workspaces SET primary_wallet_id = ? WHERE id = 1")
      .run(restoredPrimary?.id ?? fallbackPrimary?.id ?? null);
    db.prepare("DELETE FROM restore_context WHERE id = 1").run();
    audit(db, actor, "backup_restored", "snapshot", payload.createdAt, null, { format: payload.format });
  });
}
