# Personal Finance and Accounting Simulator

A local-first household finance simulator with an Express API, versioned SQLite migrations, role-based access, double-entry postings, dated currency conversion, recurring transactions, budget envelopes, savings goals, debt amortization, bank CSV reconciliation, currency-separated cash-flow forecasting, monthly close/reopen and financial statements, investment simulation, tax-category summaries, immutable-style audit history, verified JSON snapshots, and an accessible browser UI.

## Requirements

- Node.js 22.13 or newer (uses the built-in `node:sqlite` module)
- npm

## Setup

```powershell
Copy-Item .env.example .env
npm install
npm run build
npm run seed
npm start
```

Open [http://localhost:3000](http://localhost:3000). Set distinct `SEED_OWNER_PASSWORD`, `SEED_MEMBER_PASSWORD`, and `SEED_AUDITOR_PASSWORD` values in your private `.env` before seeding:

| Username | Role |
| --- | --- |
| `owner@demo.local` | Account Owner |
| `member@demo.local` | Household Member |
| `auditor@demo.local` | Auditor |

The role-specific values in `.env.example` are development placeholders; replace them with distinct private passwords of at least 8 characters before seeding. Keep actual credentials in `.env`, not in tracked files. The seed command is idempotent and creates 20 USD wallets, 20 opening balances, and 96 realistic transactions spanning January–December 2025. When a seeded demo account's password differs from its configured value, seeding updates that account using a fresh bcrypt hash. Each account is hashed independently; login behavior remains unchanged.

`DATABASE_PATH` defaults to `./data/finance.sqlite`. The database parent directory is created automatically, and migrations run on startup. If and only if the users table is empty, the server initializes the demo workspace; later restarts leave existing user data intact. Keep `.env` and the database file private. The server requires three distinct, explicitly configured demo seed passwords in production; development placeholders cannot be used in production.

## Cloud deployment with persistent SQLite

Use Node.js 22.13 or newer. Set the build command to `npm install && npm run build` and the start command to `npm start`. Configure `NODE_ENV=production` and distinct strong `SEED_OWNER_PASSWORD`, `SEED_MEMBER_PASSWORD`, and `SEED_AUDITOR_PASSWORD` values in the platform's secret manager. The server listens on the platform-provided `PORT` and binds to `0.0.0.0` in production; Express trusts one reverse proxy hop and session cookies are marked `Secure` in production.

Attach a persistent volume/disk and set `DATABASE_PATH` to a file on its mount, for example `/data/finance.sqlite` when the volume is mounted at `/data`. On Railway, attach a volume mounted at `/data`; on Render, attach a persistent disk with mount path `/data`. Do not use the ephemeral application filesystem or `:memory:` for production data. SQLite WAL sidecar files are created beside the database, so the full mounted directory must be writable and persistent. Back up the database regularly using the app's backup endpoint in addition to the volume.

The sign-in screen also supports creating a personal account and collects the user's full name for the signed-in dashboard greeting. During signup, choose the workspace's base currency and name the initial primary wallet (defaults: USD and “Main Wallet”). The new workspace starts with that wallet at 0.00 in the selected currency and the system accounts needed to post double-entry activity; the seeded demo accounts continue sharing their existing demo workspace. Owners can change the base currency, designate any workspace wallet as primary, and rename the primary wallet from Wallet settings without changing existing ledger entries. Secondary wallets can be archived only after their balance reaches zero; their ledger and audit history remains available, and archived wallets are excluded from active wallet selectors. New accounts can add money through the transaction form's “Add money (deposit)” activity, create additional wallets, and transfer between their own wallets. Remember-me sessions use an HTTP-only cookie and remain valid across server restarts while the SQLite database is retained. The first-login checklist can be dismissed and its completion is saved to the user's account.

## Useful commands

```powershell
npm run dev       # development server with reload
npm run build     # compile src/ to dist/
npm start         # run compiled server
npm run seed      # apply migrations and seed demo data
npm test          # unit/integration/security/recovery tests
npm run typecheck # TypeScript validation
```

Migration files in `migrations/` are applied once in filename order and recorded in `schema_migrations`. Do not edit an applied migration; add a new numbered migration instead.

## Accounting and authorization

- Amounts are integer ISO 4217 minor units (for example, USD cents, JPY whole yen, or KWD fils). The API rejects non-positive, non-integer, unsafe amounts and cross-currency transfers.
- Each financial event is posted in one SQLite `BEGIN IMMEDIATE` transaction. The service validates balanced totals and the database rejects posting unless there are at least two valid ledger entries whose positive debit and credit totals match and use one currency.
- Posted transactions and their ledger entries cannot be edited. Owners and members can delete transactions through `DELETE /api/transactions/:id`; this is atomic, audited, rejected for closed periods, and removes linked ledger rows and associated domain records. Database triggers preserve immutability outside this operation.
- Wallets are debit-normal asset ledger accounts; startup migration normalizes existing wallet accounts and database triggers preserve that classification. Wallet balances are debits minus credits for posted entries in the wallet's native currency. Transfers debit the destination wallet and credit the source wallet.
- Users and financial records are scoped to a workspace. New registrations receive a private workspace; the three seeded demo users remain together in the original demo workspace. Cross-workspace wallet transfers are rejected, and transfers cannot exceed the source wallet's posted balance.
- An owner can manage users and roles, close/reopen months, create/restore backups, and perform operations. Owners and household members can manage operational wallets, transactions, budgets, goals, debts, and reconciliation imports/actions. Auditors have read-only access to ledger entries, statements, audit history, debt schedules, reconciliation data, and forecasts; mutation endpoints return 403.
- Members and owners can post categorized expenses with `POST /api/transactions/expense` and categorized splits with `POST /api/transactions/split`. Categories are stored on expense ledger rows, shown in recent activity, and suggested from existing budget envelopes.
- Owners and members can delete posted transactions with `DELETE /api/transactions/:id`. The endpoint returns `200` with the deleted id, `404` when the transaction is missing, and `409` when accounting-period or linked-record constraints prevent deletion.
- `GET /api/fx/rate?from=USD&to=INR` fetches live rates with an in-memory one-hour cache and a secondary provider fallback. The conversion form offers common currencies, previews the converted amount, and allows editing the rate. Conversion rates are immutable and stored at 8 decimal places; live/manual conversion rates are recorded for the transaction date, while conversions without an explicit rate select the latest matching stored rate on or before that date. Missing destination-currency wallets are created atomically with the conversion. Converted amounts use integer arithmetic with half-up rounding across source and target minor-unit precisions; each transaction records source/target wallets and amounts, exact rate/date, and rounding rule. FX clearing rows preserve equal debit/credit totals in each currency and in the transaction total.
- Recurring rules support daily, weekly, and monthly dates (monthly schedules retain their original day and clamp to the final day of shorter months). Preview is read-only. Running due rules posts each occurrence and advances its next-run date atomically; unique `(rule, occurrence date)` records make reruns idempotent. Runs are initiated with the API, rather than a background daemon.
- Budget envelopes report posted expense debits for trimmed, case-insensitive category matches in the exact currency and month. Actuals are read from categorized expense ledger rows; uncategorized expenses are not inferred into an envelope.
- Savings goal contributions and withdrawals transfer value between a wallet and a dedicated goal asset account. Progress and completion are calculated from posted ledger movements, and withdrawals cannot exceed the current saved balance.
- Debt creation posts loan proceeds as a debit to the selected wallet and a credit to a dedicated credit-normal liability account. The fixed monthly schedule uses APR basis points divided by 12, rounds each period's interest half-up to the currency's minor unit, and adjusts the final principal installment to clear the balance. A payment posts principal reduction and interest expense debits against one wallet cash credit; installments must be paid in order.
- Monthly statements are available for owners, members, and auditors. Trial balances are cumulative through the selected month and reconcile independently by currency; the income statement reports that month's activity; the balance sheet reports month-end assets, liabilities, equity, and cumulative current earnings. Only owners can close or reopen a month. Close requires a balanced trial balance and blocks later postings into that period; reopening requires a 10–500 character reason recorded in the audit log.
- Investment purchases and sales post balanced wallet/asset ledger movements. Quantities use integer micro-units and prices/cost basis use currency minor units with half-up rounding; sales allocate cost basis proportionally, then record realized gains as income or losses as expense. Dated simulated prices determine market and unrealized values without posting ledger events. Owners and members can trade or update prices; auditors are read-only.
- Owners map normalized transaction categories to deductible/non-deductible expense or taxable/tax-exempt income buckets. Monthly tax summaries include only posted, categorized ledger activity with a matching mapping and remain separated by currency.
- Bank statements use UTF-8 CSV with the exact header `date,description,amount,currency`; dates are `YYYY-MM-DD`, amounts are signed decimal values with no excess currency precision, and currency must match the selected wallet. Positive amounts are deposits and negative amounts withdrawals. SHA-256 fingerprints use wallet, date, whitespace/case-normalized description, signed minor-unit amount, and currency, so exact or overlapping re-imports are retained as flagged duplicates rather than posted again. Exact reconciliation matches require the same wallet, date, currency, direction, and amount; transaction timestamps are compared using the browser's IANA time zone so a local statement date still matches across a UTC day boundary. Ambiguous matches require selecting a specific ledger row. Unmatched lines can be explicitly marked as transfers. Owners and members can delete an import batch or an individual statement line; duplicate references and import counts are maintained, while matched ledger transactions are never changed by reconciliation deletion.
- Cash-flow forecasts keep each wallet currency separate and never apply FX implicitly. They start from posted wallet ledger balances, project active recurring rules on their next-run dates, and include unpaid debt installments. Remaining monthly envelope balances are spread evenly through the rest of their budget month; dated savings-goal shortfalls are spread through the target date. Scenario multipliers are expressed in basis points (10,000 = 100%). Budget and recurring expense assumptions may overlap intentionally; forecasts are planning estimates, not ledger postings.
- Login uses bcrypt with cost 12. API sessions can be authenticated with bearer tokens for compatible clients or with the browser's HTTP-only `finance_session` cookie; only SHA-256 token hashes are stored. Remember-me sessions last 30 days, and standard sessions use `SESSION_TTL_HOURS`. Important authentication and mutation events are written to workspace-scoped audit history.
- Month-close rules prevent new transactions from being posted into closed periods. Reopening and restore are owner-only.

## API outline

- `POST /api/auth/register|login|logout`, `GET /api/me`, `POST /api/onboarding/complete`, `GET /api/currencies`
- `GET|POST /api/wallets`, `DELETE /api/wallets/:id` (archives eligible wallets), `GET /api/transactions`, `DELETE /api/transactions/:id`
- `POST /api/transactions/deposit`, `/income`, `/expense`, `/transfer`
- `POST /api/transactions/split`, `GET /api/transactions/:id/splits`
- `GET|POST /api/exchange-rates`, `POST /api/transactions/convert`, `GET /api/transactions/:id/fx`
- `GET|POST /api/recurring`, `PATCH /api/recurring/:id`, `POST /api/recurring/:id/pause|resume|run`, `GET /api/recurring/:id/preview`, `POST /api/recurring/run`
- `GET|POST /api/budget-envelopes`, `GET /api/budget-envelope-categories`, `PATCH /api/budget-envelopes/:id`
- `GET|POST /api/goals`, `GET /api/goals/:id/movements`, `POST /api/goals/:id/contributions|withdrawals`
- `GET|POST /api/debts`, `GET /api/debts/:id/schedule`, `POST /api/debts/:id/installments/:number/pay`
- `GET /api/bank-reconciliation/imports`, `POST|DELETE /api/bank-reconciliation/imports[/:id]`, `GET|DELETE /api/bank-reconciliation/lines[/:id]`, `GET /api/bank-reconciliation/lines/:id/matches`, `POST /api/bank-reconciliation/lines/:id/match|transfer`
- `GET /api/forecasts/cash-flow` (horizon and scenario assumptions are query parameters)
- `GET /api/ledger`, `/api/statements/:walletId`, `/api/statements/monthly/:yearMonth`, `/api/months`, `/api/reconciliation`, `/api/audit`
- `POST /api/months/:yearMonth/close|reopen` (owner only; reopen body requires a reason)
- `GET|POST /api/investments`, `POST /api/investments/:id/prices|sales`, `GET /api/investments/:id/sales`
- `GET|PUT /api/tax-categories`, `GET /api/tax-summary/:yearMonth` (mapping changes are owner-only)
- `GET|POST /api/budgets`, `GET|POST /api/goals`
- `GET|POST /api/users`, `PATCH /api/users/:id/role`
- `GET /api/backup`, `POST /api/restore`

Error responses have a stable `{ "error": { "code": "...", "message": "..." } }` shape. `GET /health` is an unauthenticated liveness check.

Snapshots contain chart accounts, wallets, posted transactions, ledger rows and FX snapshots, debts and installments, bank imports and reconciliation lines, exchange rates, recurring rules/runs, month closures, budgets and envelopes, goals and movements, investment holdings/prices/sales, tax-category mappings, and audit history. They intentionally exclude login sessions and password hashes. Restore validates the SHA-256 checksum, row shapes, references, debt schedules, reconciliation matches, investment-account balances, and every transaction's balance before making changes; legacy snapshots without newer optional tables remain supported. The currently configured users are retained, and immutable local exchange rates and the original local audit history are never removed. A conflicting local rate for the same pair and effective date prevents restore.

## Tests

`npm test` covers credential failures, role boundaries, valid and invalid accounting operations, isolated workspace registration and demo-data preservation, Main Wallet funding and wallet transfers, remembered-cookie authentication and balances across a SQLite/server restart, dated FX rate selection and rounding snapshots, recurring schedule boundaries and idempotency, ledger-derived envelope status, goal contribution/withdrawal controls, amortization math and debt-payment postings, CSV duplicate detection and ledger/transfer reconciliation, cash-flow scenarios, monthly financial statements and close/reopen, investment and tax-summary flows, database-side balance/immutability protections, tampered and round-trip backup recovery, and an API-plus-dashboard acceptance flow.

Submission references and the seeded demo walkthrough are in [`docs/`](./docs/).
