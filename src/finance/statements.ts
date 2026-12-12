import type { Database } from "../db/database.js";
import { AppError } from "../errors.js";

type AccountActivity = {
  accountId: number;
  code: string;
  name: string;
  type: "asset" | "liability" | "equity" | "income" | "expense";
  normalBalance: "debit" | "credit";
  currency: string;
  debitMinor: number;
  creditMinor: number;
};

function assertYearMonth(yearMonth: string): void {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth)) {
    throw new AppError(400, "VALIDATION_ERROR", "Month must use YYYY-MM format");
  }
}

function accountActivity(db: Database, yearMonth: string, cumulative: boolean, workspaceId: number): AccountActivity[] {
  const comparison = cumulative ? "<=" : "=";
  return db.prepare(`SELECT a.id AS accountId, a.code, a.name, a.type, a.normal_balance AS normalBalance,
      e.currency, SUM(e.debit_minor) AS debitMinor, SUM(e.credit_minor) AS creditMinor
    FROM ledger_entries e
    JOIN transactions t ON t.id = e.transaction_id AND t.workspace_id = e.workspace_id AND t.status = 'posted'
    JOIN chart_accounts a ON a.id = e.account_id AND a.workspace_id = e.workspace_id
    WHERE substr(t.occurred_at, 1, 7) ${comparison} ? AND t.workspace_id = ? AND e.workspace_id = ?
    GROUP BY a.id, e.currency
    ORDER BY e.currency, a.code`).all(yearMonth, workspaceId, workspaceId) as AccountActivity[];
}

function currencyTotals<T extends { currency: string }>(
  rows: T[],
  create: (rows: T[]) => Record<string, number | string | boolean>
): Array<Record<string, number | string | boolean>> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const group = grouped.get(row.currency) ?? [];
    group.push(row);
    grouped.set(row.currency, group);
  }
  return [...grouped.entries()].sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, group]) => ({ currency, ...create(group) }));
}

export function getMonthlyFinancialStatements(db: Database, yearMonth: string, workspaceId = 1) {
  assertYearMonth(yearMonth);
  const cumulative = accountActivity(db, yearMonth, true, workspaceId);
  const monthly = accountActivity(db, yearMonth, false, workspaceId);

  const trialBalanceRows = cumulative.map((row) => {
    const netDebit = row.debitMinor - row.creditMinor;
    return {
      ...row,
      debitBalanceMinor: Math.max(0, netDebit),
      creditBalanceMinor: Math.max(0, -netDebit)
    };
  });
  const trialBalanceTotals = currencyTotals(trialBalanceRows, (rows) => {
    const debitMinor = rows.reduce((sum, row) => sum + row.debitBalanceMinor, 0);
    const creditMinor = rows.reduce((sum, row) => sum + row.creditBalanceMinor, 0);
    return { debitMinor, creditMinor, balanced: debitMinor === creditMinor };
  });

  const incomeRows = monthly.filter((row) => row.type === "income" || row.type === "expense").map((row) => ({
    ...row,
    amountMinor: row.type === "income" ? row.creditMinor - row.debitMinor : row.debitMinor - row.creditMinor
  }));
  const incomeStatementTotals = currencyTotals(incomeRows, (rows) => {
    const incomeMinor = rows.filter((row) => row.type === "income")
      .reduce((sum, row) => sum + row.amountMinor, 0);
    const expensesMinor = rows.filter((row) => row.type === "expense")
      .reduce((sum, row) => sum + row.amountMinor, 0);
    return { incomeMinor, expensesMinor, netIncomeMinor: incomeMinor - expensesMinor };
  });

  const balanceRows = cumulative.filter((row) =>
    row.type === "asset" || row.type === "liability" || row.type === "equity"
  ).map((row) => ({
    ...row,
    balanceMinor: row.normalBalance === "debit" ? row.debitMinor - row.creditMinor : row.creditMinor - row.debitMinor
  }));
  const balanceSheetTotals = currencyTotals(cumulative, (rows) => {
    const balanceRowsForCurrency = balanceRows.filter((row) => row.currency === rows[0].currency);
    const toNormalBalance = (row: AccountActivity) =>
      row.normalBalance === "debit" ? row.debitMinor - row.creditMinor : row.creditMinor - row.debitMinor;
    const assetsMinor = balanceRowsForCurrency.filter((row) => row.type === "asset")
      .reduce((sum, row) => sum + row.balanceMinor, 0);
    const liabilitiesMinor = balanceRowsForCurrency.filter((row) => row.type === "liability")
      .reduce((sum, row) => sum + row.balanceMinor, 0);
    const equityMinor = balanceRowsForCurrency.filter((row) => row.type === "equity")
      .reduce((sum, row) => sum + row.balanceMinor, 0);
    const netIncomeMinor = rows.filter((row) => row.type === "income" || row.type === "expense")
      .reduce((sum, row) => sum + (row.type === "income" ? toNormalBalance(row) : -toNormalBalance(row)), 0);
    const totalEquityMinor = equityMinor + netIncomeMinor;
    const liabilitiesAndEquityMinor = liabilitiesMinor + totalEquityMinor;
    return {
      assetsMinor,
      liabilitiesMinor,
      equityMinor,
      netIncomeMinor,
      totalEquityMinor,
      liabilitiesAndEquityMinor,
      balanced: assetsMinor === liabilitiesAndEquityMinor
    };
  });

  const balanceSheetRows = [
    ...balanceRows,
    ...balanceSheetTotals
      .map((row) => ({
        accountId: 0,
        code: "CURRENT-EARNINGS",
        name: "Current earnings",
        type: "equity" as const,
        normalBalance: "credit" as const,
        currency: String(row.currency),
        debitMinor: 0,
        creditMinor: 0,
        balanceMinor: row.netIncomeMinor as number
      }))
  ].sort((left, right) => left.currency.localeCompare(right.currency) || left.code.localeCompare(right.code));

  const [yearText, monthText] = yearMonth.split("-");
  const asOfDate = new Date(Date.UTC(Number(yearText), Number(monthText), 0)).toISOString().slice(0, 10);
  return {
    yearMonth,
    asOfDate,
    trialBalance: {
      rows: trialBalanceRows,
      totals: trialBalanceTotals,
      balanced: trialBalanceTotals.every((row) => row.balanced)
    },
    incomeStatement: { rows: incomeRows, totals: incomeStatementTotals },
    balanceSheet: { rows: balanceSheetRows, totals: balanceSheetTotals }
  };
}
