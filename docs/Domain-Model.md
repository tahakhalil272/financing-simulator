# Domain Model

## Accounting foundation

The application stores money as integer minor units alongside an ISO 4217 currency code. Each posted `transactions` row owns two or more `ledger_entries`; every entry refers to a `chart_accounts` row and contains a non-negative debit, credit, native currency, memo, and optional category. Posting happens in a SQLite transaction, and database constraints reject draft-to-posted transitions unless the transaction is balanced.

Wallets are debit-normal asset accounts. Their balance is the sum of posted wallet-account debits minus credits, filtered to the wallet's own currency. Income, expense, equity, and liability accounts follow the normal-balance convention stored on their chart-account row. Cross-currency conversions retain their rate/date snapshot and use clearing accounts so each currency leg is explicit.

## Major entities and relationships

| Entity | Purpose and important relationships |
| --- | --- |
| `users` | Authenticated account owner, household member, or auditor. Password hashes and bearer-session hashes are stored; audit events retain actor identity and role. |
| `chart_accounts` | Accounting classification and normal balance for wallets and system/domain accounts. |
| `wallets` | Named currency-specific cash accounts, each linked to one debit-normal asset account. |
| `transactions` | A posted income, expense, transfer, opening, or domain event with description, date, and actor. Ledger rows provide its financial effect. |
| `ledger_entries` | Debit/credit rows tied to a transaction and account; optional category powers budget and tax reporting. |
| `month_closures` | One closure per `YYYY-MM`, with owner and timestamp. Reopening deletes the closure and records the reason in audit history. |
| `investment_holdings` | Simulated asset with currency, funding wallet, dedicated asset account, micro-unit quantity, and remaining minor-unit cost basis. |
| `investment_prices` | Immutable dated price snapshots; latest price on or before a report date determines simulated market value. |
| `investment_sales` | Immutable sale record tied to its balanced ledger transaction, with proceeds, allocated basis, and realized gain/loss. |
| `tax_category_mappings` | Case-normalized category-to-tax-bucket mapping. It classifies posted categorized ledger activity without changing entries. |
| `audit_log` | Append-only actor/action/entity history with before/after summaries and timestamp. |

Other persisted domains include dated exchange rates and FX metadata; recurring rules and idempotent occurrence records; monthly budget envelopes; savings goals and movements; debt schedules and payment records; bank import batches, statement lines and duplicate fingerprints.

## Role boundaries

| Capability | Account Owner | Household Member | Auditor |
| --- | --- | --- | --- |
| Read ledger, statements, reconciliation, audit history, investment and tax reports | Yes | Operational views | Yes |
| Create operational transactions, budgets, goals, debts, investment trades/prices, and reconciliation actions | Yes | Yes | No |
| Close/reopen months | Yes | No | No |
| Manage users/roles, tax-category mappings, backup/restore | Yes | No | No |

Authorization is enforced by API middleware, not by whether a control is shown in the UI. All financial mutations pass through the ledger service and audit relevant changes.

## Statements

Monthly trial balances use cumulative posted account activity through the requested month and are grouped by currency. The income statement contains income and expense activity during the month. The balance sheet is cumulative through month end; cumulative earnings are included as current equity so displayed rows reconcile to the balance-sheet totals.
