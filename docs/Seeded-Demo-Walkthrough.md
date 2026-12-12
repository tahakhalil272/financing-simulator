# Seeded Demo Walkthrough

## Local setup

Requirements: Node.js 22.13+ and npm. From the repository root in PowerShell:

```powershell
Copy-Item .env.example .env
# Set a private SEED_PASSWORD in .env before seeding.
npm install
npm run build
npm run seed
npm start
```

Open `http://localhost:3000`. The seed creates three fictional accounts (`owner@demo.local`, `member@demo.local`, and `auditor@demo.local`); use the private password chosen in `.env`. The deterministic seed has 20 USD wallets, 20 opening balances, and 96 realistic transactions spanning January–December 2025, plus dated USD/EUR/GBP/PKR/CAD mock rates. Seeding an existing database does not reset existing demo passwords.

## Walkthrough

1. **Read statements:** Sign in as the auditor and generate statements for `2025-01`. Confirm the trial balance reports balanced totals by currency, the income statement is monthly activity, and the balance sheet is cumulative through month end. Audit views remain read-only.
2. **Close and reopen:** Sign in as the owner and close `2025-01`. Attempting a backdated posting into the closed month is rejected. Reopen it with a meaningful reason (10–500 characters); the reason appears in audit history.
3. **Create categorized activity:** As a member, create a budget envelope (for example, category `Transport`, month `2026-03`) and post a categorized expense in that currency/month. Its actual appears in the envelope. As owner, map the category to a tax bucket and view the matching monthly tax summary.
4. **Simulate an investment:** As a member, buy a small holding from a wallet, record a later dated simulated price, then sell a portion. The holding view reports market value, unrealized gain, and realized gain; the ledger shows balanced buy/sale transactions.
5. **Reconcile a bank statement:** Import UTF-8 CSV using the exact header `date,description,amount,currency` and `YYYY-MM-DD` dates. Re-import the same rows to see duplicates flagged rather than posted. Find and select a matching ledger entry; unmatched rows may also be marked as transfers.
6. **Check recovery:** As owner, create a backup, then restore a validated snapshot in a local test database. Snapshot contents include the new month-close, investment, and tax tables, while user credentials and login sessions are excluded.

For direct API access, sign in through `POST /api/auth/login` and use the returned bearer token. See the API outline in [`../README.md`](../README.md).
