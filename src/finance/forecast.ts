import type { Database } from "../db/database.js";
import { AppError } from "../errors.js";
import { listEnvelopes } from "./envelopes.js";
import { listSavingsGoals } from "./goals.js";
import { listRecurringRules, previewRecurringRule } from "./recurring.js";

export type ForecastInput = {
  horizonDays: number;
  startDate?: string;
  recurringIncomeBps: number;
  recurringExpenseBps: number;
  debtPaymentsBps: number;
  budgetSpendBps: number;
  goalFundingBps: number;
};

type ForecastEvent = { description: string; kind: "inflow" | "outflow"; amountMinor: number };
type DayTotals = { inflowMinor: number; outflowMinor: number; items: ForecastEvent[] };
type RecurringForecastRule = {
  id: string;
  name: string;
  kind: "income" | "expense";
  walletId: number;
  amountMinor: number;
  nextRunDate: string;
};

function assertDate(value: string): void {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new AppError(400, "FORECAST_INVALID_DATE", "Start date must be a valid YYYY-MM-DD date");
  }
}

function addDays(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function scaleAmount(amount: number, basisPoints: number): number {
  const scaled = Number((BigInt(amount) * BigInt(basisPoints) + 5000n) / 10000n);
  if (!Number.isSafeInteger(scaled)) {
    throw new AppError(400, "FORECAST_AMOUNT_TOO_LARGE", "Scenario produces an amount outside the supported range");
  }
  return scaled;
}

function validateInput(input: ForecastInput, startDate: string): void {
  if (!Number.isInteger(input.horizonDays) || input.horizonDays < 1 || input.horizonDays > 365) {
    throw new AppError(400, "FORECAST_INVALID_HORIZON", "Forecast horizon must be from 1 to 365 days");
  }
  assertDate(startDate);
  const factors = [
    input.recurringIncomeBps, input.recurringExpenseBps, input.debtPaymentsBps,
    input.budgetSpendBps, input.goalFundingBps
  ];
  if (factors.some((factor) => !Number.isInteger(factor) || factor < 0 || factor > 20000)) {
    throw new AppError(400, "FORECAST_INVALID_SCENARIO", "Scenario percentages must be integers from 0 to 20000 basis points");
  }
}

function daysBetweenInclusive(startDate: string, endDate: string): number {
  return Math.floor((Date.parse(`${endDate}T00:00:00.000Z`) - Date.parse(`${startDate}T00:00:00.000Z`)) / 86400000) + 1;
}

export function projectCashFlow(db: Database, input: ForecastInput, workspaceId = 1): object {
  const startDate = input.startDate ?? new Date().toISOString().slice(0, 10);
  validateInput(input, startDate);
  const endDate = addDays(startDate, input.horizonDays - 1);
  const balances = db.prepare(`SELECT w.currency,
      COALESCE(SUM(CASE WHEN t.id IS NOT NULL THEN e.debit_minor - e.credit_minor ELSE 0 END), 0) AS balance_minor
    FROM wallets w
    LEFT JOIN ledger_entries e ON e.account_id = w.ledger_account_id AND e.currency = w.currency
      AND e.workspace_id = w.workspace_id
    LEFT JOIN transactions t ON t.id = e.transaction_id AND t.workspace_id = w.workspace_id AND t.status = 'posted'
    WHERE w.workspace_id = ?
    GROUP BY w.currency ORDER BY w.currency`).all(workspaceId) as Array<{ currency: string; balance_minor: number }>;
  const openingBalances = new Map(balances.map((row) => [row.currency, Number(row.balance_minor)]));
  const currencies = new Set(openingBalances.keys());
  const events = new Map<string, Map<string, DayTotals>>();

  const addEvent = (date: string, currency: string, event: ForecastEvent): void => {
    if (date < startDate || date > endDate || event.amountMinor === 0) return;
    currencies.add(currency);
    let byCurrency = events.get(date);
    if (!byCurrency) {
      byCurrency = new Map();
      events.set(date, byCurrency);
    }
    let totals = byCurrency.get(currency);
    if (!totals) {
      totals = { inflowMinor: 0, outflowMinor: 0, items: [] };
      byCurrency.set(currency, totals);
    }
    if (event.kind === "inflow") totals.inflowMinor += event.amountMinor;
    else totals.outflowMinor += event.amountMinor;
    if (!Number.isSafeInteger(totals.inflowMinor) || !Number.isSafeInteger(totals.outflowMinor)) {
      throw new AppError(400, "FORECAST_AMOUNT_TOO_LARGE", "Forecast daily totals exceed the supported amount range");
    }
    totals.items.push(event);
  };

  // Recurring events are projected from the persisted next-run date; past due occurrences are not posted or double-counted.
  const walletCurrencies = new Map((db.prepare("SELECT id, currency FROM wallets WHERE workspace_id = ?")
    .all(workspaceId) as Array<{ id: number; currency: string }>)
    .map((wallet) => [wallet.id, wallet.currency]));
  const recurringRules = listRecurringRules(db, "", "active", workspaceId) as RecurringForecastRule[];
  for (const rule of recurringRules) {
    const currency = walletCurrencies.get(rule.walletId);
    if (!currency) continue;
    const dates = previewRecurringRule(db, rule.id, endDate, Math.min(1000, input.horizonDays + 1), workspaceId);
    for (const date of dates) {
      if (date < startDate) continue;
      const isIncome = rule.kind === "income";
      addEvent(date, currency, {
        kind: isIncome ? "inflow" : "outflow",
        amountMinor: scaleAmount(rule.amountMinor, isIncome ? input.recurringIncomeBps : input.recurringExpenseBps),
        description: `Recurring: ${rule.name}`
      });
    }
  }

  const installments = db.prepare(`SELECT i.due_date, i.payment_minor, d.currency, d.name
    FROM debt_installments i JOIN debts d ON d.id = i.debt_id
    WHERE i.status = 'scheduled' AND i.due_date BETWEEN ? AND ? AND i.workspace_id = ? AND d.workspace_id = ?
    ORDER BY i.due_date, d.name`).all(startDate, endDate, workspaceId, workspaceId) as Array<{
      due_date: string; payment_minor: number; currency: string; name: string
    }>;
  for (const installment of installments) {
    addEvent(installment.due_date, installment.currency, {
      kind: "outflow",
      amountMinor: scaleAmount(installment.payment_minor, input.debtPaymentsBps),
      description: `Debt payment: ${installment.name}`
    });
  }

  // Budget envelope spend is spread evenly through each intersecting month; recurring expenses can overlap by design.
  const envelopes = listEnvelopes(db, "", "", "", workspaceId) as Array<{
    category: string; period_month: string; currency: string; remaining_minor: number
  }>;
  for (const envelope of envelopes) {
    const monthStart = `${envelope.period_month}-01`;
    const [yearText, monthText] = envelope.period_month.split("-");
    const monthEnd = new Date(Date.UTC(Number(yearText), Number(monthText), 0)).toISOString().slice(0, 10);
    const segmentStart = startDate > monthStart ? startDate : monthStart;
    const segmentEnd = endDate < monthEnd ? endDate : monthEnd;
    if (segmentStart > segmentEnd || envelope.remaining_minor <= 0) continue;
    const amount = scaleAmount(Number(envelope.remaining_minor), input.budgetSpendBps);
    const dayCount = daysBetweenInclusive(segmentStart, monthEnd);
    const base = Math.floor(amount / dayCount);
    const remainder = amount % dayCount;
    const projectedDays = daysBetweenInclusive(segmentStart, segmentEnd);
    for (let offset = 0; offset < projectedDays; offset++) {
      const dailyAmount = base + (offset < remainder ? 1 : 0);
      addEvent(addDays(segmentStart, offset), envelope.currency, {
        kind: "outflow",
        amountMinor: dailyAmount,
        description: `Budget: ${envelope.category}`
      });
    }
  }

  // Goal funding is a planned wallet outflow distributed evenly from the forecast start through the goal date.
  const goals = listSavingsGoals(db, "", "", workspaceId) as Array<{
    name: string; target_date: string | null; currency: string; remaining_minor: number
  }>;
  for (const goal of goals) {
    if (!goal.target_date || goal.target_date < startDate || goal.remaining_minor <= 0) continue;
    const plannedEnd = goal.target_date < endDate ? goal.target_date : endDate;
    const totalDays = daysBetweenInclusive(startDate, goal.target_date);
    const amount = scaleAmount(Number(goal.remaining_minor), input.goalFundingBps);
    const base = Math.floor(amount / totalDays);
    const remainder = amount % totalDays;
    const projectedDays = daysBetweenInclusive(startDate, plannedEnd);
    for (let offset = 0; offset < projectedDays; offset++) {
      const dailyAmount = base + (offset < remainder ? 1 : 0);
      addEvent(addDays(startDate, offset), goal.currency, {
        kind: "outflow",
        amountMinor: dailyAmount,
        description: `Goal funding: ${goal.name}`
      });
    }
  }

  const projections = [...currencies].sort().map((currency) => {
    let closingBalanceMinor = openingBalances.get(currency) ?? 0;
    let totalInflowsMinor = 0;
    let totalOutflowsMinor = 0;
    const days: Array<{
      date: string; inflowMinor: number; outflowMinor: number; closingBalanceMinor: number; items: ForecastEvent[]
    }> = [];
    for (let offset = 0; offset < input.horizonDays; offset++) {
      const date = addDays(startDate, offset);
      const totals = events.get(date)?.get(currency) ?? { inflowMinor: 0, outflowMinor: 0, items: [] };
      totalInflowsMinor += totals.inflowMinor;
      totalOutflowsMinor += totals.outflowMinor;
      closingBalanceMinor += totals.inflowMinor - totals.outflowMinor;
      if (![totalInflowsMinor, totalOutflowsMinor, closingBalanceMinor].every(Number.isSafeInteger)) {
        throw new AppError(400, "FORECAST_AMOUNT_TOO_LARGE", "Forecast balance exceeds the supported amount range");
      }
      days.push({ date, ...totals, closingBalanceMinor });
    }
    return {
      currency,
      openingBalanceMinor: openingBalances.get(currency) ?? 0,
      totalInflowsMinor,
      totalOutflowsMinor,
      endingBalanceMinor: closingBalanceMinor,
      days
    };
  });

  return {
    startDate,
    endDate,
    horizonDays: input.horizonDays,
    assumptions: {
      recurringIncomeBps: input.recurringIncomeBps,
      recurringExpenseBps: input.recurringExpenseBps,
      debtPaymentsBps: input.debtPaymentsBps,
      budgetSpendBps: input.budgetSpendBps,
      goalFundingBps: input.goalFundingBps
    },
    currencies: projections
  };
}
