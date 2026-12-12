# Algorithm Explanation: Forecasting and Investment Simulation

## Cash-flow forecast

`projectCashFlow` returns a planning projection and never writes ledger rows. The requested horizon is limited to 1–365 days, dates are validated in UTC, and each scenario factor is an integer number of basis points from 0 to 20,000 (100% is 10,000). Scaling uses integer arithmetic with half-up rounding:

`scenario amount = round_half_up(base minor units × factor bps / 10,000)`

The service starts with posted wallet balances computed as wallet-account debits minus credits, grouped by each wallet's native currency. It does not convert or net currencies. For each day/currency it adds the following forecast-only events:

1. Active recurring rules contribute their previewed scheduled income or expense dates and configured amounts, scaled by the income/expense scenario factors.
2. Scheduled debt installments inside the horizon are outflows scaled by the debt-payment factor.
3. Each positive remaining budget envelope is an outflow plan. Its scaled remaining amount is spread in integer minor units across the days from the later of forecast start or budget-month start through that budget month end. Any division remainder is assigned one minor unit at a time to the earliest projected days.
4. Each goal with a future target date and a positive shortfall contributes a planned outflow spread across forecast start through the earlier of the horizon end or target date, using the goal funding factor.

Daily totals are accumulated in deterministic date/currency order to produce daily and ending balances. Values are checked for safe-integer overflow. Recurring expense and budget assumptions can describe the same spending and therefore may intentionally overlap; results are estimates, not ledger postings. Scenario factors at zero disable the corresponding assumed activity.

## Investment amounts and returns

Investment units are stored as integer micro-units (`1,000,000` micro-units per whole unit). Prices, proceeds, and basis use the selected wallet currency's minor units. Trade values use half-up integer arithmetic:

`trade minor units = round_half_up(units micros × unit price minor units / 1,000,000)`

A purchase debits a dedicated debit-normal investment asset and credits the funding wallet in one balanced transaction. A sale debits wallet proceeds and credits the asset by the basis allocated to the sold quantity. Partial sales allocate basis proportionally with half-up rounding; a full liquidation takes the exact remaining basis to eliminate residual rounding drift. If a partial sale would consume all remaining basis, it is rejected and the user must liquidate the remaining units together. The realized difference between proceeds and basis posts as income when positive or expense when negative.

Price snapshots are immutable and unique per holding/date. The effective date is a calendar date (`YYYY-MM-DD`), not a timestamp: the browser sends the date-input value unchanged, the API validates that exact date format, and the service stores it without UTC conversion. The date field's default uses the browser's local calendar date. A second price on the same holding and date is rejected; the conflict message includes the date. As-of valuation selects the latest snapshot not later than the requested date. Market value is rounded to minor units; unrealized gain is market value less remaining basis. Realized gain is the sum of persisted sale records. Updating a simulated price is not itself a ledger transaction.

## Monthly financial statements

For a selected month, trial balance and balance-sheet account activity are cumulative through month-end; the income statement is restricted to that month. Debits/credits are aggregated separately by currency. Account balances use each account's normal-balance convention. Cumulative net income is the normal-balance income less expense activity through the selected month and is displayed in a synthetic current-earnings equity row, making displayed balance-sheet equity consistent with the total.
