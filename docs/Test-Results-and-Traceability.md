# Test Results and Traceability

## Verification record

Executed in the project workspace on Windows with Node.js `v26.13.1` and npm `11.20.0`:

| Command/check | Actual result |
| --- | --- |
| `npm run build` | Passed (`tsc`, exit code 0). |
| `npm test` | Passed: 1 test file, 24 tests passed, 0 failed. |
| `node --check public\app.js` | Passed (exit code 0). |
| `GET http://localhost:3000/health` | HTTP 200, `{"status":"ok"}` after restarting the rebuilt server. |
| Browser open at `http://localhost:3000/` | Page title `Household Ledger \| Finance Simulator`; sign-in form and labeled username/password fields rendered. |

The browser check above verifies the served login shell only. The API-plus-dashboard acceptance flow below uses Supertest against the Express application and checks served dashboard controls and script content; it is not represented as a browser-driven authenticated session.

## Requirement-to-code-to-test matrix

| Requirement | Implementation | Verification |
| --- | --- | --- |
| Monthly trial balance, monthly income statement, and cumulative balance sheet by currency | [`statements.ts`](../src/finance/statements.ts), monthly statement and month routes in [`app.ts`](../src/app.ts) | `returns balanced monthly trial balance, activity statement, and balance sheet to auditors`; regression assertion verifies current earnings equal cumulative net income. |
| Owner-only close/reopen, closed-period posting block, required reason and audit trail | [`app.ts`](../src/app.ts), shared posting guard in [`ledger.ts`](../src/finance/ledger.ts) | `enforces owner-only month close and blocks postings in closed periods`; acceptance test also verifies auditor denial and reopen reason path. |
| Ledger-backed investment purchases/sales, dated price snapshots, valuation and realized gains | [`investments.ts`](../src/finance/investments.ts), [`006_investments_and_tax.sql`](../migrations/006_investments_and_tax.sql) | `simulates balanced investment trades and summarizes mapped taxable activity` covers balanced sale rows, partial basis, duplicate price rejection, and excessive sale rejection. |
| Tax-category mapping and monthly summary | [`taxes.ts`](../src/finance/taxes.ts), categorized income posting in [`ledger.ts`](../src/finance/ledger.ts) | The investment/tax integration test verifies deductible expenses, taxable income, currency totals, and owner-only mapping. |
| CSV duplicate detection, statement matching, close/reopen and balanced ledger acceptance flow | Reconciliation routes in [`app.ts`](../src/app.ts), [`bank-reconciliation.ts`](../src/finance/bank-reconciliation.ts), [`accounting.test.js`](../tests/accounting.test.js) | `runs the reconciliation, statement, close/reopen, filtering, and accessible UI acceptance flow` imports identical CSV twice, matches the transfer, checks filters/statements, blocks a closed-period posting, reopens, and checks ledger balance. |
| Backup/restore includes investment and tax data; file-backed restart retains new domains and month closure | [`backup.ts`](../src/finance/backup.ts), [`accounting.test.js`](../tests/accounting.test.js) | Backup roundtrip checks new snapshot tables and restored row counts. The SQLite restart test reopens the database and compares monthly statements and forecast results while checking investment, tax mapping, and closure persistence. |
| Accessible UI shell, statement controls, error region, and dashboard code | [`index.html`](../public/index.html), [`app.js`](../public/app.js) | Acceptance flow checks associated statement label, search control, error alert, live region, and served script; `node --check public\app.js` passes. |

## Coverage limits

- The finance test suite uses the repository's existing Vitest and Supertest setup; no external bank, price, or tax provider is contacted.
- Investment prices and tax categories are simulation inputs, not financial advice or tax determinations.
- The browser smoke check did not log in or submit financial transactions; the authenticated acceptance interactions are exercised through the API test suite.
