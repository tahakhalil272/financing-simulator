import { pathToFileURL } from "node:url";
import { config } from "./config.js";
import { createDatabase, inTransaction, type Database } from "./db/database.js";
import { audit, hashPassword, type Actor, type Role, verifyPassword } from "./auth/auth.js";

type DemoPasswordKey = "owner" | "member" | "auditor";
export type DemoPasswords = Record<DemoPasswordKey, string>;

const configuredDemoPasswords: DemoPasswords = {
  owner: config.SEED_OWNER_PASSWORD,
  member: config.SEED_MEMBER_PASSWORD,
  auditor: config.SEED_AUDITOR_PASSWORD
};
const demoUsers: Array<{ username: string; name: string; role: Role; passwordKey: DemoPasswordKey }> = [
  { username: "owner@demo.local", name: "Demo Owner", role: "owner", passwordKey: "owner" },
  { username: "member@demo.local", name: "Demo Member", role: "member", passwordKey: "member" },
  { username: "auditor@demo.local", name: "Demo Auditor", role: "auditor", passwordKey: "auditor" }
];
const walletNames = [
  "Everyday Checking", "Household Bills", "Emergency Savings", "Travel Fund", "Joint Spending",
  "Groceries", "Utilities Reserve", "Car Fund", "Education Savings", "Health Reserve",
  "Side Business", "Personal Checking", "Home Projects", "Annual Expenses", "Kids Activities",
  "Pet Care", "Dining Out", "Cash Wallet", "Retirement Buffer", "Gift Fund"
];

export async function seedDatabase(db: Database, passwords = configuredDemoPasswords): Promise<{ wallets: number; transactions: number }> {
  if (new Set(Object.values(passwords)).size !== demoUsers.length) {
    throw new Error("Each demo account must have a distinct seed password");
  }
  for (const user of demoUsers) {
    const password = passwords[user.passwordKey];
    const exists = db.prepare("SELECT id, password_hash FROM users WHERE username = ?").get(user.username) as
      | { id: number; password_hash: string }
      | undefined;
    if (!exists) {
      const passwordHash = await hashPassword(password);
      inTransaction(db, () => {
        const result = db.prepare(`INSERT INTO users
          (username, email, full_name, password_hash, role, workspace_id, created_at, onboarding_completed)
          VALUES (?, ?, ?, ?, ?, 1, ?, 1)`)
          .run(user.username, user.username, user.name, passwordHash, user.role, "2025-01-01T00:00:00.000Z");
        const seededActor: Actor = {
          id: Number(result.lastInsertRowid), username: user.username, name: user.name, role: user.role,
          workspaceId: 1, onboardingCompleted: true
        };
        audit(db, seededActor, "user_seeded", "user", String(result.lastInsertRowid), null, {
          username: user.username, name: user.name, role: user.role
        });
      });
    } else {
      const passwordChanged = !await verifyPassword(password, exists.password_hash);
      const passwordHash = passwordChanged ? await hashPassword(password) : exists.password_hash;
      inTransaction(db, () => {
        db.prepare("UPDATE users SET full_name = ?, password_hash = ? WHERE id = ?")
          .run(user.name, passwordHash, exists.id);
        if (passwordChanged) {
          audit(db, {
            id: exists.id, username: user.username, name: user.name, role: user.role,
            workspaceId: 1, onboardingCompleted: true
          }, "demo_password_reset", "user", String(exists.id), null, { username: user.username, role: user.role });
        }
      });
    }
  }
  const ownerData = db.prepare(`SELECT id, username, full_name, role, workspace_id, onboarding_completed
    FROM users WHERE username = 'owner@demo.local'`).get() as {
      id: number; username: string; full_name: string; role: Role; workspace_id: number; onboarding_completed: number
    };
  const ownerRow: Actor = {
    id: ownerData.id, username: ownerData.username, name: ownerData.full_name, role: ownerData.role,
    workspaceId: ownerData.workspace_id, onboardingCompleted: Boolean(ownerData.onboarding_completed)
  };
  db.prepare("UPDATE workspaces SET owner_user_id = ? WHERE id = 1").run(ownerRow.id);
  inTransaction(db, () => {
    const datedRates = [
      ["USD", "EUR", "2025-01-01", 96_000_000],
      ["USD", "GBP", "2025-01-01", 81_000_000],
      ["USD", "PKR", "2025-01-01", 27_850_000_000],
      ["EUR", "USD", "2025-01-01", 104_166_667],
      ["GBP", "USD", "2025-01-01", 123_456_790],
      ["PKR", "USD", "2025-01-01", 359_066],
      ["USD", "CAD", "2025-01-01", 144_000_000],
      ["CAD", "USD", "2025-01-01", 69_444_444],
      ["USD", "EUR", "2026-01-01", 92_000_000],
      ["USD", "GBP", "2026-01-01", 79_000_000],
      ["USD", "PKR", "2026-01-01", 28_000_000_000],
      ["EUR", "USD", "2026-01-01", 108_695_652],
      ["GBP", "USD", "2026-01-01", 126_582_278],
      ["PKR", "USD", "2026-01-01", 357_143],
      ["USD", "CAD", "2026-01-01", 138_000_000],
      ["CAD", "USD", "2026-01-01", 72_463_768]
    ] as const;
    for (const [fromCurrency, toCurrency, effectiveDate, rateScaled] of datedRates) {
      const result = db.prepare(`INSERT OR IGNORE INTO exchange_rates
        (from_currency, to_currency, effective_date, rate_scaled, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(fromCurrency, toCurrency, effectiveDate, rateScaled, ownerRow.id, `${effectiveDate}T00:00:00.000Z`);
      if (Number(result.changes) > 0) {
        audit(db, ownerRow, "exchange_rate_seeded", "exchange_rate", String(result.lastInsertRowid), null,
          { fromCurrency, toCurrency, effectiveDate, rateScaled });
      }
    }
  });
  const createdBefore = Number(db.prepare("SELECT COUNT(*) AS count FROM transactions").get()!.count);
  inTransaction(db, () => {
    const systemAccounts = [
      ["SYS-EQUITY", "Opening equity", "equity", "credit"],
      ["SYS-INCOME", "Other income", "income", "credit"],
      ["SYS-EXPENSE", "Household expenses", "expense", "debit"]
    ] as const;
    for (const [code, name, type, normal] of systemAccounts) {
      db.prepare("INSERT OR IGNORE INTO chart_accounts (code, name, type, normal_balance) VALUES (?, ?, ?, ?)")
        .run(code, name, type, normal);
    }
    const equityId = Number((db.prepare("SELECT id FROM chart_accounts WHERE code = 'SYS-EQUITY'").get() as { id: number }).id);
    const incomeId = Number((db.prepare("SELECT id FROM chart_accounts WHERE code = 'SYS-INCOME'").get() as { id: number }).id);
    const expenseId = Number((db.prepare("SELECT id FROM chart_accounts WHERE code = 'SYS-EXPENSE'").get() as { id: number }).id);

    walletNames.forEach((name, index) => {
      const code = `WALLET-${String(index + 1).padStart(3, "0")}`;
      db.prepare("INSERT OR IGNORE INTO chart_accounts (code, name, type, normal_balance) VALUES (?, ?, 'asset', 'debit')")
        .run(code, name);
      const accountId = Number((db.prepare("SELECT id FROM chart_accounts WHERE code = ?").get(code) as { id: number }).id);
      db.prepare("INSERT OR IGNORE INTO wallets (id, name, currency, ledger_account_id, created_at) VALUES (?, ?, 'USD', ?, ?)")
        .run(index + 1, name, accountId, "2025-01-01T00:00:00.000Z");
    });
    db.prepare(`UPDATE workspaces SET primary_wallet_id = (
      SELECT id FROM wallets WHERE workspace_id = 1 ORDER BY id LIMIT 1
    ) WHERE id = 1 AND primary_wallet_id IS NULL`).run();

    const walletAccount = (id: number) => Number((db.prepare("SELECT ledger_account_id FROM wallets WHERE id = ?").get(id) as { ledger_account_id: number }).ledger_account_id);
    function addTransaction(id: string, kind: string, description: string, occurredAt: string, debitAccount: number, creditAccount: number, amount: number) {
      if (db.prepare("SELECT 1 FROM transactions WHERE id = ?").get(id)) return;
      db.prepare(`INSERT INTO transactions (id, kind, description, occurred_at, created_by, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'draft', ?)`).run(id, kind, description, occurredAt, ownerRow.id, occurredAt);
      const entry = db.prepare(`INSERT INTO ledger_entries
        (transaction_id, account_id, debit_minor, credit_minor, currency, memo) VALUES (?, ?, ?, ?, 'USD', ?)`);
      entry.run(id, debitAccount, amount, 0, description);
      entry.run(id, creditAccount, 0, amount, description);
      db.prepare("UPDATE transactions SET status = 'posted' WHERE id = ?").run(id);
      audit(db, ownerRow, "transaction_posted", "transaction", id, null, { kind, description, amountMinor: amount });
    }

    for (let walletId = 1; walletId <= 20; walletId++) {
      addTransaction(`seed-opening-${String(walletId).padStart(2, "0")}`, "opening", "Opening wallet balance", "2025-01-01T00:00:00.000Z",
        walletAccount(walletId), equityId, 500000 + walletId * 25000);
    }
    const descriptions = [
      "Monthly salary", "Weekly groceries", "Move to savings", "Electricity bill",
      "Freelance payment", "Fuel and transit", "Savings transfer", "Household supplies"
    ];
    for (let month = 1; month <= 12; month++) {
      const monthText = String(month).padStart(2, "0");
      for (let event = 0; event < 8; event++) {
        const walletId = ((month * 3 + event * 5 - 1) % 20) + 1;
        const amount = 12500 + month * 1750 + event * 825;
        const occurredAt = `2025-${monthText}-${String(event + 2).padStart(2, "0")}T12:00:00.000Z`;
        const description = descriptions[event];
        const id = `seed-${monthText}-${String(event + 1).padStart(2, "0")}`;
        if (event === 0 || event === 4) {
          addTransaction(id, "income", description, occurredAt, walletAccount(walletId), incomeId, amount * 8);
        } else if (event === 2 || event === 6) {
          const toId = (walletId % 20) + 1;
          addTransaction(id, "transfer", description, occurredAt, walletAccount(toId), walletAccount(walletId), amount);
        } else {
          addTransaction(id, "expense", description, occurredAt, expenseId, walletAccount(walletId), amount);
        }
      }
    }
  });
  return {
    wallets: Number(db.prepare("SELECT COUNT(*) AS count FROM wallets").get()!.count),
    transactions: Number(db.prepare("SELECT COUNT(*) AS count FROM transactions").get()!.count) - createdBefore
  };
}

export async function seedDatabaseIfEmpty(
  db: Database,
  passwords = configuredDemoPasswords
): Promise<{ wallets: number; transactions: number } | null> {
  const userCount = Number(db.prepare("SELECT COUNT(*) AS count FROM users").get()!.count);
  if (userCount > 0) return null;
  return seedDatabase(db, passwords);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = createDatabase();
  seedDatabase(db).then((result) => {
    console.log(`Seed complete: ${result.wallets} wallets; ${result.transactions} new transactions.`);
    console.log(`Demo users: ${demoUsers.map(({ username, role }) => `${username} (${role})`).join(", ")}`);
    console.log("Set the three role-specific SEED_*_PASSWORD values before running the seed command.");
    db.close();
  }).catch((error: unknown) => {
    console.error("Seed failed:", error);
    db.close();
    process.exitCode = 1;
  });
}
