import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../src/auth/auth.ts";
import { createDatabase, inTransaction, runMigrations } from "../src/db/database.ts";
import { seedDatabase, seedDatabaseIfEmpty } from "../src/seed.ts";
import { addExchangeRate, convertWalletBalance } from "../src/finance/fx.ts";
import { createRecurringRule } from "../src/finance/recurring.ts";
import { createEnvelope } from "../src/finance/envelopes.ts";
import { createSavingsGoal, moveGoalFunds } from "../src/finance/goals.ts";
import { createWallet } from "../src/finance/ledger.ts";
import { createDebt, generateAmortizationSchedule } from "../src/finance/debts.ts";
import { importBankCsv } from "../src/finance/bank-reconciliation.ts";
import { projectCashFlow } from "../src/finance/forecast.ts";
import { buyInvestment } from "../src/finance/investments.ts";
import { getMonthlyFinancialStatements } from "../src/finance/statements.ts";
import { mapTaxCategory } from "../src/finance/taxes.ts";

describe("finance simulator API", () => {
  let db;
  let app;
  let ownerToken;
  let memberToken;
  let auditorToken;
  const passwords = {
    owner: "Test-Owner-Password-123!",
    member: "Test-Member-Password-456!",
    auditor: "Test-Auditor-Password-789!"
  };

  beforeAll(async () => {
    db = createDatabase(":memory:");
    const seeded = await seedDatabase(db, passwords);
    expect(seeded.wallets).toBe(20);
    expect(seeded.transactions).toBeGreaterThanOrEqual(80);
    app = createApp(db);
    const signIn = async (username, password) => {
      const response = await request(app).post("/api/auth/login").send({ username, password });
      expect(response.status).toBe(200);
      return response.body.token;
    };
    ownerToken = await signIn("owner@demo.local", passwords.owner);
    memberToken = await signIn("member@demo.local", passwords.member);
    auditorToken = await signIn("auditor@demo.local", passwords.auditor);
  }, 30000);

  afterAll(() => db?.close());

  it("rejects invalid credentials and returns a stable error code", async () => {
    const response = await request(app).post("/api/auth/login").send({ username: "owner@demo.local", password: "wrong" });
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe("AUTH_INVALID_CREDENTIALS");
  });

  it("returns seeded users' display names in the authenticated profile", async () => {
    const profile = await request(app).get("/api/me")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(profile.body.user).toMatchObject({
      name: "Demo Owner", email: "owner@demo.local", role: "owner"
    });
    const users = await request(app).get("/api/users")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(users.body.users.map((user) => user.name)).toEqual(["Demo Owner", "Demo Member", "Demo Auditor"]);
  });

  it("initializes demo seed data only when the migrated database has no users", async () => {
    const startupDb = createDatabase(":memory:");
    try {
      const initialized = await seedDatabaseIfEmpty(startupDb, passwords);
      expect(initialized).not.toBeNull();
      const initialCounts = {
        users: Number(startupDb.prepare("SELECT COUNT(*) AS count FROM users").get().count),
        transactions: Number(startupDb.prepare("SELECT COUNT(*) AS count FROM transactions").get().count)
      };
      expect(initialCounts.users).toBe(3);
      expect(initialized.transactions).toBeGreaterThanOrEqual(80);

      expect(await seedDatabaseIfEmpty(startupDb, passwords)).toBeNull();
      expect(Number(startupDb.prepare("SELECT COUNT(*) AS count FROM users").get().count)).toBe(initialCounts.users);
      expect(Number(startupDb.prepare("SELECT COUNT(*) AS count FROM transactions").get().count)).toBe(initialCounts.transactions);
    } finally {
      startupDb.close();
    }
  });

  it("isolates new workspaces and preserves cookie sessions, wallets, and ledger across restart", async () => {
    const folder = mkdtempSync(join(tmpdir(), "finance-workspace-restart-"));
    const file = join(folder, "finance.sqlite");
    let persistentDb;
    try {
      persistentDb = createDatabase(file);
      await seedDatabase(persistentDb, passwords);
      const demoCounts = {
        wallets: Number(persistentDb.prepare("SELECT COUNT(*) AS count FROM wallets WHERE workspace_id = 1").get().count),
        transactions: Number(persistentDb.prepare("SELECT COUNT(*) AS count FROM transactions WHERE workspace_id = 1").get().count)
      };
      const currencyChoices = await request(createApp(persistentDb)).get("/api/currencies");
      expect(currencyChoices.status).toBe(200);
      expect(currencyChoices.body.currencies.map((currency) => currency.code)).toContain("PKR");
      const firstAgent = request.agent(createApp(persistentDb));
      const registration = await firstAgent.post("/api/auth/register").send({
        name: "Taha User", email: "private-user@example.test",
        password: "Private-Workspace-Password-123!", rememberMe: true,
        primaryCurrency: "PKR", mainWalletName: "PKR Main"
      });
      expect(registration.status, JSON.stringify(registration.body)).toBe(201);
      const cookie = registration.headers["set-cookie"][0].split(";")[0];
      expect(registration.headers["set-cookie"][0]).toContain("HttpOnly");
      expect(registration.headers["set-cookie"][0]).toContain("Max-Age=2592000");
      expect(registration.body.actor.workspaceId).not.toBe(1);
      const newUser = persistentDb.prepare(`SELECT email, password_hash, role, workspace_id, created_at, last_login_at,
        full_name, onboarding_completed FROM users WHERE id = ?`).get(registration.body.actor.id);
      expect(newUser).toMatchObject({
        email: "private-user@example.test", full_name: "Taha User", role: "owner",
        workspace_id: registration.body.actor.workspaceId,
        onboarding_completed: 0
      });
      expect(registration.body.actor.name).toBe("Taha User");
      expect(newUser.password_hash).not.toContain("Private-Workspace-Password-123!");
      expect(newUser.created_at).toBeTruthy();
      expect(newUser.last_login_at).toBeTruthy();

      const initialMe = await firstAgent.get("/api/me");
      expect(initialMe.status).toBe(200);
      expect(initialMe.body.user).toMatchObject({ name: "Taha User", email: "private-user@example.test", role: "owner" });
      expect(initialMe.body.user.onboarding_completed).toBe(0);
      const dashboardHtml = await firstAgent.get("/");
      expect(dashboardHtml.text).toContain('id="profile-name"');
      const dashboardScript = await firstAgent.get("/app.js");
      expect(dashboardScript.text).toContain('$("#profile-name").textContent = displayName');
      expect(dashboardScript.text).toContain('$("#welcome-copy").textContent = `Welcome, ${displayName}`');
      const workspace = await firstAgent.get("/api/workspace/settings");
      expect(workspace.body.settings).toMatchObject({
        baseCurrency: "PKR", primaryWalletId: expect.any(Number)
      });
      const initialWallets = await firstAgent.get("/api/wallets");
      expect(initialWallets.body.wallets).toHaveLength(1);
      expect(initialWallets.body.wallets[0]).toMatchObject({
        name: "PKR Main", currency: "PKR", balance_minor: 0, is_primary: 1
      });

      const mainWalletId = initialWallets.body.wallets[0].id;
      const deposit = await firstAgent.post("/api/transactions/deposit").send({
        walletId: mainWalletId, amountMinor: 5000, description: "Initial funding", occurredAt: "2026-06-01T10:00:00.000Z"
      });
      expect(deposit.status, JSON.stringify(deposit.body)).toBe(201);
      const extraWallet = await firstAgent.post("/api/wallets").send({ name: "Bills", currency: "PKR" });
      expect(extraWallet.status).toBe(201);
      const transfer = await firstAgent.post("/api/transactions/transfer").send({
        fromWalletId: mainWalletId, toWalletId: extraWallet.body.id, amountMinor: 2000,
        description: "Move to bills", occurredAt: "2026-06-02T10:00:00.000Z"
      });
      expect(transfer.status, JSON.stringify(transfer.body)).toBe(201);
      const insufficient = await firstAgent.post("/api/transactions/transfer").send({
        fromWalletId: mainWalletId, toWalletId: extraWallet.body.id, amountMinor: 4000,
        description: "Overdraw attempt", occurredAt: "2026-06-02T11:00:00.000Z"
      });
      expect(insufficient.status).toBe(409);
      expect(insufficient.body.error.code).toBe("WALLET_INSUFFICIENT_FUNDS");
      const foreignPrimary = await firstAgent.patch("/api/workspace/settings").send({
        baseCurrency: "PKR", primaryWalletId: 1, primaryWalletName: "Foreign wallet"
      });
      expect(foreignPrimary.status).toBe(404);
      const changedPrimary = await firstAgent.patch("/api/workspace/settings").send({
        baseCurrency: "PKR", primaryWalletId: extraWallet.body.id, primaryWalletName: "Bills Main"
      });
      expect(changedPrimary.status).toBe(200);
      const walletsAfterSettings = await firstAgent.get("/api/wallets");
      expect(walletsAfterSettings.body.wallets.find((wallet) => wallet.id === extraWallet.body.id))
        .toMatchObject({ name: "Bills Main", is_primary: 1, balance_minor: 2000 });
      expect(walletsAfterSettings.body.wallets.find((wallet) => wallet.id === mainWalletId))
        .toMatchObject({ name: "PKR Main", is_primary: 0, balance_minor: 3000 });
      expect(persistentDb.prepare(`SELECT a.name FROM wallets w JOIN chart_accounts a ON a.id = w.ledger_account_id
        WHERE w.id = ?`).get(extraWallet.body.id).name).toBe("Bills Main");
      await firstAgent.post("/api/onboarding/complete").send({});
      expect((await firstAgent.get("/api/me")).body.user.onboarding_completed).toBe(1);

      persistentDb.close();
      persistentDb = createDatabase(file);
      const restartedAgent = request.agent(createApp(persistentDb));
      const stillSignedIn = await restartedAgent.get("/api/me").set("Cookie", cookie);
      expect(stillSignedIn.status).toBe(200);
      expect(stillSignedIn.body.user.email).toBe("private-user@example.test");
      expect(stillSignedIn.body.user.onboarding_completed).toBe(1);
      const logout = await restartedAgent.post("/api/auth/logout").set("Cookie", cookie);
      expect(logout.status).toBe(204);
      const login = await restartedAgent.post("/api/auth/login").send({
        username: "private-user@example.test", password: "Private-Workspace-Password-123!", rememberMe: true
      });
      expect(login.status).toBe(200);

      const persistedWallets = await restartedAgent.get("/api/wallets");
      expect(persistedWallets.body.wallets.map((wallet) => wallet.balance_minor)).toEqual([3000, 2000]);
      expect(persistedWallets.body.wallets.find((wallet) => wallet.id === extraWallet.body.id).is_primary).toBe(1);
      expect((await restartedAgent.get("/api/transactions")).body.transactions).toHaveLength(2);
      expect((await restartedAgent.get("/api/budgets")).body.budgets).toHaveLength(0);
      expect((await restartedAgent.get("/api/goals")).body.goals).toHaveLength(0);
      const ledger = await restartedAgent.get("/api/ledger");
      expect(ledger.status).toBe(200);
      expect(ledger.body.entries).toHaveLength(4);
      expect(ledger.body.entries.some((entry) => entry.transaction_id === deposit.body.id)).toBe(true);
      expect(ledger.body.entries.some((entry) => entry.transaction_id === transfer.body.id)).toBe(true);
      for (const transactionId of [deposit.body.id, transfer.body.id]) {
        const totals = persistentDb.prepare(`SELECT SUM(debit_minor) AS debit, SUM(credit_minor) AS credit
          FROM ledger_entries WHERE transaction_id = ? AND workspace_id = ?`).get(transactionId, registration.body.actor.workspaceId);
        expect(totals.debit).toBe(totals.credit);
      }
      expect(Number(persistentDb.prepare("SELECT COUNT(*) AS count FROM wallets WHERE workspace_id = 1").get().count))
        .toBe(demoCounts.wallets);
      expect(Number(persistentDb.prepare("SELECT COUNT(*) AS count FROM transactions WHERE workspace_id = 1").get().count))
        .toBe(demoCounts.transactions);
    } finally {
      persistentDb?.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("uses independently salted, distinct demo passwords and upgrades seeded accounts", async () => {
    const hashes = db.prepare("SELECT password_hash FROM users WHERE username LIKE '%@demo.local' ORDER BY username").all();
    expect(new Set(hashes.map((row) => row.password_hash)).size).toBe(3);
    const crossLogin = await request(app).post("/api/auth/login").send({
      username: "member@demo.local", password: passwords.owner
    });
    expect(crossLogin.status).toBe(401);

    const member = db.prepare("SELECT id FROM users WHERE username = 'member@demo.local'").get();
    const legacyHash = await hashPassword("Legacy-Shared-Password-123!");
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(legacyHash, member.id);
    await seedDatabase(db, passwords);
    const oldPassword = await request(app).post("/api/auth/login").send({
      username: "member@demo.local", password: "Legacy-Shared-Password-123!"
    });
    expect(oldPassword.status).toBe(401);
    const newPassword = await request(app).post("/api/auth/login").send({
      username: "member@demo.local", password: passwords.member
    });
    expect(newPassword.status).toBe(200);
  });

  it("generates accurate amortization schedules and rejects invalid terms", () => {
    const schedule = generateAmortizationSchedule(120000, 1200, 12, "2024-01-31");
    expect(schedule).toHaveLength(12);
    expect(schedule[0].dueDate).toBe("2024-02-29");
    expect(schedule[11].dueDate).toBe("2025-01-31");
    expect(schedule.reduce((sum, item) => sum + item.principalMinor, 0)).toBe(120000);
    expect(schedule.every((item) => item.paymentMinor === item.principalMinor + item.interestMinor)).toBe(true);
    expect(schedule.at(-1).balanceAfterMinor).toBe(0);

    const noInterest = generateAmortizationSchedule(1000, 0, 3, "2026-01-30");
    expect(noInterest.map((item) => item.principalMinor)).toEqual([333, 333, 334]);
    expect(noInterest.every((item) => item.interestMinor === 0)).toBe(true);
    expect(() => generateAmortizationSchedule(0, 0, 3, "2026-01-01")).toThrow();
    expect(() => generateAmortizationSchedule(1000, -1, 3, "2026-01-01")).toThrow();
    expect(() => generateAmortizationSchedule(1000, 0, 0, "2026-01-01")).toThrow();
  });

  it("enforces auditor read-only access and report scope", async () => {
    const ledger = await request(app).get("/api/ledger").set("Authorization", `Bearer ${auditorToken}`);
    expect(ledger.status).toBe(200);
    expect(ledger.body.entries.length).toBeGreaterThan(0);
    const reconciliation = await request(app).get("/api/reconciliation").set("Authorization", `Bearer ${auditorToken}`);
    expect(reconciliation.body.balanced).toBe(true);
    const wallets = await request(app).get("/api/wallets").set("Authorization", `Bearer ${auditorToken}`);
    expect(wallets.status).toBe(403);
    expect(wallets.body.error.code).toBe("AUTH_FORBIDDEN");
    const mutation = await request(app).post("/api/transactions/income")
      .set("Authorization", `Bearer ${auditorToken}`)
      .send({ walletId: 1, amountMinor: 100, description: "Not allowed", occurredAt: "2026-05-01T10:00:00.000Z" });
    expect(mutation.status).toBe(403);
  });

  it("archives only non-primary zero-balance wallets and retains historical ledger entries", async () => {
    const walletsResponse = await request(app).get("/api/wallets")
      .set("Authorization", `Bearer ${ownerToken}`);
    const primaryWallet = walletsResponse.body.wallets.find((wallet) => wallet.is_primary);
    const primaryRemoval = await request(app).delete(`/api/wallets/${primaryWallet.id}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(primaryRemoval.status).toBe(409);
    expect(primaryRemoval.body.error.code).toBe("WALLET_PRIMARY");

    const created = await request(app).post("/api/wallets")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ name: "Archive candidate", currency: "USD" });
    expect(created.status).toBe(201);
    const walletId = created.body.id;
    const deposit = await request(app).post("/api/transactions/deposit")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        walletId, amountMinor: 12500, description: "Fund archive candidate",
        occurredAt: "2099-01-02T10:00:00.000Z"
      });
    expect(deposit.status).toBe(201);

    const nonzeroRemoval = await request(app).delete(`/api/wallets/${walletId}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(nonzeroRemoval.status).toBe(409);
    expect(nonzeroRemoval.body.error.code).toBe("WALLET_NONZERO_BALANCE");

    const expense = await request(app).post("/api/transactions/expense")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        walletId, amountMinor: 12500, category: "Archive test",
        description: "Zero archive candidate", occurredAt: "2099-01-03T10:00:00.000Z"
      });
    expect(expense.status).toBe(201);

    const removed = await request(app).delete(`/api/wallets/${walletId}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ archived: true, id: walletId });
    expect(Number(db.prepare("SELECT COUNT(*) AS count FROM ledger_entries WHERE transaction_id IN (?, ?)")
      .get(deposit.body.id, expense.body.id).count)).toBe(4);
    const archivedWallet = (await request(app).get("/api/wallets")
      .set("Authorization", `Bearer ${ownerToken}`)).body.wallets.find((wallet) => wallet.id === walletId);
    expect(archivedWallet).toMatchObject({ is_archived: 1, balance_minor: 0, is_primary: 0 });
    const walletStatement = await request(app).get(`/api/statements/${walletId}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(walletStatement.status).toBe(200);
    expect(walletStatement.body.entries).toHaveLength(2);
    const archivedDeposit = await request(app).post("/api/transactions/deposit")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        walletId, amountMinor: 100, description: "Archived wallet",
        occurredAt: "2099-01-04T10:00:00.000Z"
      });
    expect(archivedDeposit.status).toBe(404);
    const audit = await request(app).get("/api/audit?limit=1000")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(audit.body.events.some((event) =>
      event.action === "wallet_archived" && event.entity_id === String(walletId))).toBe(true);
  });

  it("normalizes legacy wallet accounts to debit-normal assets at startup", () => {
    const folder = mkdtempSync(join(tmpdir(), "finance-wallet-migration-"));
    const oldMigrations = join(folder, "old-migrations");
    mkdirSync(oldMigrations);
    copyFileSync(resolve(process.cwd(), "migrations", "001_initial.sql"), join(oldMigrations, "001_initial.sql"));
    copyFileSync(resolve(process.cwd(), "migrations", "002_financial_domains.sql"), join(oldMigrations, "002_financial_domains.sql"));
    const legacyDb = new DatabaseSync(":memory:");
    try {
      legacyDb.exec("PRAGMA foreign_keys = ON");
      runMigrations(legacyDb, oldMigrations);
      const owner = Number(legacyDb.prepare(`INSERT INTO users (username, password_hash, role, created_at)
        VALUES ('legacy-wallet-owner', 'test-hash', 'owner', '2026-01-01T00:00:00.000Z')`).run().lastInsertRowid);
      const account = Number(legacyDb.prepare(`INSERT INTO chart_accounts (code, name, type, normal_balance)
        VALUES ('LEGACY-WALLET', 'Legacy wallet', 'liability', 'credit')`).run().lastInsertRowid);
      legacyDb.prepare(`INSERT INTO wallets (name, currency, ledger_account_id, created_at)
        VALUES ('Legacy GBP wallet', 'GBP', ?, '2026-01-01T00:00:00.000Z')`).run(account);

      runMigrations(legacyDb, resolve(process.cwd(), "migrations"));

      const normalized = legacyDb.prepare("SELECT type, normal_balance FROM chart_accounts WHERE id = ?").get(account);
      expect(normalized).toMatchObject({ type: "asset", normal_balance: "debit" });
      expect(() => legacyDb.prepare("UPDATE chart_accounts SET normal_balance = 'credit' WHERE id = ?").run(account)).toThrow();
      expect(owner).toBeGreaterThan(0);
    } finally {
      legacyDb.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("posts balanced transactions atomically and rejects invalid amounts", async () => {
    const response = await request(app).post("/api/transactions/income")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ walletId: 1, amountMinor: 12345, description: "Test income", occurredAt: "2026-05-01T10:00:00.000Z" });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const totals = db.prepare("SELECT SUM(debit_minor) AS debit, SUM(credit_minor) AS credit FROM ledger_entries WHERE transaction_id = ?")
      .get(response.body.id);
    expect(totals.debit).toBe(12345);
    expect(totals.credit).toBe(12345);

    const invalid = await request(app).post("/api/transactions/expense")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ walletId: 1, amountMinor: 0, category: "Other", description: "Invalid amount", occurredAt: "2026-05-02T10:00:00.000Z" });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("deletes a transaction with its ledger and reconciliation links and refreshes derived reports", async () => {
    const category = "Transaction deletion verification";
    const mapping = await request(app).put("/api/tax-categories")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ category, bucket: "deductible_expense" });
    expect(mapping.status).toBe(200);
    const walletsBefore = await request(app).get("/api/wallets").set("Authorization", `Bearer ${memberToken}`);
    const posted = await request(app).post("/api/transactions/expense")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1, amountMinor: 4321, category,
        description: "Expense for deletion test", occurredAt: "2034-05-04T12:00:00.000Z"
      });
    expect(posted.status).toBe(201);
    const walletsPosted = await request(app).get("/api/wallets").set("Authorization", `Bearer ${memberToken}`);
    const walletBalance = (response) => response.body.wallets.find((wallet) => wallet.id === 1).balance_minor;
    expect(walletBalance(walletsPosted)).toBe(walletBalance(walletsBefore) - 4321);

    const imported = await request(app).post("/api/bank-reconciliation/imports")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1,
        csv: "date,description,amount,currency\n2034-05-04,Deletion test statement,-43.21,USD"
      });
    expect(imported.status).toBe(201);
    const lines = await request(app).get("/api/bank-reconciliation/lines")
      .set("Authorization", `Bearer ${memberToken}`);
    const line = lines.body.lines.find((item) => item.importId === imported.body.importId);
    const matches = await request(app).get(`/api/bank-reconciliation/lines/${line.id}/matches?timeZone=UTC`)
      .set("Authorization", `Bearer ${memberToken}`);
    const match = matches.body.matches.find((item) => item.transactionId === posted.body.id);
    expect(match).toBeDefined();
    const matched = await request(app).post(`/api/bank-reconciliation/lines/${line.id}/match`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ entryId: match.entryId, timeZone: "UTC" });
    expect(matched.status).toBe(200);

    const taxBefore = await request(app).get("/api/tax-summary/2034-05")
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(taxBefore.body.rows).toContainEqual(expect.objectContaining({ category, amountMinor: 4321 }));
    const forecastBefore = await request(app).get("/api/forecasts/cash-flow?horizonDays=1&startDate=2034-05-04")
      .set("Authorization", `Bearer ${memberToken}`);
    const usdOpeningBefore = forecastBefore.body.currencies.find((item) => item.currency === "USD").openingBalanceMinor;
    const ledgerBefore = await request(app).get("/api/ledger").set("Authorization", `Bearer ${ownerToken}`);
    expect(ledgerBefore.body.entries.some((entry) => entry.transaction_id === posted.body.id)).toBe(true);
    const deleted = await request(app).delete(`/api/transactions/${posted.body.id}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deleted: true, id: posted.body.id });

    const walletsAfter = await request(app).get("/api/wallets").set("Authorization", `Bearer ${memberToken}`);
    expect(walletBalance(walletsAfter)).toBe(walletBalance(walletsBefore));
    expect(db.prepare("SELECT COUNT(*) AS count FROM transactions WHERE id = ?").get(posted.body.id).count).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS count FROM ledger_entries WHERE transaction_id = ?").get(posted.body.id).count).toBe(0);
    const linesAfter = await request(app).get("/api/bank-reconciliation/lines")
      .set("Authorization", `Bearer ${memberToken}`);
    expect(linesAfter.body.lines.find((item) => item.id === line.id))
      .toMatchObject({ status: "unmatched", matchedEntryId: null });
    const taxAfter = await request(app).get("/api/tax-summary/2034-05")
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(taxAfter.body.rows).not.toContainEqual(expect.objectContaining({ category }));
    const forecastAfter = await request(app).get("/api/forecasts/cash-flow?horizonDays=1&startDate=2034-05-04")
      .set("Authorization", `Bearer ${memberToken}`);
    const usdOpeningAfter = forecastAfter.body.currencies.find((item) => item.currency === "USD").openingBalanceMinor;
    expect(usdOpeningAfter).toBe(usdOpeningBefore + 4321);
    const ledgerAfter = await request(app).get("/api/ledger").set("Authorization", `Bearer ${ownerToken}`);
    expect(ledgerAfter.body.entries.some((entry) => entry.transaction_id === posted.body.id)).toBe(false);
    const missing = await request(app).delete(`/api/transactions/${posted.body.id}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: "Transaction was not found" });
    const forbidden = await request(app).delete(`/api/transactions/${posted.body.id}`)
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(forbidden.status).toBe(403);
  });

  it("restores investment balances when deleting sale and purchase transactions", async () => {
    const purchase = await request(app).post("/api/investments")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        name: "Delete-safe holding", symbol: "DSH", walletId: 1, unitsMicros: 2000000,
        unitPriceMinor: 1000, occurredAt: "2035-02-01T12:00:00.000Z"
      });
    expect(purchase.status).toBe(201);
    const sale = await request(app).post(`/api/investments/${purchase.body.id}/sales`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ unitsMicros: 500000, unitPriceMinor: 1200, occurredAt: "2035-02-02T12:00:00.000Z" });
    expect(sale.status).toBe(201);
    const blockedPurchaseDelete = await request(app).delete(`/api/transactions/${purchase.body.transactionId}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(blockedPurchaseDelete.status).toBe(409);

    const deleteSale = await request(app).delete(`/api/transactions/${sale.body.transactionId}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(deleteSale.status).toBe(200);
    const afterSaleDeletion = await request(app).get("/api/investments?asOf=2035-02-03")
      .set("Authorization", `Bearer ${memberToken}`);
    expect(afterSaleDeletion.body.investments).toContainEqual(expect.objectContaining({
      id: purchase.body.id, unitsMicros: 2000000, costBasisMinor: 2000, realizedGainMinor: 0
    }));

    const deletePurchase = await request(app).delete(`/api/transactions/${purchase.body.transactionId}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(deletePurchase.status).toBe(200);
    const afterPurchaseDeletion = await request(app).get("/api/investments?asOf=2035-02-03")
      .set("Authorization", `Bearer ${memberToken}`);
    expect(afterPurchaseDeletion.body.investments).not.toContainEqual(expect.objectContaining({ id: purchase.body.id }));
    expect(db.prepare("SELECT COUNT(*) AS count FROM ledger_entries WHERE transaction_id IN (?, ?)")
      .get(purchase.body.transactionId, sale.body.transactionId).count).toBe(0);
  });

  it("cleans linked goal and recurring records and safely reopens deleted debt installments", async () => {
    const goal = await request(app).post("/api/goals").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Delete-safe goal", targetMinor: 5000, currency: "USD" });
    expect(goal.status).toBe(201);
    const contribution = await request(app).post(`/api/goals/${goal.body.id}/contributions`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ walletId: 1, amountMinor: 1000 });
    expect(contribution.status).toBe(201);
    const deleteContribution = await request(app).delete(`/api/transactions/${contribution.body.transactionId}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(deleteContribution.status).toBe(200);
    const goalState = await request(app).get("/api/goals").set("Authorization", `Bearer ${memberToken}`);
    expect(goalState.body.goals.find((item) => item.id === goal.body.id).saved_minor).toBe(0);
    const movements = await request(app).get(`/api/goals/${goal.body.id}/movements`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(movements.body.movements).toHaveLength(0);

    const recurring = await request(app).post("/api/recurring").set("Authorization", `Bearer ${memberToken}`)
      .send({
        name: "Delete-safe recurrence", kind: "expense", walletId: 1, amountMinor: 100,
        description: "Recurring transaction for deletion", frequency: "daily",
        startDate: "2036-03-01", endDate: null
      });
    expect(recurring.status).toBe(201);
    const run = await request(app).post(`/api/recurring/${recurring.body.id}/run`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ throughDate: "2036-03-01" });
    expect(run.status).toBe(200);
    const recurringTransactionId = db.prepare("SELECT transaction_id FROM recurring_runs WHERE rule_id = ?")
      .get(recurring.body.id).transaction_id;
    const deleteRecurring = await request(app).delete(`/api/transactions/${recurringTransactionId}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(deleteRecurring.status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS count FROM recurring_runs WHERE transaction_id = ?")
      .get(recurringTransactionId).count).toBe(0);

    const debt = await request(app).post("/api/debts").set("Authorization", `Bearer ${memberToken}`)
      .send({
        name: "Delete-safe debt", principalMinor: 12000, annualRateBps: 0,
        termMonths: 2, walletId: 1, startDate: "2037-01-01"
      });
    expect(debt.status).toBe(201);
    const payment = await request(app).post(`/api/debts/${debt.body.id}/installments/1/pay`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(payment.status).toBe(201);
    const laterPayment = await request(app).post(`/api/debts/${debt.body.id}/installments/2/pay`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(laterPayment.status).toBe(201);
    const originationId = db.prepare("SELECT origination_transaction_id FROM debts WHERE id = ?")
      .get(debt.body.id).origination_transaction_id;
    const blockedOriginationDelete = await request(app).delete(`/api/transactions/${originationId}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(blockedOriginationDelete.status).toBe(409);
    const blockedEarlierPaymentDelete = await request(app).delete(`/api/transactions/${payment.body.transactionId}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(blockedEarlierPaymentDelete.status).toBe(409);

    const deleteLaterPayment = await request(app).delete(`/api/transactions/${laterPayment.body.transactionId}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(deleteLaterPayment.status).toBe(200);
    const deletePayment = await request(app).delete(`/api/transactions/${payment.body.transactionId}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(deletePayment.status).toBe(200);
    const schedule = await request(app).get(`/api/debts/${debt.body.id}/schedule`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(schedule.body.installments[0]).toMatchObject({ status: "scheduled", transactionId: null, paidAt: null });
    expect(schedule.body.installments[1]).toMatchObject({ status: "scheduled", transactionId: null, paidAt: null });
    const deleteOrigination = await request(app).delete(`/api/transactions/${originationId}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(deleteOrigination.status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS count FROM debts WHERE id = ?").get(debt.body.id).count).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS count FROM ledger_entries WHERE transaction_id = ?").get(originationId).count).toBe(0);
  });

  it("rejects invalid and cross-currency transfers", async () => {
    const wallet = await request(app).post("/api/wallets").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Canadian pocket", currency: "CAD" });
    expect(wallet.status).toBe(201);
    const mismatch = await request(app).post("/api/transactions/transfer")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ fromWalletId: 1, toWalletId: wallet.body.id, amountMinor: 2500, description: "FX not configured", occurredAt: "2026-06-02T12:00:00.000Z" });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.code).toBe("TRANSFER_CURRENCY_MISMATCH");
    const transfer = await request(app).post("/api/transactions/transfer")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ fromWalletId: 1, toWalletId: 2, amountMinor: 2500, description: "Valid wallet transfer", occurredAt: "2026-06-03T12:00:00.000Z" });
    expect(transfer.status).toBe(201);
    const rows = db.prepare("SELECT debit_minor, credit_minor FROM ledger_entries WHERE transaction_id = ?").all(transfer.body.id);
    expect(rows.reduce((sum, row) => sum + row.debit_minor, 0)).toBe(2500);
    expect(rows.reduce((sum, row) => sum + row.credit_minor, 0)).toBe(2500);
  });

  it("posts categorized member expense splits as balanced ledger rows", async () => {
    const response = await request(app).post("/api/transactions/split").set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1, description: "Shared shopping", occurredAt: "2026-06-10T12:00:00.000Z",
        splits: [{ category: "Groceries", amountMinor: 3200 }, { category: "Household", amountMinor: 1800 }]
      });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const splits = await request(app).get(`/api/transactions/${response.body.id}/splits`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(splits.status).toBe(200);
    expect(splits.body.splits.map((split) => split.category)).toEqual(["Groceries", "Household"]);
    expect(splits.body.splits.reduce((sum, split) => sum + split.amount_minor, 0)).toBe(5000);
    const totals = db.prepare("SELECT SUM(debit_minor) AS debit, SUM(credit_minor) AS credit FROM ledger_entries WHERE transaction_id = ?")
      .get(response.body.id);
    expect(totals.debit).toBe(5000);
    expect(totals.credit).toBe(5000);
  });

  it("enforces owner-only month close and blocks postings in closed periods", async () => {
    const forbidden = await request(app).post("/api/months/2026-07/close").set("Authorization", `Bearer ${memberToken}`);
    expect(forbidden.status).toBe(403);
    const closed = await request(app).post("/api/months/2026-07/close").set("Authorization", `Bearer ${ownerToken}`);
    expect(closed.status).toBe(201);
    const duplicateClose = await request(app).post("/api/months/2026-07/close").set("Authorization", `Bearer ${ownerToken}`);
    expect(duplicateClose.status).toBe(409);
    const rejected = await request(app).post("/api/transactions/expense")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ walletId: 1, amountMinor: 2500, category: "Other", description: "Closed month", occurredAt: "2026-07-12T12:00:00.000Z" });
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.code).toBe("PERIOD_CLOSED");
    const missingReason = await request(app).post("/api/months/2026-07/reopen").set("Authorization", `Bearer ${ownerToken}`).send({});
    expect(missingReason.status).toBe(400);
    const forbiddenReopen = await request(app).post("/api/months/2026-07/reopen")
      .set("Authorization", `Bearer ${memberToken}`).send({ reason: "Correcting a month close" });
    expect(forbiddenReopen.status).toBe(403);
    const reopened = await request(app).post("/api/months/2026-07/reopen")
      .set("Authorization", `Bearer ${ownerToken}`).send({ reason: "Correcting a late bank entry" });
    expect(reopened.status).toBe(200);
    const auditEvent = db.prepare("SELECT after_json FROM audit_log WHERE action = 'month_reopened' ORDER BY id DESC LIMIT 1").get();
    expect(JSON.parse(auditEvent.after_json).reason).toBe("Correcting a late bank entry");
  });

  it("returns balanced monthly trial balance, activity statement, and balance sheet to auditors", async () => {
    const expense = await request(app).post("/api/transactions/expense").set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1, amountMinor: 2500, category: "Transport",
        description: "Monthly statement expense", occurredAt: "2026-08-14T12:00:00.000Z"
      });
    expect(expense.status).toBe(201);
    const income = await request(app).post("/api/transactions/income").set("Authorization", `Bearer ${memberToken}`)
      .send({ walletId: 1, amountMinor: 10000, description: "Monthly statement income", occurredAt: "2026-08-20T12:00:00.000Z" });
    expect(income.status).toBe(201);

    const report = await request(app).get("/api/statements/monthly/2026-08")
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(report.status).toBe(200);
    expect(report.body.trialBalance.balanced).toBe(true);
    expect(report.body.trialBalance.totals.every((total) => total.debitMinor === total.creditMinor)).toBe(true);
    expect(report.body.incomeStatement.totals).toContainEqual(expect.objectContaining({
      currency: "USD", incomeMinor: 10000, expensesMinor: 2500, netIncomeMinor: 7500
    }));
    const balanceSheetTotal = report.body.balanceSheet.totals.find((row) => row.currency === "USD");
    const currentEarnings = report.body.balanceSheet.rows.find((row) =>
      row.code === "CURRENT-EARNINGS" && row.currency === "USD");
    expect(currentEarnings.balanceMinor).toBe(balanceSheetTotal.netIncomeMinor);
    expect(report.body.balanceSheet.totals).toContainEqual(expect.objectContaining({
      currency: "USD", balanced: true
    }));
    const closedMonths = await request(app).get("/api/months").set("Authorization", `Bearer ${auditorToken}`);
    expect(closedMonths.status).toBe(200);
    expect(closedMonths.body.closedMonths).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ yearMonth: "2026-07" })
    ]));
  });

  it("simulates balanced investment trades and summarizes mapped taxable activity", async () => {
    const expense = await request(app).post("/api/transactions/expense").set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1, amountMinor: 1234, category: "Transport",
        description: "Tax deductible travel", occurredAt: "2033-06-05T12:00:00.000Z"
      });
    expect(expense.status).toBe(201);
    const income = await request(app).post("/api/transactions/income").set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1, amountMinor: 50000, category: "Salary",
        description: "Taxable income", occurredAt: "2033-06-06T12:00:00.000Z"
      });
    expect(income.status).toBe(201);
    const deductibleMapping = await request(app).put("/api/tax-categories")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ category: "transport", bucket: "deductible_expense" });
    expect(deductibleMapping.status).toBe(200);
    const incomeMapping = await request(app).put("/api/tax-categories")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ category: "Salary", bucket: "taxable_income" });
    expect(incomeMapping.status).toBe(200);
    const forbiddenMapping = await request(app).put("/api/tax-categories")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ category: "Salary", bucket: "taxable_income" });
    expect(forbiddenMapping.status).toBe(403);
    const taxSummary = await request(app).get("/api/tax-summary/2033-06")
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(taxSummary.body.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: "transport", bucket: "deductible_expense", amountMinor: 1234 }),
      expect.objectContaining({ category: "Salary", bucket: "taxable_income", amountMinor: 50000 })
    ]));
    expect(taxSummary.body.totalsByCurrency).toContainEqual(expect.objectContaining({
      currency: "USD", deductibleExpenseMinor: 1234, taxableIncomeMinor: 50000
    }));

    const forbiddenPurchase = await request(app).post("/api/investments")
      .set("Authorization", `Bearer ${auditorToken}`)
      .send({
        name: "Index fund", symbol: "IDX", walletId: 1, unitsMicros: 2000000,
        unitPriceMinor: 10000, occurredAt: "2033-06-08T12:00:00.000Z"
      });
    expect(forbiddenPurchase.status).toBe(403);
    const purchase = await request(app).post("/api/investments")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        name: "Index fund", symbol: "IDX", walletId: 1, unitsMicros: 2000000,
        unitPriceMinor: 10000, occurredAt: "2033-06-08T12:00:00.000Z"
      });
    expect(purchase.status).toBe(201);
    expect(purchase.body.costBasisMinor).toBe(20000);
    const price = await request(app).post(`/api/investments/${purchase.body.id}/prices`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ priceMinor: 12000, effectiveDate: "2033-06-10" });
    expect(price.status).toBe(201);
    expect(price.body).toMatchObject({ updated: true, effectiveDate: "2033-06-10" });
    const anotherDate = await request(app).post(`/api/investments/${purchase.body.id}/prices`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ priceMinor: 11000, effectiveDate: "2033-06-09" });
    expect(anotherDate.status).toBe(201);
    expect(anotherDate.body.effectiveDate).toBe("2033-06-09");
    const savedDates = db.prepare(`SELECT effective_date FROM investment_prices
      WHERE investment_id = ? ORDER BY effective_date`).all(purchase.body.id);
    expect(savedDates.map((row) => row.effective_date)).toEqual(["2033-06-08", "2033-06-09", "2033-06-10"]);
    const duplicatePrice = await request(app).post(`/api/investments/${purchase.body.id}/prices`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ priceMinor: 13000, effectiveDate: "2033-06-10" });
    expect(duplicatePrice.status).toBe(409);
    expect(duplicatePrice.body.error.code).toBe("INVESTMENT_PRICE_EXISTS");
    expect(duplicatePrice.body.error.message).toContain("2033-06-10");
    const ambiguousDate = await request(app).post(`/api/investments/${purchase.body.id}/prices`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ priceMinor: 13000, effectiveDate: "06/11/2033" });
    expect(ambiguousDate.status).toBe(400);
    const sale = await request(app).post(`/api/investments/${purchase.body.id}/sales`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        unitsMicros: 500000, unitPriceMinor: 14000,
        occurredAt: "2033-06-11T12:00:00.000Z"
      });
    expect(sale.status).toBe(201);
    expect(sale.body).toMatchObject({ proceedsMinor: 7000, costBasisMinor: 5000, realizedGainMinor: 2000 });
    const investment = await request(app).get("/api/investments?asOf=2033-06-12")
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(investment.body.investments[0]).toMatchObject({
      id: purchase.body.id, unitsMicros: 1500000, costBasisMinor: 15000,
      marketValueMinor: 18000, unrealizedGainMinor: 3000, realizedGainMinor: 2000
    });
    const saleEntries = db.prepare(`SELECT SUM(debit_minor) AS debit, SUM(credit_minor) AS credit
      FROM ledger_entries WHERE transaction_id = ?`).get(sale.body.transactionId);
    expect(saleEntries.debit).toBe(saleEntries.credit);
    const overSale = await request(app).post(`/api/investments/${purchase.body.id}/sales`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ unitsMicros: 9000000, unitPriceMinor: 10000, occurredAt: "2033-06-12T12:00:00.000Z" });
    expect(overSale.status).toBe(409);
  });

  it("runs the reconciliation, statement, close/reopen, filtering, and accessible UI acceptance flow", async () => {
    const destination = await request(app).post("/api/wallets").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Acceptance transfer destination", currency: "USD" });
    expect(destination.status).toBe(201);
    const transfer = await request(app).post("/api/transactions/transfer")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        fromWalletId: 1, toWalletId: destination.body.id, amountMinor: 2000,
        description: "Acceptance transfer", occurredAt: "2034-01-15T12:00:00.000Z"
      });
    expect(transfer.status).toBe(201);
    const csv = "date,description,amount,currency\n2034-01-15,Acceptance transfer,-20.00,USD";
    const firstImport = await request(app).post("/api/bank-reconciliation/imports")
      .set("Authorization", `Bearer ${memberToken}`).send({ walletId: 1, csv });
    const secondImport = await request(app).post("/api/bank-reconciliation/imports")
      .set("Authorization", `Bearer ${memberToken}`).send({ walletId: 1, csv });
    expect(firstImport.body).toMatchObject({ importedRows: 1, duplicateRows: 0 });
    expect(secondImport.body).toMatchObject({ importedRows: 0, duplicateRows: 1 });
    const line = db.prepare("SELECT id FROM bank_reconciliation_lines WHERE import_id = ? AND status = 'unmatched'")
      .get(firstImport.body.importId);
    const candidates = await request(app).get(`/api/bank-reconciliation/lines/${line.id}/matches?timeZone=UTC`)
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(candidates.body.matches).toHaveLength(1);
    const matched = await request(app).post(`/api/bank-reconciliation/lines/${line.id}/match`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ entryId: candidates.body.matches[0].entryId, timeZone: "UTC" });
    expect(matched.status).toBe(200);

    const filteredTransactions = await request(app).get("/api/transactions?search=Acceptance%20transfer&kind=transfer")
      .set("Authorization", `Bearer ${memberToken}`);
    expect(filteredTransactions.body.transactions).toHaveLength(1);
    const filteredLines = await request(app).get("/api/bank-reconciliation/lines?search=Acceptance&status=matched")
      .set("Authorization", `Bearer ${memberToken}`);
    expect(filteredLines.body.lines).toHaveLength(1);
    const invalidPeriod = await request(app).get("/api/statements/monthly/2034-13")
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(invalidPeriod.status).toBe(400);

    const report = await request(app).get("/api/statements/monthly/2034-01")
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(report.body.trialBalance.balanced).toBe(true);
    expect(report.body.trialBalance.totals.every((row) => row.debitMinor === row.creditMinor)).toBe(true);
    const closed = await request(app).post("/api/months/2034-01/close")
      .set("Authorization", `Bearer ${ownerToken}`).send({});
    expect(closed.status).toBe(201);
    const blockedPosting = await request(app).post("/api/transactions/income")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1, amountMinor: 100, description: "Backdated after close",
        occurredAt: "2034-01-20T12:00:00.000Z"
      });
    expect(blockedPosting.status).toBe(409);
    const reopenForbidden = await request(app).post("/api/months/2034-01/reopen")
      .set("Authorization", `Bearer ${auditorToken}`).send({ reason: "Late statement adjustment" });
    expect(reopenForbidden.status).toBe(403);
    const reopened = await request(app).post("/api/months/2034-01/reopen")
      .set("Authorization", `Bearer ${ownerToken}`).send({ reason: "Late statement adjustment" });
    expect(reopened.status).toBe(200);
    const matchedLine = db.prepare("SELECT status FROM bank_reconciliation_lines WHERE id = ?").get(line.id);
    expect(matchedLine.status).toBe("matched");
    const reconciliation = await request(app).get("/api/reconciliation").set("Authorization", `Bearer ${ownerToken}`);
    expect(reconciliation.body.balanced).toBe(true);

    const dashboard = await request(app).get("/");
    expect(dashboard.status).toBe(200);
    expect(dashboard.text).toContain('id="statement-month"');
    expect(dashboard.text).toContain('for="statement-month"');
    expect(dashboard.text).toContain('id="search-transactions"');
    expect(dashboard.text).toContain('id="error-banner"');
    expect(dashboard.text).toContain('id="investment-price-status"');
    expect(dashboard.text).toContain('aria-live="polite"');
    const browserScript = await request(app).get("/app.js");
    expect(browserScript.status).toBe(200);
    expect(browserScript.text).toContain("loadMonthlyStatements");
    expect(browserScript.text).toContain("localDateInputValue");
    expect(browserScript.text).toContain("Saved unit price snapshot effective");
    expect(browserScript.text).toContain("tax-summary");
    expect(browserScript.text).toContain("if (!response.ok)");
    expect(browserScript.text).toContain("Could not delete transaction");
  });

  it("allows owner role management and member operational budgets and goals", async () => {
    const created = await request(app).post("/api/users").set("Authorization", `Bearer ${ownerToken}`)
      .send({ username: "temporary@demo.local", password: "A-Temporary-Password-123!", role: "auditor" });
    expect(created.status).toBe(201);
    const forbidden = await request(app).patch(`/api/users/${created.body.id}/role`)
      .set("Authorization", `Bearer ${memberToken}`).send({ role: "member" });
    expect(forbidden.status).toBe(403);
    const changed = await request(app).patch(`/api/users/${created.body.id}/role`)
      .set("Authorization", `Bearer ${ownerToken}`).send({ role: "member" });
    expect(changed.status).toBe(200);
    const budget = await request(app).post("/api/budgets").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Food plan", category: "Groceries", amountMinor: 50000, currency: "USD", yearMonth: "2026-09" });
    expect(budget.status).toBe(201);
    const goal = await request(app).post("/api/goals").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Rainy day fund", targetMinor: 100000, currency: "USD", targetDate: "2027-01-01" });
    expect(goal.status).toBe(201);
  });

  it("uses dated FX rates with half-up minor-unit rounding and stores the posted snapshot", async () => {
    const usd = await request(app).post("/api/wallets").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "FX source USD", currency: "USD" });
    const eur = await request(app).post("/api/wallets").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "FX destination EUR", currency: "EUR" });
    expect(usd.status).toBe(201);
    expect(eur.status).toBe(201);
    const forbiddenRate = await request(app).post("/api/exchange-rates").set("Authorization", `Bearer ${memberToken}`)
      .send({ fromCurrency: "USD", toCurrency: "EUR", effectiveDate: "2026-10-01", rate: "0.005" });
    expect(forbiddenRate.status).toBe(403);
    const rate = await request(app).post("/api/exchange-rates").set("Authorization", `Bearer ${ownerToken}`)
      .send({ fromCurrency: "USD", toCurrency: "EUR", effectiveDate: "2026-10-01", rate: "0.005" });
    expect(rate.status).toBe(201);
    const duplicateRate = await request(app).post("/api/exchange-rates").set("Authorization", `Bearer ${ownerToken}`)
      .send({ fromCurrency: "USD", toCurrency: "EUR", effectiveDate: "2026-10-01", rate: "0.006" });
    expect(duplicateRate.status).toBe(409);
    expect(duplicateRate.body.error.code).toBe("FX_RATE_ALREADY_EXISTS");
    const invalidRate = await request(app).post("/api/exchange-rates").set("Authorization", `Bearer ${ownerToken}`)
      .send({ fromCurrency: "USD", toCurrency: "EUR", effectiveDate: "2026-02-30", rate: "0" });
    expect(invalidRate.status).toBe(400);
    const missing = await request(app).post("/api/transactions/convert").set("Authorization", `Bearer ${memberToken}`)
      .send({
        sourceWalletId: usd.body.id, targetWalletId: eur.body.id, amountMinor: 100,
        description: "Rate unavailable", occurredAt: "2024-12-01T10:00:00.000Z"
      });
    expect(missing.status).toBe(422);
    expect(missing.body.error.code).toBe("FX_RATE_NOT_FOUND");
    const zero = await request(app).post("/api/transactions/convert").set("Authorization", `Bearer ${memberToken}`)
      .send({
        sourceWalletId: usd.body.id, targetWalletId: eur.body.id, amountMinor: 0,
        description: "Zero conversion", occurredAt: "2026-10-02T10:00:00.000Z"
      });
    expect(zero.status).toBe(400);

    const converted = await request(app).post("/api/transactions/convert").set("Authorization", `Bearer ${memberToken}`)
      .send({
        sourceWalletId: usd.body.id, targetWalletId: eur.body.id, amountMinor: 100,
        description: "Half-up FX", occurredAt: "2026-10-02T10:00:00.000Z"
      });
    expect(converted.status).toBe(201);
    expect(converted.body.targetMinor).toBe(1);
    expect(converted.body.rounding).toBe("half_up");
    const snapshot = await request(app).get(`/api/transactions/${converted.body.transactionId}/fx`)
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(snapshot.status).toBe(200);
    expect(snapshot.body.conversion.effective_date).toBe("2026-10-01");
    expect(snapshot.body.conversion.source_minor).toBe(100);
    expect(snapshot.body.conversion.target_minor).toBe(1);
    const totals = db.prepare(`SELECT currency, SUM(debit_minor) AS debit, SUM(credit_minor) AS credit
      FROM ledger_entries WHERE transaction_id = ? GROUP BY currency`).all(converted.body.transactionId);
    expect(totals).toHaveLength(2);
    for (const total of totals) expect(total.debit).toBe(total.credit);
    expect((await request(app).get("/api/backup").set("Authorization", `Bearer ${ownerToken}`)).body.tables.transaction_fx.length).toBeGreaterThan(0);
  });

  it("fetches and caches live FX rates, falling back to the secondary provider", async () => {
    const originalFetch = globalThis.fetch;
    const requests = [];
    try {
      globalThis.fetch = async (url) => {
        requests.push(String(url));
        return new Response(JSON.stringify({ usd: { inr: 83.123456789 } }), {
          status: 200, headers: { "content-type": "application/json" }
        });
      };
      const live = await request(app).get("/api/fx/rate?from=USD&to=INR").set("Authorization", `Bearer ${memberToken}`);
      expect(live.status).toBe(200);
      expect(live.body.rate).toBe(83.12345679);
      const cached = await request(app).get("/api/fx/rate?from=USD&to=INR").set("Authorization", `Bearer ${memberToken}`);
      expect(cached.body).toEqual(live.body);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain("@fawazahmed0/currency-api@latest/v1/currencies/usd.json");

      globalThis.fetch = async (url) => {
        requests.push(String(url));
        if (String(url).includes("cdn.jsdelivr.net")) return new Response("", { status: 503 });
        return new Response(JSON.stringify({ pkr: { aud: 0.005123456 } }), {
          status: 200, headers: { "content-type": "application/json" }
        });
      };
      const fallback = await request(app).get("/api/fx/rate?from=PKR&to=AUD").set("Authorization", `Bearer ${memberToken}`);
      expect(fallback.status).toBe(200);
      expect(fallback.body.rate).toBe(0.00512346);
      expect(requests.slice(1).some((url) => url.includes("latest.currency-api.pages.dev/v1/currencies/pkr.json"))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("creates a missing destination-currency wallet and posts the supplied rate atomically", async () => {
    const before = db.prepare("SELECT COUNT(*) AS count FROM wallets WHERE currency = 'INR'").get().count;
    const converted = await request(app).post("/api/transactions/convert").set("Authorization", `Bearer ${memberToken}`)
      .send({
        sourceWalletId: 1, targetCurrency: "INR", rate: "90.123",
        amountMinor: 1000, description: "Live rate conversion", occurredAt: "2028-04-04T10:00:00.000Z"
      });
    expect(converted.status, JSON.stringify(converted.body)).toBe(201);
    expect(converted.body.targetMinor).toBe(90123);
    const target = db.prepare("SELECT id, name FROM wallets WHERE currency = 'INR' ORDER BY id LIMIT 1").get();
    expect(target.name).toBe("INR Wallet");
    expect(Number(db.prepare("SELECT COUNT(*) AS count FROM wallets WHERE currency = 'INR'").get().count)).toBe(Number(before) + 1);
    expect(converted.body.targetWalletId).toBe(target.id);
    const snapshot = db.prepare("SELECT from_currency, to_currency, rate_scaled FROM transaction_fx WHERE transaction_id = ?")
      .get(converted.body.transactionId);
    expect(snapshot).toMatchObject({ from_currency: "USD", to_currency: "INR", rate_scaled: 9012300000 });
    const balance = await request(app).get("/api/wallets").set("Authorization", `Bearer ${memberToken}`);
    expect(balance.body.wallets.find((wallet) => wallet.id === target.id).balance_minor).toBe(90123);
    const ledger = await request(app).get("/api/ledger").set("Authorization", `Bearer ${ownerToken}`);
    expect(ledger.body.entries.some((entry) => entry.transaction_id === converted.body.transactionId)).toBe(true);
  });

  it("rolls back automatic destination-wallet creation when the dated rate conflicts", async () => {
    const walletCount = Number(db.prepare("SELECT COUNT(*) AS count FROM wallets WHERE currency = 'CAD'").get().count);
    const day = "2028-04-05";
    await request(app).post("/api/exchange-rates").set("Authorization", `Bearer ${ownerToken}`)
      .send({ fromCurrency: "USD", toCurrency: "CAD", effectiveDate: day, rate: "1.25" });
    const response = await request(app).post("/api/transactions/convert").set("Authorization", `Bearer ${memberToken}`)
      .send({
        sourceWalletId: 1, targetCurrency: "CAD", rate: "1.3",
        amountMinor: 100, description: "Conflicting rate", occurredAt: `${day}T10:00:00.000Z`
      });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("FX_RATE_ALREADY_EXISTS");
    expect(Number(db.prepare("SELECT COUNT(*) AS count FROM wallets WHERE currency = 'CAD'").get().count)).toBe(walletCount);
  });

  it("converts between seeded and created wallets with native currency precision and signs", async () => {
    const metadata = await request(app).get("/api/currencies").set("Authorization", `Bearer ${memberToken}`);
    expect(metadata.status).toBe(200);
    const digits = Object.fromEntries(metadata.body.currencies.map((currency) => [currency.code, currency.digits]));
    expect(digits).toMatchObject({ USD: 2, GBP: 2, EUR: 2, PKR: 2, CAD: 2, JPY: 0, KWD: 3 });
    const invalidWallet = await request(app).post("/api/wallets").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Invalid ISO currency", currency: "ZZZ" });
    expect(invalidWallet.status).toBe(400);

    const wallets = { USD: 1 };
    for (const currency of ["GBP", "EUR", "PKR", "CAD", "JPY", "KWD"]) {
      const created = await request(app).post("/api/wallets").set("Authorization", `Bearer ${memberToken}`)
        .send({ name: `FX wallet ${currency}`, currency });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      wallets[currency] = created.body.id;
    }
    const classifications = db.prepare(`SELECT a.type, a.normal_balance FROM wallets w
      JOIN chart_accounts a ON a.id = w.ledger_account_id WHERE w.id IN (?, ?, ?, ?, ?, ?, ?)`)
      .all(...Object.values(wallets));
    expect(classifications).toHaveLength(Object.keys(wallets).length);
    for (const account of classifications) expect(account).toMatchObject({ type: "asset", normal_balance: "debit" });

    const rates = [
      ["USD", "GBP", "0.8"],
      ["GBP", "USD", "1.25"],
      ["USD", "EUR", "0.9"],
      ["EUR", "PKR", "300"],
      ["PKR", "CAD", "0.0047"],
      ["JPY", "KWD", "0.00675"]
    ];
    for (const [fromCurrency, toCurrency, rate] of rates) {
      const response = await request(app).post("/api/exchange-rates").set("Authorization", `Bearer ${ownerToken}`)
        .send({ fromCurrency, toCurrency, effectiveDate: "2027-01-01", rate });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
    }
    const funded = await request(app).post("/api/transactions/income").set("Authorization", `Bearer ${memberToken}`)
      .send({ walletId: wallets.JPY, amountMinor: 1000, description: "Fund yen wallet", occurredAt: "2027-01-02T10:00:00.000Z" });
    expect(funded.status).toBe(201);

    const balances = async () => {
      const response = await request(app).get("/api/wallets").set("Authorization", `Bearer ${memberToken}`);
      expect(response.status).toBe(200);
      return Object.fromEntries(response.body.wallets.map((wallet) => [wallet.id, wallet.balance_minor]));
    };
    const convertAndAssertBalances = async (sourceCurrency, targetCurrency, sourceMinor, targetMinor, day) => {
      const before = await balances();
      const response = await request(app).post("/api/transactions/convert").set("Authorization", `Bearer ${memberToken}`)
        .send({
          sourceWalletId: wallets[sourceCurrency], targetWalletId: wallets[targetCurrency], amountMinor: sourceMinor,
          description: `${sourceCurrency} to ${targetCurrency}`, occurredAt: `2027-01-${day}T10:00:00.000Z`
        });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      expect(response.body.targetMinor).toBe(targetMinor);
      const after = await balances();
      expect(after[wallets[sourceCurrency]]).toBe(before[wallets[sourceCurrency]] - sourceMinor);
      expect(after[wallets[targetCurrency]]).toBe(before[wallets[targetCurrency]] + targetMinor);

      const sourceAccount = db.prepare("SELECT ledger_account_id FROM wallets WHERE id = ?").get(wallets[sourceCurrency]).ledger_account_id;
      const targetAccount = db.prepare("SELECT ledger_account_id FROM wallets WHERE id = ?").get(wallets[targetCurrency]).ledger_account_id;
      const sourceEntry = db.prepare("SELECT debit_minor, credit_minor FROM ledger_entries WHERE transaction_id = ? AND account_id = ?")
        .get(response.body.transactionId, sourceAccount);
      const targetEntry = db.prepare("SELECT debit_minor, credit_minor FROM ledger_entries WHERE transaction_id = ? AND account_id = ?")
        .get(response.body.transactionId, targetAccount);
      expect(sourceEntry).toEqual({ debit_minor: 0, credit_minor: sourceMinor });
      expect(targetEntry).toEqual({ debit_minor: targetMinor, credit_minor: 0 });
      return response.body.transactionId;
    };

    const transactionIds = [
      await convertAndAssertBalances("USD", "GBP", 1000, 800, "03"),
      await convertAndAssertBalances("GBP", "USD", 800, 1000, "04"),
      await convertAndAssertBalances("USD", "EUR", 1000, 900, "05"),
      await convertAndAssertBalances("EUR", "PKR", 900, 270000, "06"),
      await convertAndAssertBalances("PKR", "CAD", 270000, 1269, "07"),
      await convertAndAssertBalances("JPY", "KWD", 100, 675, "08")
    ];
    for (const transactionId of transactionIds) {
      const totals = db.prepare(`SELECT currency, SUM(debit_minor) AS debit, SUM(credit_minor) AS credit
        FROM ledger_entries WHERE transaction_id = ? GROUP BY currency`).all(transactionId);
      expect(totals).toHaveLength(2);
      for (const total of totals) expect(total.debit).toBe(total.credit);
    }
  });

  it("previews recurring dates, posts each due date once, and supports edit and pause/resume", async () => {
    const created = await request(app).post("/api/recurring").set("Authorization", `Bearer ${memberToken}`)
      .send({
        name: "Month end pay", kind: "income", walletId: 1, amountMinor: 10000,
        description: "Recurring pay", frequency: "monthly", startDate: "2027-01-31", endDate: "2027-03-31"
      });
    expect(created.status).toBe(201);
    const preview = await request(app).get(`/api/recurring/${created.body.id}/preview?through=2027-03-31`)
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(preview.body.dates).toEqual(["2027-01-31", "2027-02-28", "2027-03-31"]);
    const badRule = await request(app).post("/api/recurring").set("Authorization", `Bearer ${memberToken}`)
      .send({
        name: "Invalid amount", kind: "expense", walletId: 1, amountMinor: 0,
        description: "Invalid", frequency: "daily", startDate: "2027-01-01", endDate: null
      });
    expect(badRule.status).toBe(400);
    const forbiddenRun = await request(app).post(`/api/recurring/${created.body.id}/run`)
      .set("Authorization", `Bearer ${auditorToken}`).send({ throughDate: "2027-01-31" });
    expect(forbiddenRun.status).toBe(403);

    const first = await request(app).post(`/api/recurring/${created.body.id}/run`)
      .set("Authorization", `Bearer ${memberToken}`).send({ throughDate: "2027-01-31" });
    expect(first.body.posted).toBe(1);
    const repeated = await request(app).post(`/api/recurring/${created.body.id}/run`)
      .set("Authorization", `Bearer ${memberToken}`).send({ throughDate: "2027-01-31" });
    expect(repeated.body.posted).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS count FROM recurring_runs WHERE rule_id = ?").get(created.body.id).count).toBe(1);
    db.prepare("UPDATE recurring_rules SET next_run_date = '2027-01-31' WHERE id = ?").run(created.body.id);
    const duplicate = await request(app).post(`/api/recurring/${created.body.id}/run`)
      .set("Authorization", `Bearer ${memberToken}`).send({ throughDate: "2027-01-31" });
    expect(duplicate.body.skipped).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS count FROM recurring_runs WHERE rule_id = ?").get(created.body.id).count).toBe(1);

    const edited = await request(app).patch(`/api/recurring/${created.body.id}`)
      .set("Authorization", `Bearer ${memberToken}`).send({ amountMinor: 12000 });
    expect(edited.status).toBe(200);
    const paused = await request(app).post(`/api/recurring/${created.body.id}/pause`).set("Authorization", `Bearer ${memberToken}`);
    expect(paused.status).toBe(200);
    const noRun = await request(app).post(`/api/recurring/${created.body.id}/run`)
      .set("Authorization", `Bearer ${memberToken}`).send({ throughDate: "2027-03-31" });
    expect(noRun.body.posted).toBe(0);
    const resumed = await request(app).post(`/api/recurring/${created.body.id}/resume`).set("Authorization", `Bearer ${memberToken}`);
    expect(resumed.status).toBe(200);
    const rest = await request(app).post(`/api/recurring/${created.body.id}/run`)
      .set("Authorization", `Bearer ${memberToken}`).send({ throughDate: "2027-03-31" });
    expect(rest.body.posted).toBe(2);
    const finalRule = db.prepare("SELECT status, next_run_date, end_date FROM recurring_rules WHERE id = ?").get(created.body.id);
    expect(finalRule, JSON.stringify(finalRule)).toMatchObject({ status: "completed", next_run_date: "2027-04-30", end_date: "2027-03-31" });
  });

  it("aggregates category envelope actuals and enforces positive limits", async () => {
    const missingCategory = await request(app).post("/api/transactions/expense").set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1, amountMinor: 1000, description: "Missing expense category",
        occurredAt: "2026-11-17T10:00:00.000Z"
      });
    expect(missingCategory.status).toBe(400);
    const transaction = await request(app).post("/api/transactions/split").set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1, description: "Monthly grocery run", occurredAt: "2026-11-18T10:00:00.000Z",
        splits: [{ category: "Groceries", amountMinor: 9000 }, { category: "Household", amountMinor: 1000 }]
      });
    expect(transaction.status).toBe(201);
    const categorizedExpense = await request(app).post("/api/transactions/expense").set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1, amountMinor: 4000, category: "  gRoCeRiEs  ",
        description: "Categorized groceries", occurredAt: "2026-11-20T10:00:00.000Z"
      });
    expect(categorizedExpense.status, JSON.stringify(categorizedExpense.body)).toBe(201);
    const expenseCategory = db.prepare(`SELECT category FROM ledger_entries
      WHERE transaction_id = ? AND debit_minor > 0`).get(categorizedExpense.body.id);
    expect(expenseCategory.category).toBe("gRoCeRiEs");
    const transactionReadback = await request(app).get("/api/transactions?search=Categorized%20groceries")
      .set("Authorization", `Bearer ${memberToken}`);
    expect(transactionReadback.body.transactions[0].category).toBe("gRoCeRiEs");
    const outsideMonth = await request(app).post("/api/transactions/expense").set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1, amountMinor: 2500, category: "Groceries",
        description: "October groceries", occurredAt: "2026-10-18T10:00:00.000Z"
      });
    expect(outsideMonth.status).toBe(201);
    const foreignWallet = await request(app).post("/api/wallets").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Envelope test GBP", currency: "GBP" });
    expect(foreignWallet.status).toBe(201);
    const foreignCurrencyExpense = await request(app).post("/api/transactions/expense").set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: foreignWallet.body.id, amountMinor: 3000, category: "Groceries",
        description: "GBP groceries", occurredAt: "2026-11-20T10:00:00.000Z"
      });
    expect(foreignCurrencyExpense.status).toBe(201);
    const invalid = await request(app).post("/api/budget-envelopes").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "No limit", category: "Groceries", periodMonth: "2026-11", currency: "USD", limitMinor: 0 });
    expect(invalid.status).toBe(400);
    const created = await request(app).post("/api/budget-envelopes").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Food budget", category: "Groceries", periodMonth: "2026-11", currency: "USD", limitMinor: 5000 });
    expect(created.status).toBe(201);
    const categoryOptions = await request(app).get("/api/budget-envelope-categories")
      .set("Authorization", `Bearer ${memberToken}`);
    expect(categoryOptions.body.categories).toContain("Groceries");
    const filtered = await request(app).get("/api/budget-envelopes?search=Food&period=2026-11&currency=USD")
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.envelopes).toHaveLength(1);
    expect(filtered.body.envelopes[0].spent_minor).toBe(13000);
    expect(filtered.body.envelopes[0].remaining_minor).toBe(-8000);
    expect(filtered.body.envelopes[0].status).toBe("over_budget");
    const duplicate = await request(app).post("/api/budget-envelopes").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Duplicate food budget", category: "Groceries", periodMonth: "2026-11", currency: "USD", limitMinor: 7000 });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe("ENVELOPE_ALREADY_EXISTS");
    const edited = await request(app).patch(`/api/budget-envelopes/${created.body.id}`)
      .set("Authorization", `Bearer ${memberToken}`).send({ limitMinor: 10000 });
    expect(edited.status).toBe(200);
  });

  it("tracks ledger-backed savings goal contributions and prevents over-withdrawals", async () => {
    const created = await request(app).post("/api/goals").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Laptop fund", targetMinor: 15000, currency: "USD", targetDate: "2027-04-30" });
    expect(created.status).toBe(201);
    const forbidden = await request(app).post(`/api/goals/${created.body.id}/contributions`)
      .set("Authorization", `Bearer ${auditorToken}`).send({ walletId: 1, amountMinor: 10000 });
    expect(forbidden.status).toBe(403);
    const zero = await request(app).post(`/api/goals/${created.body.id}/contributions`)
      .set("Authorization", `Bearer ${memberToken}`).send({ walletId: 1, amountMinor: 0 });
    expect(zero.status).toBe(400);
    const first = await request(app).post(`/api/goals/${created.body.id}/contributions`)
      .set("Authorization", `Bearer ${memberToken}`).send({ walletId: 1, amountMinor: 10000 });
    expect(first.status).toBe(201);
    const overdraw = await request(app).post(`/api/goals/${created.body.id}/withdrawals`)
      .set("Authorization", `Bearer ${memberToken}`).send({ walletId: 1, amountMinor: 10001 });
    expect(overdraw.status).toBe(409);
    const second = await request(app).post(`/api/goals/${created.body.id}/contributions`)
      .set("Authorization", `Bearer ${memberToken}`).send({ walletId: 1, amountMinor: 5000 });
    expect(second.status).toBe(201);
    const readback = await request(app).get("/api/goals?status=completed").set("Authorization", `Bearer ${auditorToken}`);
    const goal = readback.body.goals.find((item) => item.id === created.body.id);
    expect(goal.saved_minor).toBe(15000);
    expect(goal.progress_percent).toBe(100);
    expect(goal.status).toBe("completed");
    expect((await request(app).get(`/api/goals/${created.body.id}/movements`).set("Authorization", `Bearer ${auditorToken}`)).body.movements).toHaveLength(2);
  });

  it("posts debt installments as balanced principal and interest ledger movements with RBAC", async () => {
    const wallet = await request(app).post("/api/wallets").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Debt proceeds CAD", currency: "CAD" });
    expect(wallet.status).toBe(201);
    const payload = {
      name: "Car loan integration",
      principalMinor: 120000,
      annualRateBps: 1200,
      termMonths: 2,
      walletId: wallet.body.id,
      startDate: "2030-01-31"
    };
    const forbidden = await request(app).post("/api/debts").set("Authorization", `Bearer ${auditorToken}`).send(payload);
    expect(forbidden.status).toBe(403);
    const invalid = await request(app).post("/api/debts").set("Authorization", `Bearer ${memberToken}`)
      .send({ ...payload, principalMinor: -1 });
    expect(invalid.status).toBe(400);

    const created = await request(app).post("/api/debts").set("Authorization", `Bearer ${memberToken}`).send(payload);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const scheduleResponse = await request(app).get(`/api/debts/${created.body.id}/schedule`)
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(scheduleResponse.status).toBe(200);
    expect(scheduleResponse.body.installments).toHaveLength(2);
    const first = scheduleResponse.body.installments[0];
    expect(first.dueDate).toBe("2030-02-28");

    const paid = await request(app).post(`/api/debts/${created.body.id}/installments/1/pay`)
      .set("Authorization", `Bearer ${memberToken}`).send({});
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const entries = db.prepare(`SELECT e.account_id, e.debit_minor, e.credit_minor, e.currency, a.type
      FROM ledger_entries e JOIN chart_accounts a ON a.id = e.account_id
      WHERE e.transaction_id = ? ORDER BY e.id`).all(paid.body.transactionId);
    expect(entries.reduce((sum, entry) => sum + entry.debit_minor, 0))
      .toBe(entries.reduce((sum, entry) => sum + entry.credit_minor, 0));
    expect(entries.find((entry) => entry.type === "liability").debit_minor).toBe(first.principalMinor);
    expect(entries.find((entry) => entry.type === "asset").credit_minor).toBe(first.paymentMinor);
    if (first.interestMinor > 0) {
      expect(entries.find((entry) => entry.account_id === db.prepare("SELECT id FROM chart_accounts WHERE code = 'SYS-INTEREST'").get().id)
        .debit_minor).toBe(first.interestMinor);
    }
    const duplicate = await request(app).post(`/api/debts/${created.body.id}/installments/1/pay`)
      .set("Authorization", `Bearer ${memberToken}`).send({});
    expect(duplicate.status).toBe(409);
    const forbiddenPay = await request(app).post(`/api/debts/${created.body.id}/installments/2/pay`)
      .set("Authorization", `Bearer ${auditorToken}`).send({});
    expect(forbiddenPay.status).toBe(403);
    const summary = await request(app).get(`/api/debts?search=${encodeURIComponent(payload.name)}`)
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(summary.body.debts[0].balanceMinor).toBe(120000 - first.principalMinor);
  });

  it("imports CSV idempotently, matches ledger entries, and records transfer status", async () => {
    const posted = await request(app).post("/api/transactions/income")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ walletId: 1, amountMinor: 1234, description: "Reconcile deposit", occurredAt: "2031-02-03T12:00:00.000Z" });
    expect(posted.status).toBe(201);
    const csv = "date,description,amount,currency\n2031-02-03,Reconcile deposit,12.34,USD";
    const first = await request(app).post("/api/bank-reconciliation/imports")
      .set("Authorization", `Bearer ${memberToken}`).send({ walletId: 1, csv });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ totalRows: 1, importedRows: 1, duplicateRows: 0 });
    const repeated = await request(app).post("/api/bank-reconciliation/imports")
      .set("Authorization", `Bearer ${memberToken}`).send({ walletId: 1, csv });
    expect(repeated.status).toBe(201);
    expect(repeated.body).toMatchObject({ importedRows: 0, duplicateRows: 1 });
    const overlap = await request(app).post("/api/bank-reconciliation/imports")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ walletId: 1, csv: `${csv}\n2031-02-04,Unmatched transfer,-2.00,USD` });
    expect(overlap.status).toBe(201);
    expect(overlap.body).toMatchObject({ totalRows: 2, importedRows: 1, duplicateRows: 1 });

    const matchLine = db.prepare("SELECT id FROM bank_reconciliation_lines WHERE import_id = ? AND status = 'unmatched'")
      .get(first.body.importId);
    const matches = await request(app).get(`/api/bank-reconciliation/lines/${matchLine.id}/matches`)
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(matches.status).toBe(200);
    expect(matches.body.matches).toHaveLength(1);
    const matched = await request(app).post(`/api/bank-reconciliation/lines/${matchLine.id}/match`)
      .set("Authorization", `Bearer ${memberToken}`).send({ entryId: matches.body.matches[0].entryId });
    expect(matched.status).toBe(200);
    expect(matched.body.matchedEntryId).toBe(matches.body.matches[0].entryId);

    const unmatchedLine = db.prepare("SELECT id FROM bank_reconciliation_lines WHERE import_id = ? AND status = 'unmatched'")
      .get(overlap.body.importId);
    const forbidden = await request(app).post(`/api/bank-reconciliation/lines/${unmatchedLine.id}/transfer`)
      .set("Authorization", `Bearer ${auditorToken}`).send({});
    expect(forbidden.status).toBe(403);
    const marked = await request(app).post(`/api/bank-reconciliation/lines/${unmatchedLine.id}/transfer`)
      .set("Authorization", `Bearer ${memberToken}`).send({});
    expect(marked.status).toBe(200);
    expect(db.prepare("SELECT status FROM bank_reconciliation_lines WHERE id = ?").get(unmatchedLine.id).status).toBe("transfer");

    const auditDeleteLine = await request(app).delete(`/api/bank-reconciliation/lines/${matchLine.id}`)
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(auditDeleteLine.status).toBe(403);
    const auditDeleteImport = await request(app).delete(`/api/bank-reconciliation/imports/${repeated.body.importId}`)
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(auditDeleteImport.status).toBe(403);
    const transactionCountBeforeDelete = db.prepare("SELECT COUNT(*) AS count FROM transactions").get().count;
    const ledgerEntryCountBeforeDelete = db.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get().count;
    const deletedOriginal = await request(app).delete(`/api/bank-reconciliation/lines/${matchLine.id}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(deletedOriginal.status).toBe(204);
    expect(db.prepare("SELECT COUNT(*) AS count FROM transactions").get().count).toBe(transactionCountBeforeDelete);
    expect(db.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get().count).toBe(ledgerEntryCountBeforeDelete);
    const promotedDuplicate = db.prepare("SELECT id, status FROM bank_reconciliation_lines WHERE import_id = ?")
      .get(repeated.body.importId);
    expect(promotedDuplicate.status).toBe("unmatched");
    const reparentedDuplicate = db.prepare("SELECT id, status, duplicate_of_line_id FROM bank_reconciliation_lines WHERE import_id = ? AND status = 'duplicate'")
      .get(overlap.body.importId);
    expect(reparentedDuplicate.duplicate_of_line_id).toBe(promotedDuplicate.id);
    const deleteDuplicate = await request(app).delete(`/api/bank-reconciliation/lines/${reparentedDuplicate.id}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(deleteDuplicate.status).toBe(204);
    expect(db.prepare("SELECT total_rows, imported_rows, duplicate_rows FROM bank_imports WHERE id = ?")
      .get(overlap.body.importId)).toEqual({ total_rows: 1, imported_rows: 1, duplicate_rows: 0 });

    const destination = await request(app).post("/api/wallets").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Reconciled transfer destination", currency: "USD" });
    expect(destination.status).toBe(201);
    const transfer = await request(app).post("/api/transactions/transfer")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        fromWalletId: 1, toWalletId: destination.body.id, amountMinor: 2000,
        description: "Statement transfer", occurredAt: "2031-02-05T12:00:00.000Z"
      });
    expect(transfer.status).toBe(201);
    const transferImport = await request(app).post("/api/bank-reconciliation/imports")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1,
        csv: "date,description,amount,currency\n2031-02-05,Statement transfer,-20.00,USD"
      });
    expect(transferImport.status).toBe(201);
    const transferLine = db.prepare("SELECT id FROM bank_reconciliation_lines WHERE import_id = ?")
      .get(transferImport.body.importId);
    const transferMatches = await request(app).get(`/api/bank-reconciliation/lines/${transferLine.id}/matches`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(transferMatches.body.matches).toHaveLength(1);
    const reconciledTransfer = await request(app).post(`/api/bank-reconciliation/lines/${transferLine.id}/match`)
      .set("Authorization", `Bearer ${memberToken}`).send({ entryId: transferMatches.body.matches[0].entryId });
    expect(reconciledTransfer.status).toBe(200);
    expect(db.prepare("SELECT credit_minor FROM ledger_entries WHERE id = ?")
      .get(reconciledTransfer.body.matchedEntryId).credit_minor).toBe(2000);
    const transferTransactionCount = db.prepare("SELECT COUNT(*) AS count FROM transactions").get().count;
    const transferEntryCount = db.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get().count;
    const deleteTransferImport = await request(app).delete(`/api/bank-reconciliation/imports/${transferImport.body.importId}`)
      .set("Authorization", `Bearer ${memberToken}`);
    expect(deleteTransferImport.status).toBe(204);
    expect(db.prepare("SELECT 1 FROM bank_imports WHERE id = ?").get(transferImport.body.importId)).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM bank_reconciliation_lines WHERE import_id = ?").get(transferImport.body.importId)).toBeUndefined();
    expect(db.prepare("SELECT status FROM transactions WHERE id = ?").get(transfer.body.id).status).toBe("posted");
    expect(db.prepare("SELECT COUNT(*) AS count FROM transactions").get().count).toBe(transferTransactionCount);
    expect(db.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get().count).toBe(transferEntryCount);

    const invalid = await request(app).post("/api/bank-reconciliation/imports")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ walletId: 1, csv: "date,description,amount,currency\n2031-02-05,Zero,0.00,USD" });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe("BANK_CSV_INVALID_AMOUNT");
  });

  it("matches expense statement lines using the browser-local date across a UTC day boundary", async () => {
    const expense = await request(app).post("/api/transactions/expense")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1, amountMinor: 500, category: "Travel",
        description: "Local-date reconciliation expense", occurredAt: "2026-12-04T22:39:00.000Z"
      });
    expect(expense.status).toBe(201);
    const imported = await request(app).post("/api/bank-reconciliation/imports")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: 1,
        csv: "date,description,amount,currency\n2026-12-05,Local-date reconciliation expense,-5.00,USD"
      });
    expect(imported.status).toBe(201);
    const line = db.prepare("SELECT id FROM bank_reconciliation_lines WHERE import_id = ?")
      .get(imported.body.importId);

    const utcMatches = await request(app).get(`/api/bank-reconciliation/lines/${line.id}/matches`)
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(utcMatches.body.matches).toHaveLength(0);

    const localMatches = await request(app).get(`/api/bank-reconciliation/lines/${line.id}/matches?timeZone=Asia%2FKarachi`)
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(localMatches.status).toBe(200);
    expect(localMatches.body.matches).toHaveLength(1);
    expect(localMatches.body.matches[0]).toMatchObject({ transactionId: expense.body.id, debitMinor: 0, creditMinor: 500 });

    const invalidTimeZone = await request(app).get(`/api/bank-reconciliation/lines/${line.id}/matches?timeZone=Not%2FAZone`)
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(invalidTimeZone.status).toBe(400);
    expect(invalidTimeZone.body.error.code).toBe("BANK_RECONCILIATION_INVALID_TIME_ZONE");

    const matched = await request(app).post(`/api/bank-reconciliation/lines/${line.id}/match`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ entryId: localMatches.body.matches[0].entryId, timeZone: "Asia/Karachi" });
    expect(matched.status).toBe(200);
    expect(matched.body.matchedEntryId).toBe(localMatches.body.matches[0].entryId);
  });

  it("projects currency-separated cash flow from recurring, debt, budget, and goal plans", async () => {
    const wallet = await request(app).post("/api/wallets").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Forecast CHF", currency: "CHF" });
    expect(wallet.status).toBe(201);
    const debt = await request(app).post("/api/debts").set("Authorization", `Bearer ${memberToken}`)
      .send({
        name: "Forecast loan", principalMinor: 120000, annualRateBps: 1200,
        termMonths: 12, walletId: wallet.body.id, startDate: "2030-01-31"
      });
    expect(debt.status).toBe(201);
    const expense = await request(app).post("/api/transactions/expense").set("Authorization", `Bearer ${memberToken}`)
      .send({
        walletId: wallet.body.id, amountMinor: 1000, category: "Forecast Food",
        description: "Budget actual", occurredAt: "2030-02-01T12:00:00.000Z"
      });
    expect(expense.status).toBe(201);
    const envelope = await request(app).post("/api/budget-envelopes").set("Authorization", `Bearer ${memberToken}`)
      .send({
        name: "Forecast envelope", category: "Forecast Food", periodMonth: "2030-02",
        currency: "CHF", limitMinor: 15000
      });
    expect(envelope.status).toBe(201);
    const goal = await request(app).post("/api/goals").set("Authorization", `Bearer ${memberToken}`)
      .send({ name: "Forecast goal", targetMinor: 10000, currency: "CHF", targetDate: "2030-02-10" });
    expect(goal.status).toBe(201);
    const recurring = await request(app).post("/api/recurring").set("Authorization", `Bearer ${memberToken}`)
      .send({
        name: "Forecast income", kind: "income", walletId: wallet.body.id, amountMinor: 5000,
        description: "Monthly forecast income", frequency: "monthly", startDate: "2030-02-01", endDate: null
      });
    expect(recurring.status).toBe(201);

    const forecast = await request(app).get("/api/forecasts/cash-flow?horizonDays=28&startDate=2030-02-01")
      .set("Authorization", `Bearer ${auditorToken}`);
    expect(forecast.status, JSON.stringify(forecast.body)).toBe(200);
    const chf = forecast.body.currencies.find((projection) => projection.currency === "CHF");
    const payment = db.prepare("SELECT payment_minor FROM debt_installments WHERE debt_id = ? AND installment_number = 1")
      .get(debt.body.id).payment_minor;
    expect(chf.openingBalanceMinor).toBe(119000);
    expect(chf.totalInflowsMinor).toBe(5000);
    expect(chf.totalOutflowsMinor).toBe(14000 + 10000 + payment);
    expect(chf.endingBalanceMinor).toBe(chf.openingBalanceMinor + chf.totalInflowsMinor - chf.totalOutflowsMinor);
    expect(chf.days).toHaveLength(28);
    expect(forecast.body.assumptions.goalFundingBps).toBe(10000);
    const reducedIncome = await request(app).get("/api/forecasts/cash-flow?horizonDays=28&startDate=2030-02-01&recurringIncomeBps=5000")
      .set("Authorization", `Bearer ${memberToken}`);
    const reducedChf = reducedIncome.body.currencies.find((projection) => projection.currency === "CHF");
    expect(reducedChf.totalInflowsMinor).toBe(2500);

    const invalid = await request(app).get("/api/forecasts/cash-flow?horizonDays=366")
      .set("Authorization", `Bearer ${memberToken}`);
    expect(invalid.status).toBe(400);
    const negativeScenario = await request(app).get("/api/forecasts/cash-flow?budgetSpendBps=-1")
      .set("Authorization", `Bearer ${memberToken}`);
    expect(negativeScenario.status).toBe(400);
  });

  it("database trigger prevents unbalanced posting and posted-ledger edits", () => {
    const owner = db.prepare("SELECT id FROM users WHERE username = 'owner@demo.local'").get();
    assert.throws(() => inTransaction(db, () => {
      db.prepare(`INSERT INTO transactions (id, kind, description, occurred_at, created_by, status, created_at)
        VALUES ('test-unbalanced', 'expense', 'Unbalanced test', '2026-08-01T00:00:00.000Z', ?, 'draft', '2026-08-01T00:00:00.000Z')`)
        .run(owner.id);
      const account = db.prepare("SELECT id FROM chart_accounts WHERE code = 'SYS-EXPENSE'").get();
      db.prepare(`INSERT INTO ledger_entries (transaction_id, account_id, debit_minor, credit_minor, currency)
        VALUES ('test-unbalanced', ?, 100, 0, 'USD')`).run(account.id);
      const equity = db.prepare("SELECT id FROM chart_accounts WHERE code = 'SYS-EQUITY'").get();
      db.prepare(`INSERT INTO ledger_entries (transaction_id, account_id, debit_minor, credit_minor, currency)
        VALUES ('test-unbalanced', ?, 0, 99, 'USD')`).run(equity.id);
      db.prepare("UPDATE transactions SET status = 'posted' WHERE id = 'test-unbalanced'").run();
    }), /LEDGER_UNBALANCED/);

    const posted = db.prepare("SELECT id FROM transactions WHERE status = 'posted' LIMIT 1").get();
    assert.throws(() => db.prepare("UPDATE transactions SET description = 'rewritten' WHERE id = ?").run(posted.id), /LEDGER_IMMUTABLE/);
    const auditEvent = db.prepare("SELECT id FROM audit_log LIMIT 1").get();
    assert.throws(() => db.prepare("UPDATE audit_log SET action = 'rewritten' WHERE id = ?").run(auditEvent.id), /AUDIT_IMMUTABLE/);
    assert.throws(() => db.prepare("DELETE FROM audit_log WHERE id = ?").run(auditEvent.id), /AUDIT_IMMUTABLE/);
  });

  it("restores a validated snapshot and rejects checksum tampering", async () => {
    const removableWallet = await request(app).post("/api/wallets")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ name: "Archived backup wallet", currency: "USD" });
    expect(removableWallet.status).toBe(201);
    const archivedWallet = await request(app).delete(`/api/wallets/${removableWallet.body.id}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(archivedWallet.status).toBe(200);
    const snapshotResponse = await request(app).get("/api/backup").set("Authorization", `Bearer ${ownerToken}`);
    expect(snapshotResponse.status).toBe(200);
    const snapshot = snapshotResponse.body;
    expect(snapshot.tables.debts.length).toBeGreaterThan(0);
    expect(snapshot.tables.bank_imports.length).toBeGreaterThan(0);
    expect(snapshot.tables.bank_reconciliation_lines.length).toBeGreaterThan(0);
    expect(snapshot.tables.investment_holdings.length).toBeGreaterThan(0);
    expect(snapshot.tables.investment_prices.length).toBeGreaterThan(0);
    expect(snapshot.tables.investment_sales.length).toBeGreaterThan(0);
    expect(snapshot.tables.tax_category_mappings.length).toBeGreaterThan(0);
    const categorizedSnapshotEntry = snapshot.tables.ledger_entries.find((entry) => entry.category === "gRoCeRiEs");
    expect(categorizedSnapshotEntry).toBeDefined();
    const tampered = structuredClone(snapshot);
    tampered.tables.wallets[0].name = "tampered";
    const badRestore = await request(app).post("/api/restore").set("Authorization", `Bearer ${ownerToken}`).send(tampered);
    expect(badRestore.status).toBe(400);
    expect(badRestore.body.error.code).toBe("BACKUP_CHECKSUM_MISMATCH");
    const unbalanced = structuredClone(snapshot);
    unbalanced.tables.ledger_entries[0].debit_minor -= 1;
    const payload = { format: unbalanced.format, createdAt: unbalanced.createdAt, tables: unbalanced.tables };
    unbalanced.checksum = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const invalidLedger = await request(app).post("/api/restore").set("Authorization", `Bearer ${ownerToken}`).send(unbalanced);
    expect(invalidLedger.status).toBe(400);
    expect(invalidLedger.body.error.code).toBe("BACKUP_UNBALANCED_LEDGER");

    const added = await request(app).post("/api/transactions/income")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ walletId: 1, amountMinor: 9876, description: "Remove on restore", occurredAt: "2026-08-05T12:00:00.000Z" });
    expect(added.status).toBe(201);
    const primaryWalletId = db.prepare("SELECT primary_wallet_id FROM workspaces WHERE id = 1").get().primary_wallet_id;
    const restore = await request(app).post("/api/restore").set("Authorization", `Bearer ${ownerToken}`).send(snapshot);
    expect(restore.status, JSON.stringify(restore.body)).toBe(200);
    expect(db.prepare("SELECT is_archived FROM wallets WHERE id = ?").get(removableWallet.body.id).is_archived).toBe(1);
    expect(db.prepare("SELECT primary_wallet_id FROM workspaces WHERE id = 1").get().primary_wallet_id)
      .toBe(primaryWalletId);
    const restoredCategory = db.prepare("SELECT category FROM ledger_entries WHERE id = ?").get(categorizedSnapshotEntry.id);
    expect(restoredCategory.category).toBe("gRoCeRiEs");
    const after = await request(app).get("/api/transactions?search=Remove%20on%20restore").set("Authorization", `Bearer ${ownerToken}`);
    expect(after.body.transactions).toHaveLength(0);
    const events = await request(app).get("/api/audit?limit=10").set("Authorization", `Bearer ${ownerToken}`);
    expect(events.body.events.some((event) => event.action === "backup_restored")).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS count FROM transaction_fx").get().count).toBeGreaterThan(0);
    expect(db.prepare("SELECT COUNT(*) AS count FROM recurring_runs").get().count).toBeGreaterThan(0);
    expect(db.prepare("SELECT COUNT(*) AS count FROM budget_envelopes").get().count).toBeGreaterThan(0);
    expect(db.prepare("SELECT COUNT(*) AS count FROM goal_movements").get().count).toBeGreaterThan(0);
    expect(db.prepare("SELECT COUNT(*) AS count FROM debts").get().count).toBe(snapshot.tables.debts.length);
    expect(db.prepare("SELECT COUNT(*) AS count FROM bank_imports").get().count).toBe(snapshot.tables.bank_imports.length);
    expect(db.prepare("SELECT COUNT(*) AS count FROM bank_reconciliation_lines").get().count)
      .toBe(snapshot.tables.bank_reconciliation_lines.length);
    expect(db.prepare("SELECT COUNT(*) AS count FROM investment_holdings").get().count)
      .toBe(snapshot.tables.investment_holdings.length);
    expect(db.prepare("SELECT COUNT(*) AS count FROM investment_sales").get().count)
      .toBe(snapshot.tables.investment_sales.length);
    expect(db.prepare("SELECT COUNT(*) AS count FROM tax_category_mappings").get().count)
      .toBe(snapshot.tables.tax_category_mappings.length);
  });
});

it("persists domain records and FX snapshots across database restarts", () => {
  const folder = mkdtempSync(join(tmpdir(), "finance-restart-"));
  const path = join(folder, "persistent.sqlite");
  let db;
  try {
    db = createDatabase(path);
    const user = db.prepare(`INSERT INTO users (username, password_hash, role, created_at)
      VALUES ('restart-owner', 'test-hash', 'owner', '2026-01-01T00:00:00.000Z')`).run();
    const actor = {
      id: Number(user.lastInsertRowid), username: "restart-owner", role: "owner",
      workspaceId: 1, onboardingCompleted: true
    };
    inTransaction(db, () => {
      const asset = Number(db.prepare("INSERT INTO chart_accounts (code, name, type, normal_balance) VALUES ('TEST-CASH', 'Test cash', 'asset', 'debit')").run().lastInsertRowid);
      const equity = Number(db.prepare("INSERT INTO chart_accounts (code, name, type, normal_balance) VALUES ('TEST-EQUITY', 'Test equity', 'equity', 'credit')").run().lastInsertRowid);
      db.prepare("INSERT INTO chart_accounts (code, name, type, normal_balance) VALUES ('TEST-INCOME', 'Test income', 'income', 'credit')").run();
      db.prepare("INSERT INTO chart_accounts (code, name, type, normal_balance) VALUES ('TEST-EXPENSE', 'Test expense', 'expense', 'debit')").run();
      db.prepare("INSERT INTO wallets (name, currency, ledger_account_id, created_at) VALUES ('Persistent', 'USD', ?, ?)").run(asset, new Date().toISOString());
      db.prepare(`INSERT INTO transactions (id, kind, description, occurred_at, status, created_at)
        VALUES ('persisted', 'opening', 'Persist me', '2026-01-01T00:00:00.000Z', 'draft', '2026-01-01T00:00:00.000Z')`).run();
      db.prepare("INSERT INTO ledger_entries (transaction_id, account_id, debit_minor, currency) VALUES ('persisted', ?, 500, 'USD')").run(asset);
      db.prepare("INSERT INTO ledger_entries (transaction_id, account_id, credit_minor, currency) VALUES ('persisted', ?, 500, 'USD')").run(equity);
      db.prepare("UPDATE transactions SET status = 'posted' WHERE id = 'persisted'").run();
    });
    const usdWallet = createWallet(db, actor, "Persistent FX USD", "USD");
    const eurWallet = createWallet(db, actor, "Persistent FX EUR", "EUR");
    addExchangeRate(db, actor, "USD", "EUR", "2026-01-01", "0.91");
    const fx = convertWalletBalance(db, actor, usdWallet, eurWallet, 500, "2026-01-05T12:00:00.000Z", "Persisted conversion");
    expect(fx.targetMinor).toBe(455);
    createRecurringRule(db, actor, {
      name: "Persisted schedule", kind: "expense", walletId: usdWallet, amountMinor: 100,
      description: "Scheduled item", frequency: "weekly", startDate: "2027-01-01", endDate: null
    });
    createEnvelope(db, actor, {
      name: "Persisted envelope", category: "Groceries", periodMonth: "2027-01", currency: "USD", limitMinor: 10000
    });
    const goalId = createSavingsGoal(db, actor, "Persisted goal", 10000, "USD", null);
    moveGoalFunds(db, actor, goalId, usdWallet, 300, "contribution");
    const debtId = createDebt(db, actor, {
      name: "Restarted loan", principalMinor: 10000, annualRateBps: 0,
      termMonths: 1, walletId: usdWallet, startDate: "2026-01-31"
    });
    const bankImport = importBankCsv(db, actor, usdWallet,
      "date,description,amount,currency\n2026-01-06,Restart statement,1.00,USD");
    const investment = buyInvestment(db, actor, {
      name: "Restart portfolio holding", symbol: "RPH", walletId: usdWallet, unitsMicros: 2000000,
      unitPriceMinor: 125, occurredAt: "2026-01-08T12:00:00.000Z"
    });
    mapTaxCategory(db, actor, "Groceries", "deductible_expense");
    db.prepare("INSERT INTO month_closures (year_month, closed_by, closed_at) VALUES (?, ?, ?)")
      .run("2026-01", actor.id, new Date().toISOString());
    const statementsBeforeRestart = getMonthlyFinancialStatements(db, "2026-01");
    const forecastInput = {
      horizonDays: 1, startDate: "2026-02-28", recurringIncomeBps: 10000,
      recurringExpenseBps: 10000, debtPaymentsBps: 10000, budgetSpendBps: 10000, goalFundingBps: 10000
    };
    const forecastBeforeRestart = projectCashFlow(db, forecastInput);
    db.close();
    db = null;
    db = createDatabase(path);
    expect(db.prepare("SELECT status FROM transactions WHERE id = 'persisted'").get().status).toBe("posted");
    expect(db.prepare("SELECT COUNT(*) AS count FROM ledger_entries WHERE transaction_id = 'persisted'").get().count).toBe(2);
    expect(db.prepare("SELECT target_minor FROM transaction_fx WHERE transaction_id = ?").get(fx.transactionId).target_minor).toBe(455);
    expect(db.prepare("SELECT COUNT(*) AS count FROM recurring_rules WHERE name = 'Persisted schedule'").get().count).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS count FROM budget_envelopes WHERE name = 'Persisted envelope'").get().count).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS count FROM debts WHERE id = ?").get(debtId).count).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS count FROM debt_installments WHERE debt_id = ?").get(debtId).count).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS count FROM bank_imports WHERE id = ?").get(bankImport.importId).count).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS count FROM bank_reconciliation_lines WHERE import_id = ?").get(bankImport.importId).count).toBe(1);
    expect(db.prepare("SELECT units_micros FROM investment_holdings WHERE id = ?").get(investment.id).units_micros).toBe(2000000);
    expect(db.prepare("SELECT bucket FROM tax_category_mappings WHERE category_key = 'groceries'").get().bucket)
      .toBe("deductible_expense");
    expect(db.prepare("SELECT COUNT(*) AS count FROM month_closures WHERE year_month = '2026-01'").get().count).toBe(1);
    expect(getMonthlyFinancialStatements(db, "2026-01")).toEqual(statementsBeforeRestart);
    expect(projectCashFlow(db, forecastInput)).toEqual(forecastBeforeRestart);
    expect(db.prepare("SELECT COUNT(*) AS count FROM goal_movements WHERE goal_id = ?").get(goalId).count).toBe(1);
    db.close();
    db = null;
  } finally {
    db?.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
