import express, { type ErrorRequestHandler, type NextFunction, type Request, type Response } from "express";
import { createHash, randomUUID } from "node:crypto";
import { z, ZodError } from "zod";
import { resolve } from "node:path";
import type { Database } from "./db/database.js";
import { inTransaction } from "./db/database.js";
import {
  allowRoles, authenticate, audit, createUser, hashPassword, login, sessionTokenFromRequest,
  type Actor, type Role
} from "./auth/auth.js";
import { AppError } from "./errors.js";
import { config } from "./config.js";
import {
  createExpense, createIncome, createSplitExpense, createTransfer, createWallet, createWorkspaceDefaultsInTransaction,
  archiveWallet, deleteTransaction, depositToWallet, ledgerRows,
  listTransactionSplits, listTransactions, listWallets
} from "./finance/ledger.js";
import { createBackup, restoreBackup } from "./finance/backup.js";
import { addExchangeRate, conversionSnapshot, convertWalletBalance, listExchangeRates } from "./finance/fx.js";
import {
  createRecurringRule, listRecurringRules, previewRecurringRule, runRecurringRules, setRecurringRuleStatus,
  updateRecurringRule
} from "./finance/recurring.js";
import { createEnvelope, listEnvelopeCategories, listEnvelopes, updateEnvelope } from "./finance/envelopes.js";
import { createSavingsGoal, goalMovements, listSavingsGoals, moveGoalFunds } from "./finance/goals.js";
import { getCurrencyInfo, listCurrencies } from "./finance/currency.js";
import { createDebt, listDebts, listDebtSchedule, payDebtInstallment } from "./finance/debts.js";
import {
  deleteBankImport, deleteBankReconciliationLine, findBankReconciliationMatches,
  importBankCsv, listBankImports, listBankReconciliationLines,
  markBankReconciliationTransfer, matchBankReconciliationLine
} from "./finance/bank-reconciliation.js";
import { projectCashFlow } from "./finance/forecast.js";
import { getMonthlyFinancialStatements } from "./finance/statements.js";
import { TAX_BUCKETS, listTaxCategoryMappings, mapTaxCategory, summarizeTaxCategories } from "./finance/taxes.js";
import {
  buyInvestment, listInvestmentSales, listInvestments, sellInvestment, updateInvestmentPrice
} from "./finance/investments.js";

type Handler = (req: Request, res: Response, next: NextFunction) => unknown | Promise<unknown>;
const route = (handler: Handler) => (req: Request, res: Response, next: NextFunction) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};
const roles = (...allowed: Role[]) => allowRoles(...allowed);
const actor = (req: Request): Actor => {
  if (!req.actor) throw new AppError(401, "AUTH_REQUIRED", "Authentication is required");
  return req.actor;
};
const currency = z.string().regex(/^[A-Z]{3}$/, "Currency must be a three-letter uppercase code");
const occurredAt = z.string().datetime({ offset: true });
const liveFxRateCache = new Map<string, { rate: number; expiresAt: number }>();
const liveFxRateTtlMs = 60 * 60 * 1000;

async function fetchLiveFxRate(fromCurrency: string, toCurrency: string): Promise<number> {
  getCurrencyInfo(fromCurrency);
  getCurrencyInfo(toCurrency);
  if (fromCurrency === toCurrency) throw new AppError(400, "FX_SAME_CURRENCY", "Choose two different currencies");
  const key = `${fromCurrency}:${toCurrency}`;
  const cached = liveFxRateCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.rate;
  if (cached) liveFxRateCache.delete(key);

  const file = `${fromCurrency.toLowerCase()}.json`;
  const urls = [
    `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/${file}`,
    `https://latest.currency-api.pages.dev/v1/currencies/${file}`
  ];
  let lastError: unknown;
  for (const url of urls) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error(`Rate provider returned HTTP ${response.status}`);
      const data: unknown = await response.json();
      if (!data || typeof data !== "object") throw new Error("Rate provider returned invalid data");
      const base = (data as Record<string, unknown>)[fromCurrency.toLowerCase()];
      if (!base || typeof base !== "object") throw new Error("Rate provider omitted the source currency");
      const rawRate = (base as Record<string, unknown>)[toCurrency.toLowerCase()];
      if (typeof rawRate !== "number" || !Number.isFinite(rawRate) || rawRate <= 0) {
        throw new Error("Rate provider omitted a valid target-currency rate");
      }
      const rate = Number(rawRate.toFixed(8));
      if (!Number.isFinite(rate) || rate <= 0 || rate > 10000) throw new Error("Rate is outside the supported range");
      liveFxRateCache.set(key, { rate, expiresAt: Date.now() + liveFxRateTtlMs });
      return rate;
    } catch (error) {
      lastError = error;
    }
  }
  const detail = lastError instanceof Error ? `: ${lastError.message}` : "";
  throw new AppError(502, "FX_RATE_UNAVAILABLE", `Live ${fromCurrency}/${toCurrency} rate is unavailable${detail}`);
}

function body<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new AppError(400, "VALIDATION_ERROR", parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "));
  return parsed.data;
}

export function createApp(db: Database) {
  const app = express();
  if (config.NODE_ENV === "production") app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    next();
  });
  app.use(express.json({ limit: "5mb" }));
  app.use(express.static(resolve(process.cwd(), "public"), { index: "index.html" }));

  app.get("/health", (_req, res) => res.json({ status: "ok" }));
  app.get("/api/currencies", (_req, res) => {
    res.json({ currencies: listCurrencies() });
  });
  app.post("/api/auth/login", route(async (req, res) => {
    const data = body(z.object({
      username: z.string().trim().min(1).max(100),
      password: z.string().min(1).max(200),
      rememberMe: z.boolean().default(false)
    }), req.body);
    const result = await login(db, data.username, data.password, config.SESSION_TTL_HOURS, data.rememberMe);
    const maxAge = data.rememberMe ? "; Max-Age=2592000" : "";
    const secure = config.NODE_ENV === "production" ? "; Secure" : "";
    res.setHeader("Set-Cookie", `finance_session=${result.token}; HttpOnly; SameSite=Strict; Path=/${maxAge}${secure}`);
    res.json(result);
  }));
  app.post("/api/auth/register", route(async (req, res) => {
    const data = body(z.object({
      email: z.string().trim().email().max(254),
      name: z.string().trim().min(1).max(100),
      password: z.string().min(8).max(200),
      rememberMe: z.boolean().default(true),
      primaryCurrency: currency.default("USD"),
      mainWalletName: z.string().trim().min(1).max(100).default("Main Wallet")
    }), req.body);
    const email = data.email.toLocaleLowerCase("en-US");
    const passwordHash = await hashPassword(data.password);
    const result = inTransaction(db, () => {
      const now = new Date().toISOString();
      const workspace = db.prepare("INSERT INTO workspaces (name, created_at, base_currency) VALUES (?, ?, ?)")
        .run(`${email.split("@")[0]}'s workspace`, now, data.primaryCurrency);
      const workspaceId = Number(workspace.lastInsertRowid);
      const user = db.prepare(`INSERT INTO users
        (username, email, full_name, password_hash, role, workspace_id, created_at, onboarding_completed)
        VALUES (?, ?, ?, ?, 'owner', ?, ?, 0)`).run(email, email, data.name, passwordHash, workspaceId, now);
      const userId = Number(user.lastInsertRowid);
      db.prepare("UPDATE workspaces SET owner_user_id = ? WHERE id = ?").run(userId, workspaceId);
      const newActor: Actor = {
        id: userId, username: email, name: data.name, role: "owner", workspaceId, onboardingCompleted: false
      };
      createWorkspaceDefaultsInTransaction(db, newActor, data.primaryCurrency, data.mainWalletName);
      audit(db, newActor, "user_registered", "user", String(userId), null, { email, name: data.name, workspaceId });
      return newActor;
    });
    const session = await login(db, email, data.password, config.SESSION_TTL_HOURS, data.rememberMe);
    const maxAge = data.rememberMe ? "; Max-Age=2592000" : "";
    const secure = config.NODE_ENV === "production" ? "; Secure" : "";
    res.setHeader("Set-Cookie", `finance_session=${session.token}; HttpOnly; SameSite=Strict; Path=/${maxAge}${secure}`);
    res.status(201).json({ ...session, actor: { ...session.actor, onboardingCompleted: result.onboardingCompleted } });
  }));
  app.use("/api", authenticate(db));

  app.get("/api/me", (req, res) => {
    const current = actor(req);
    const user = db.prepare(`SELECT id, full_name AS name, email, role, workspace_id, created_at, last_login_at,
      onboarding_completed FROM users WHERE id = ? AND workspace_id = ?`).get(current.id, current.workspaceId);
    res.json({ user });
  });
  app.post("/api/onboarding/complete", (req, res) => {
    const current = actor(req);
    inTransaction(db, () => {
      db.prepare("UPDATE users SET onboarding_completed = 1 WHERE id = ?").run(current.id);
      audit(db, current, "onboarding_completed", "user", String(current.id));
    });
    res.json({ onboardingCompleted: true });
  });
  app.get("/api/fx/rate", roles("owner", "member", "auditor"), route(async (req, res) => {
    const data = body(z.object({ from: currency, to: currency }), {
      from: typeof req.query.from === "string" ? req.query.from.toUpperCase() : "",
      to: typeof req.query.to === "string" ? req.query.to.toUpperCase() : ""
    });
    res.json({ rate: await fetchLiveFxRate(data.from, data.to) });
  }));
  app.post("/api/auth/logout", route((req, res) => {
    const current = actor(req);
    const token = sessionTokenFromRequest(req);
    inTransaction(db, () => {
      audit(db, current, "logout", "session");
      if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(createHash("sha256").update(token).digest("hex"));
    });
    const secure = config.NODE_ENV === "production" ? "; Secure" : "";
    res.setHeader("Set-Cookie", `finance_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
    res.status(204).end();
  }));

  app.get("/api/wallets", roles("owner", "member"), (req, res) => res.json({ wallets: listWallets(db, actor(req).workspaceId) }));
  app.delete("/api/wallets/:id", roles("owner", "member"), (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw new AppError(400, "VALIDATION_ERROR", "Wallet id must be a positive integer");
    archiveWallet(db, actor(req), id);
    res.json({ archived: true, id });
  });
  app.post("/api/wallets", roles("owner", "member"), (req, res) => {
    const data = body(z.object({ name: z.string().trim().min(1).max(100), currency }), req.body);
    const id = createWallet(db, actor(req), data.name, data.currency);
    res.status(201).json({ id });
  });
  app.get("/api/workspace/settings", roles("owner", "member"), (req, res) => {
    const workspaceId = actor(req).workspaceId;
    const settings = db.prepare(`SELECT id, name, base_currency AS baseCurrency,
      primary_wallet_id AS primaryWalletId FROM workspaces WHERE id = ?`).get(workspaceId);
    if (!settings) throw new AppError(404, "WORKSPACE_NOT_FOUND", "Workspace settings were not found");
    res.json({ settings });
  });
  app.patch("/api/workspace/settings", roles("owner"), (req, res) => {
    const data = body(z.object({
      baseCurrency: currency,
      primaryWalletId: z.number().int().positive(),
      primaryWalletName: z.string().trim().min(1).max(100)
    }), req.body);
    const current = actor(req);
    inTransaction(db, () => {
      const wallet = db.prepare(`SELECT id, name, ledger_account_id FROM wallets
        WHERE id = ? AND workspace_id = ? AND is_archived = 0`)
        .get(data.primaryWalletId, current.workspaceId) as
        | { id: number; name: string; ledger_account_id: number }
        | undefined;
      if (!wallet) throw new AppError(404, "WALLET_NOT_FOUND", "Primary wallet must belong to this workspace");
      const before = db.prepare(`SELECT base_currency AS baseCurrency,
        primary_wallet_id AS primaryWalletId FROM workspaces WHERE id = ?`).get(current.workspaceId);
      db.prepare(`UPDATE workspaces SET base_currency = ?, primary_wallet_id = ? WHERE id = ?`)
        .run(data.baseCurrency, data.primaryWalletId, current.workspaceId);
      db.prepare("UPDATE wallets SET name = ? WHERE id = ? AND workspace_id = ?")
        .run(data.primaryWalletName, data.primaryWalletId, current.workspaceId);
      db.prepare("UPDATE chart_accounts SET name = ? WHERE id = ? AND workspace_id = ?")
        .run(data.primaryWalletName, wallet.ledger_account_id, current.workspaceId);
      audit(db, current, "workspace_settings_updated", "workspace", String(current.workspaceId), before, {
        baseCurrency: data.baseCurrency,
        primaryWalletId: data.primaryWalletId,
        primaryWalletName: data.primaryWalletName
      });
    });
    res.json({ settings: {
      baseCurrency: data.baseCurrency,
      primaryWalletId: data.primaryWalletId,
      primaryWalletName: data.primaryWalletName
    } });
  });

  const operationalRoles = roles("owner", "member");
  const transactionMetadataSchema = z.object({
    description: z.string().trim().min(1).max(200),
    occurredAt
  });
  const transactionDetailsSchema = transactionMetadataSchema.extend({
    amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
  });
  const operationSchema = transactionDetailsSchema.extend({ walletId: z.number().int().positive() });
  const expenseSchema = operationSchema.extend({ category: z.string().trim().min(1).max(100) });
  const incomeSchema = operationSchema.extend({ category: z.string().trim().min(1).max(100).optional() });
  app.post("/api/transactions/income", operationalRoles, (req, res) => {
    const data = body(incomeSchema, req.body);
    res.status(201).json({
      id: createIncome(db, actor(req), data.walletId, data.amountMinor, data.description, data.occurredAt, data.category)
    });
  });
  app.post("/api/transactions/deposit", operationalRoles, (req, res) => {
    const data = body(operationSchema, req.body);
    res.status(201).json({
      id: depositToWallet(db, actor(req), data.walletId, data.amountMinor, data.description, data.occurredAt)
    });
  });
  app.post("/api/transactions/expense", operationalRoles, (req, res) => {
    const data = body(expenseSchema, req.body);
    res.status(201).json({
      id: createExpense(db, actor(req), data.walletId, data.amountMinor, data.category, data.description, data.occurredAt)
    });
  });
  app.post("/api/transactions/split", operationalRoles, (req, res) => {
    const data = body(transactionMetadataSchema.extend({
      walletId: z.number().int().positive(),
      splits: z.array(z.object({
        category: z.string().trim().min(1).max(100),
        amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
      })).min(2).max(20)
    }), req.body);
    res.status(201).json({
      id: createSplitExpense(db, actor(req), data.walletId, data.splits, data.description, data.occurredAt)
    });
  });
  app.post("/api/transactions/transfer", operationalRoles, (req, res) => {
    const data = body(transactionDetailsSchema.extend({
      fromWalletId: z.number().int().positive(),
      toWalletId: z.number().int().positive()
    }), req.body);
    res.status(201).json({ id: createTransfer(db, actor(req), data.fromWalletId, data.toWalletId, data.amountMinor, data.description, data.occurredAt) });
  });
  app.get("/api/transactions", roles("owner", "member"), (req, res) => {
    const search = typeof req.query.search === "string" ? req.query.search.slice(0, 100) : "";
    const kind = typeof req.query.kind === "string" && ["income", "expense", "transfer", "opening"].includes(req.query.kind) ? req.query.kind : "";
    res.json({ transactions: listTransactions(db, search, kind, actor(req).workspaceId) });
  });
  app.delete("/api/transactions/:id", operationalRoles, (req, res) => {
    const transactionId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    try {
      deleteTransaction(db, actor(req), transactionId);
      res.status(200).json({ deleted: true, id: transactionId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof AppError) {
        if (error.status >= 500) console.error(`DELETE /api/transactions/${transactionId} failed:`, error);
        res.status(error.status).json({ error: message });
        return;
      }
      console.error(`DELETE /api/transactions/${transactionId} failed:`, error);
      const status = /constraint failed|SQLITE_CONSTRAINT/i.test(message) ? 400 : 500;
      res.status(status).json({ error: message });
    }
  });
  app.get("/api/transactions/:id/splits", roles("owner", "member"), (req, res) => {
    const transactionId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    if (!transactionId) throw new AppError(400, "VALIDATION_ERROR", "Transaction id is required");
    res.json({ splits: listTransactionSplits(db, transactionId, actor(req).workspaceId) });
  });
  app.get("/api/transactions/:id/fx", roles("owner", "member", "auditor"), (req, res) => {
    const transactionId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    if (!transactionId) throw new AppError(400, "VALIDATION_ERROR", "Transaction id is required");
    const snapshot = conversionSnapshot(db, transactionId, actor(req).workspaceId);
    if (!snapshot) throw new AppError(404, "FX_SNAPSHOT_NOT_FOUND", "This transaction has no currency conversion snapshot");
    res.json({ conversion: snapshot });
  });

  app.get("/api/exchange-rates", roles("owner", "member", "auditor"), (req, res) => {
    const from = typeof req.query.from === "string" ? req.query.from.toUpperCase() : "";
    const to = typeof req.query.to === "string" ? req.query.to.toUpperCase() : "";
    res.json({ rates: listExchangeRates(db, from, to, actor(req).workspaceId) });
  });
  app.post("/api/exchange-rates", roles("owner"), (req, res) => {
    const data = body(z.object({
      fromCurrency: currency,
      toCurrency: currency,
      effectiveDate: z.string(),
      rate: z.string()
    }), req.body);
    res.status(201).json({ id: addExchangeRate(db, actor(req), data.fromCurrency, data.toCurrency, data.effectiveDate, data.rate) });
  });
  app.post("/api/transactions/convert", operationalRoles, (req, res) => {
    const data = body(transactionMetadataSchema.extend({
      sourceWalletId: z.number().int().positive(),
      targetWalletId: z.number().int().positive().optional(),
      targetCurrency: currency.optional(),
      rate: z.string().min(1).optional(),
      amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
    }).refine((value) => (value.targetWalletId !== undefined) !== (value.targetCurrency !== undefined), {
      message: "Provide exactly one destination wallet or currency"
    }), req.body);
    res.status(201).json(convertWalletBalance(
      db, actor(req), data.sourceWalletId, data.targetWalletId ?? null, data.amountMinor, data.occurredAt,
      data.description, data.targetCurrency, data.rate
    ));
  });

  const recurringFields = {
    name: z.string().trim().min(1).max(100),
    kind: z.enum(["income", "expense"]),
    walletId: z.number().int().positive(),
    amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    description: z.string().trim().min(1).max(200),
    frequency: z.enum(["daily", "weekly", "monthly"]),
    startDate: z.string(),
    endDate: z.string().nullable().default(null)
  };
  app.get("/api/recurring", roles("owner", "member", "auditor"), (req, res) => {
    const search = typeof req.query.search === "string" ? req.query.search.slice(0, 100) : "";
    const status = typeof req.query.status === "string" && ["active", "paused", "completed"].includes(req.query.status)
      ? req.query.status : "";
    res.json({ rules: listRecurringRules(db, search, status, actor(req).workspaceId) });
  });
  app.post("/api/recurring", operationalRoles, (req, res) => {
    const data = body(z.object(recurringFields), req.body);
    res.status(201).json({ id: createRecurringRule(db, actor(req), data) });
  });
  app.patch("/api/recurring/:id", operationalRoles, (req, res) => {
    const data = body(z.object({
      name: recurringFields.name.optional(),
      kind: recurringFields.kind.optional(),
      walletId: recurringFields.walletId.optional(),
      amountMinor: recurringFields.amountMinor.optional(),
      description: recurringFields.description.optional(),
      frequency: recurringFields.frequency.optional(),
      startDate: recurringFields.startDate.optional(),
      endDate: z.string().nullable().optional()
    }), req.body);
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    updateRecurringRule(db, actor(req), id, data);
    res.json({ updated: true });
  });
  app.post("/api/recurring/:id/pause", operationalRoles, (req, res) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    setRecurringRuleStatus(db, actor(req), id, "paused");
    res.json({ status: "paused" });
  });
  app.post("/api/recurring/:id/resume", operationalRoles, (req, res) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    setRecurringRuleStatus(db, actor(req), id, "active");
    res.json({ status: "active" });
  });
  app.get("/api/recurring/:id/preview", roles("owner", "member", "auditor"), (req, res) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const throughDate = typeof req.query.through === "string" ? req.query.through : new Date().toISOString().slice(0, 10);
    const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
    res.json({ dates: previewRecurringRule(db, id, throughDate, limit, actor(req).workspaceId) });
  });
  app.post("/api/recurring/run", operationalRoles, (req, res) => {
    const data = body(z.object({
      throughDate: z.string().optional(),
      limit: z.number().int().min(1).max(100).default(100)
    }), req.body ?? {});
    res.json(runRecurringRules(db, actor(req), data.throughDate ?? new Date().toISOString().slice(0, 10), data.limit));
  });
  app.post("/api/recurring/:id/run", operationalRoles, (req, res) => {
    const data = body(z.object({
      throughDate: z.string().optional(),
      limit: z.number().int().min(1).max(100).default(100)
    }), req.body ?? {});
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    res.json(runRecurringRules(db, actor(req), data.throughDate ?? new Date().toISOString().slice(0, 10), data.limit, id));
  });

  app.get("/api/ledger", roles("owner", "auditor"), (req, res) => res.json({ entries: ledgerRows(db, actor(req).workspaceId) }));
  app.get("/api/statements/monthly/:yearMonth", roles("owner", "member", "auditor"), (req, res) => {
    const yearMonth = Array.isArray(req.params.yearMonth) ? req.params.yearMonth[0] : req.params.yearMonth;
    res.json(getMonthlyFinancialStatements(db, yearMonth, actor(req).workspaceId));
  });
  app.get("/api/months", roles("owner", "member", "auditor"), (req, res) => {
    res.json({ closedMonths: db.prepare(`SELECT year_month AS yearMonth, closed_by AS closedBy, closed_at AS closedAt
      FROM month_closures WHERE workspace_id = ? ORDER BY year_month DESC`).all(actor(req).workspaceId) });
  });
  app.get("/api/statements/:walletId", roles("owner", "member", "auditor"), (req, res) => {
    const walletId = Number(req.params.walletId);
    if (!Number.isSafeInteger(walletId) || walletId < 1) throw new AppError(400, "VALIDATION_ERROR", "walletId must be a positive integer");
    const workspaceId = actor(req).workspaceId;
    const wallet = db.prepare("SELECT id, name, currency, ledger_account_id FROM wallets WHERE id = ? AND workspace_id = ?")
      .get(walletId, workspaceId) as
      | { id: number; name: string; currency: string; ledger_account_id: number }
      | undefined;
    if (!wallet) throw new AppError(404, "WALLET_NOT_FOUND", `Wallet ${walletId} was not found`);
    const entries = db.prepare(`SELECT t.id AS transaction_id, t.description, t.occurred_at, e.debit_minor, e.credit_minor, e.currency
      FROM ledger_entries e JOIN transactions t ON t.id = e.transaction_id AND t.workspace_id = e.workspace_id
      WHERE e.account_id = ? AND e.workspace_id = ? AND t.status = 'posted' AND t.workspace_id = ?
      ORDER BY t.occurred_at, t.id, e.id`).all(wallet.ledger_account_id, workspaceId, workspaceId);
    const balance = (entries as Array<{ debit_minor: number; credit_minor: number }>).reduce((sum, entry) => sum + entry.debit_minor - entry.credit_minor, 0);
    res.json({ wallet: { id: wallet.id, name: wallet.name, currency: wallet.currency }, balanceMinor: balance, entries });
  });
  app.get("/api/reconciliation", roles("owner", "auditor"), (req, res) => {
    const workspaceId = actor(req).workspaceId;
    const imbalances = db.prepare(`SELECT t.id, t.description, SUM(e.debit_minor) AS debit_minor,
      SUM(e.credit_minor) AS credit_minor FROM transactions t JOIN ledger_entries e ON e.transaction_id = t.id
        AND e.workspace_id = t.workspace_id
      WHERE t.status = 'posted' AND t.workspace_id = ? AND e.workspace_id = ? GROUP BY t.id
      HAVING SUM(e.debit_minor) != SUM(e.credit_minor) OR SUM(e.debit_minor) <= 0`).all(workspaceId, workspaceId);
    res.json({ balanced: imbalances.length === 0, imbalances });
  });

  app.get("/api/audit", roles("owner", "auditor"), (req, res) => {
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 200));
    res.json({ events: db.prepare(`SELECT id, actor_id, actor_username, actor_role, action, entity,
      entity_id, before_json, after_json, occurred_at FROM audit_log
      WHERE workspace_id = ? ORDER BY id DESC LIMIT ?`).all(actor(req).workspaceId, limit) });
  });

  app.post("/api/months/:yearMonth/close", roles("owner"), (req, res) => {
    const monthParam = req.params.yearMonth;
    const yearMonth = Array.isArray(monthParam) ? monthParam[0] : monthParam;
    if (typeof yearMonth !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth)) throw new AppError(400, "VALIDATION_ERROR", "Month must use YYYY-MM format");
    const workspaceId = actor(req).workspaceId;
    const statements = getMonthlyFinancialStatements(db, yearMonth, workspaceId);
    if (!statements.trialBalance.balanced) {
      throw new AppError(409, "PERIOD_UNBALANCED", "Cannot close a month with an unbalanced trial balance");
    }
    inTransaction(db, () => {
      if (db.prepare("SELECT 1 FROM month_closures WHERE year_month = ? AND workspace_id = ?").get(yearMonth, workspaceId)) {
        throw new AppError(409, "MONTH_ALREADY_CLOSED", `Accounting period ${yearMonth} is already closed`);
      }
      db.prepare("INSERT INTO month_closures (year_month, closed_by, closed_at, workspace_id) VALUES (?, ?, ?, ?)")
        .run(yearMonth, actor(req).id, new Date().toISOString(), workspaceId);
      audit(db, actor(req), "month_closed", "month", yearMonth, null, {
        yearMonth,
        trialBalanceTotals: statements.trialBalance.totals
      });
    });
    res.status(201).json({ yearMonth, closed: true });
  });
  app.post("/api/months/:yearMonth/reopen", roles("owner"), (req, res) => {
    const monthParam = req.params.yearMonth;
    const yearMonth = Array.isArray(monthParam) ? monthParam[0] : monthParam;
    if (typeof yearMonth !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth)) throw new AppError(400, "VALIDATION_ERROR", "Month must use YYYY-MM format");
    const data = body(z.object({ reason: z.string().trim().min(10).max(500) }), req.body ?? {});
    inTransaction(db, () => {
      const workspaceId = actor(req).workspaceId;
      const before = db.prepare("SELECT year_month, closed_by, closed_at FROM month_closures WHERE year_month = ? AND workspace_id = ?")
        .get(yearMonth, workspaceId);
      if (!before) throw new AppError(404, "PERIOD_NOT_CLOSED", `Accounting period ${yearMonth} is not closed`);
      db.prepare("DELETE FROM month_closures WHERE year_month = ? AND workspace_id = ?").run(yearMonth, workspaceId);
      audit(db, actor(req), "month_reopened", "month", yearMonth, before, { yearMonth, reason: data.reason });
    });
    res.json({ yearMonth, closed: false });
  });

  app.post("/api/users", roles("owner"), route(async (req, res) => {
    const data = body(z.object({
      username: z.string().trim().min(3).max(100).regex(/^[A-Za-z0-9._@-]+$/),
      name: z.string().trim().min(1).max(100).optional(),
      password: z.string().min(12).max(200),
      role: z.enum(["owner", "member", "auditor"])
    }), req.body);
    const id = await createUser(db, data.username, data.password, data.role, actor(req), data.name);
    res.status(201).json({ id, username: data.username, name: data.name ?? data.username.split("@")[0], role: data.role });
  }));
  app.get("/api/users", roles("owner"), (req, res) => {
    res.json({ users: db.prepare(`SELECT id, username, email, full_name AS name, role, created_at, last_login_at,
      onboarding_completed FROM users WHERE workspace_id = ? ORDER BY id`).all(actor(req).workspaceId) });
  });
  app.patch("/api/users/:id/role", roles("owner"), (req, res) => {
    const userId = Number(req.params.id);
    if (!Number.isSafeInteger(userId) || userId < 1) throw new AppError(400, "VALIDATION_ERROR", "User id must be a positive integer");
    const data = body(z.object({ role: z.enum(["owner", "member", "auditor"]) }), req.body);
    if (userId === actor(req).id) throw new AppError(409, "USER_SELF_ROLE_CHANGE", "You cannot change your own account role");
    inTransaction(db, () => {
      const before = db.prepare("SELECT id, username, role FROM users WHERE id = ? AND workspace_id = ?")
        .get(userId, actor(req).workspaceId) as
        | { id: number; username: string; role: Role }
        | undefined;
      if (!before) throw new AppError(404, "USER_NOT_FOUND", `User ${userId} was not found`);
      if (before.role === "owner" && data.role !== "owner") {
        const ownerCount = Number(db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'owner' AND workspace_id = ?")
          .get(actor(req).workspaceId)!.count);
        if (ownerCount <= 1) throw new AppError(409, "LAST_OWNER", "The last account owner cannot be demoted");
      }
      db.prepare("UPDATE users SET role = ? WHERE id = ? AND workspace_id = ?")
        .run(data.role, userId, actor(req).workspaceId);
      audit(db, actor(req), "user_role_changed", "user", String(userId), before, { ...before, role: data.role });
    });
    res.json({ id: userId, role: data.role });
  });

  app.get("/api/budgets", roles("owner", "member"), (req, res) => res.json({
    budgets: db.prepare("SELECT * FROM budgets WHERE workspace_id = ? ORDER BY year_month DESC, name")
      .all(actor(req).workspaceId)
  }));
  app.post("/api/budgets", operationalRoles, (req, res) => {
    const data = body(z.object({
      name: z.string().trim().min(1).max(100), category: z.string().trim().min(1).max(100),
      amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), currency,
      yearMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    }), req.body);
    const id = randomUUID();
    inTransaction(db, () => {
      db.prepare(`INSERT INTO budgets
        (id, name, category, amount_minor, currency, year_month, created_by, created_at, workspace_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, data.name, data.category, data.amountMinor, data.currency, data.yearMonth, actor(req).id, new Date().toISOString(), actor(req).workspaceId);
      audit(db, actor(req), "budget_created", "budget", id, null, data);
    });
    res.status(201).json({ id });
  });
  app.get("/api/budget-envelopes", roles("owner", "member", "auditor"), (req, res) => {
    const search = typeof req.query.search === "string" ? req.query.search.slice(0, 100) : "";
    const period = typeof req.query.period === "string" ? req.query.period : "";
    const selectedCurrency = typeof req.query.currency === "string" ? req.query.currency.toUpperCase() : "";
    res.json({ envelopes: listEnvelopes(db, search, period, selectedCurrency, actor(req).workspaceId) });
  });
  app.get("/api/budget-envelope-categories", roles("owner", "member", "auditor"), (req, res) => {
    res.json({ categories: listEnvelopeCategories(db, actor(req).workspaceId) });
  });
  app.post("/api/budget-envelopes", operationalRoles, (req, res) => {
    const data = body(z.object({
      name: z.string().trim().min(1).max(100),
      category: z.string().trim().min(1).max(100),
      periodMonth: z.string(),
      currency,
      limitMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
    }), req.body);
    res.status(201).json({ id: createEnvelope(db, actor(req), data) });
  });
  app.patch("/api/budget-envelopes/:id", operationalRoles, (req, res) => {
    const data = body(z.object({
      name: z.string().trim().min(1).max(100).optional(),
      category: z.string().trim().min(1).max(100).optional(),
      periodMonth: z.string().optional(),
      currency: currency.optional(),
      limitMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()
    }), req.body);
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    updateEnvelope(db, actor(req), id, data);
    res.json({ updated: true });
  });

  app.get("/api/goals", roles("owner", "member", "auditor"), (req, res) => {
    const search = typeof req.query.search === "string" ? req.query.search.slice(0, 100) : "";
    const status = typeof req.query.status === "string" && ["completed", "in_progress"].includes(req.query.status)
      ? req.query.status : "";
    res.json({ goals: listSavingsGoals(db, search, status, actor(req).workspaceId) });
  });
  app.post("/api/goals", operationalRoles, (req, res) => {
    const data = body(z.object({
      name: z.string().trim().min(1).max(100), targetMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      currency, targetDate: z.string().date().nullable().optional()
    }), req.body);
    const id = createSavingsGoal(db, actor(req), data.name, data.targetMinor, data.currency, data.targetDate ?? null);
    res.status(201).json({ id });
  });
  app.get("/api/goals/:id/movements", roles("owner", "member", "auditor"), (req, res) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    res.json({ movements: goalMovements(db, id, actor(req).workspaceId) });
  });
  app.post("/api/goals/:id/contributions", operationalRoles, (req, res) => {
    const data = body(z.object({
      walletId: z.number().int().positive(),
      amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
    }), req.body);
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    res.status(201).json({ transactionId: moveGoalFunds(db, actor(req), id, data.walletId, data.amountMinor, "contribution") });
  });
  app.post("/api/goals/:id/withdrawals", operationalRoles, (req, res) => {
    const data = body(z.object({
      walletId: z.number().int().positive(),
      amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
    }), req.body);
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    res.status(201).json({ transactionId: moveGoalFunds(db, actor(req), id, data.walletId, data.amountMinor, "withdrawal") });
  });

  app.get("/api/debts", roles("owner", "member", "auditor"), (req, res) => {
    const search = typeof req.query.search === "string" ? req.query.search.slice(0, 100) : "";
    res.json({ debts: listDebts(db, search, actor(req).workspaceId) });
  });
  app.get("/api/debts/:id/schedule", roles("owner", "member", "auditor"), (req, res) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    res.json({ installments: listDebtSchedule(db, id, actor(req).workspaceId) });
  });
  app.post("/api/debts", operationalRoles, (req, res) => {
    const data = body(z.object({
      name: z.string().trim().min(1).max(100),
      principalMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      annualRateBps: z.number().int().min(0).max(100000),
      termMonths: z.number().int().min(1).max(600),
      walletId: z.number().int().positive(),
      startDate: z.string().date()
    }), req.body);
    res.status(201).json({ id: createDebt(db, actor(req), data) });
  });
  app.post("/api/debts/:id/installments/:number/pay", operationalRoles, (req, res) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const installmentNumber = Number(Array.isArray(req.params.number) ? req.params.number[0] : req.params.number);
    res.status(201).json({ transactionId: payDebtInstallment(db, actor(req), id, installmentNumber) });
  });

  app.get("/api/investments", roles("owner", "member", "auditor"), (req, res) => {
    const asOfDate = typeof req.query.asOf === "string" ? req.query.asOf : new Date().toISOString().slice(0, 10);
    res.json({ investments: listInvestments(db, asOfDate, actor(req).workspaceId) });
  });
  app.post("/api/investments", operationalRoles, (req, res) => {
    const data = body(z.object({
      name: z.string().trim().min(1).max(100),
      symbol: z.string().trim().min(1).max(12),
      walletId: z.number().int().positive(),
      unitsMicros: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      unitPriceMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      occurredAt
    }), req.body);
    res.status(201).json(buyInvestment(db, actor(req), data));
  });
  app.post("/api/investments/:id/prices", operationalRoles, (req, res) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const data = body(z.object({
      priceMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      effectiveDate: z.string().date()
    }), req.body);
    const snapshot = updateInvestmentPrice(db, actor(req), id, data.priceMinor, data.effectiveDate);
    res.status(201).json({ updated: true, effectiveDate: snapshot.effectiveDate });
  });
  app.post("/api/investments/:id/sales", operationalRoles, (req, res) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const data = body(z.object({
      unitsMicros: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      unitPriceMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      occurredAt
    }), req.body);
    res.status(201).json(sellInvestment(db, actor(req), id, data.unitsMicros, data.unitPriceMinor, data.occurredAt));
  });
  app.get("/api/investments/:id/sales", roles("owner", "member", "auditor"), (req, res) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    res.json({ sales: listInvestmentSales(db, id, actor(req).workspaceId) });
  });
  app.get("/api/tax-categories", roles("owner", "member", "auditor"), (req, res) => {
    res.json({ mappings: listTaxCategoryMappings(db, actor(req).workspaceId) });
  });
  app.put("/api/tax-categories", roles("owner"), (req, res) => {
    const data = body(z.object({
      category: z.string().trim().min(1).max(100),
      bucket: z.enum(TAX_BUCKETS)
    }), req.body);
    mapTaxCategory(db, actor(req), data.category, data.bucket);
    res.json({ category: data.category, bucket: data.bucket });
  });
  app.get("/api/tax-summary/:yearMonth", roles("owner", "member", "auditor"), (req, res) => {
    const yearMonth = Array.isArray(req.params.yearMonth) ? req.params.yearMonth[0] : req.params.yearMonth;
    res.json(summarizeTaxCategories(db, yearMonth, actor(req).workspaceId));
  });

  app.get("/api/bank-reconciliation/imports", roles("owner", "member", "auditor"), (req, res) => {
    res.json({ imports: listBankImports(db, actor(req).workspaceId) });
  });
  app.get("/api/bank-reconciliation/lines", roles("owner", "member", "auditor"), (req, res) => {
    const search = typeof req.query.search === "string" ? req.query.search.slice(0, 100) : "";
    const statuses = ["unmatched", "matched", "transfer", "duplicate"];
    if (typeof req.query.status === "string" && req.query.status !== "" && !statuses.includes(req.query.status)) {
      throw new AppError(400, "VALIDATION_ERROR", "status must be unmatched, matched, transfer, or duplicate");
    }
    const status = typeof req.query.status === "string" ? req.query.status : "";
    const walletId = req.query.walletId === undefined ? undefined : Number(req.query.walletId);
    if (walletId !== undefined && (!Number.isSafeInteger(walletId) || walletId < 1)) {
      throw new AppError(400, "VALIDATION_ERROR", "walletId must be a positive integer");
    }
    res.json({ lines: listBankReconciliationLines(db, search, status, walletId, actor(req).workspaceId) });
  });
  app.get("/api/bank-reconciliation/lines/:id/matches", roles("owner", "member", "auditor"), (req, res) => {
    const id = Number(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw new AppError(400, "VALIDATION_ERROR", "Line id must be a positive integer");
    const timeZone = req.query.timeZone === undefined
      ? "UTC"
      : typeof req.query.timeZone === "string" ? req.query.timeZone : "";
    res.json({ matches: findBankReconciliationMatches(db, id, timeZone, actor(req).workspaceId) });
  });
  app.post("/api/bank-reconciliation/imports", operationalRoles, (req, res) => {
    const data = body(z.object({
      walletId: z.number().int().positive(),
      csv: z.string().min(1).max(1_000_000)
    }), req.body);
    res.status(201).json(importBankCsv(db, actor(req), data.walletId, data.csv));
  });
  app.delete("/api/bank-reconciliation/imports/:id", operationalRoles, (req, res) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    deleteBankImport(db, actor(req), id);
    res.status(204).end();
  });
  app.delete("/api/bank-reconciliation/lines/:id", operationalRoles, (req, res) => {
    const id = Number(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id);
    deleteBankReconciliationLine(db, actor(req), id);
    res.status(204).end();
  });
  app.post("/api/bank-reconciliation/lines/:id/match", operationalRoles, (req, res) => {
    const id = Number(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id);
    const data = body(z.object({
      entryId: z.number().int().positive().optional(),
      timeZone: z.string().max(100).optional()
    }), req.body ?? {});
    res.json({ matchedEntryId: matchBankReconciliationLine(db, actor(req), id, data.entryId, data.timeZone ?? "UTC") });
  });
  app.post("/api/bank-reconciliation/lines/:id/transfer", operationalRoles, (req, res) => {
    const id = Number(Array.isArray(req.params.id) ? req.params.id[0] : req.params.id);
    markBankReconciliationTransfer(db, actor(req), id);
    res.json({ status: "transfer" });
  });

  app.get("/api/forecasts/cash-flow", roles("owner", "member", "auditor"), (req, res) => {
    const data = body(z.object({
      horizonDays: z.coerce.number().int().min(1).max(365).default(90),
      startDate: z.string().date().optional(),
      recurringIncomeBps: z.coerce.number().int().min(0).max(20000).default(10000),
      recurringExpenseBps: z.coerce.number().int().min(0).max(20000).default(10000),
      debtPaymentsBps: z.coerce.number().int().min(0).max(20000).default(10000),
      budgetSpendBps: z.coerce.number().int().min(0).max(20000).default(10000),
      goalFundingBps: z.coerce.number().int().min(0).max(20000).default(10000)
    }), req.query);
    res.json(projectCashFlow(db, data, actor(req).workspaceId));
  });

  app.get("/api/backup", roles("owner"), (req, res) => {
    inTransaction(db, () => audit(db, actor(req), "backup_created", "snapshot"));
    if (actor(req).workspaceId !== 1) throw new AppError(403, "BACKUP_WORKSPACE_UNSUPPORTED", "Workspace-specific backups are not available");
    res.json(createBackup(db));
  });
  app.post("/api/restore", roles("owner"), (req, res) => {
    if (actor(req).workspaceId !== 1) throw new AppError(403, "RESTORE_WORKSPACE_UNSUPPORTED", "Workspace-specific restore is not available");
    restoreBackup(db, actor(req), req.body);
    res.json({ restored: true });
  });

  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error instanceof AppError) {
      res.status(error.status).json({ error: { code: error.code, message: error.message } });
      return;
    }
    if (error instanceof ZodError) {
      res.status(400).json({ error: { code: "VALIDATION_ERROR", message: error.issues.map((issue) => issue.message).join("; ") } });
      return;
    }
    if (error instanceof SyntaxError && "type" in error && error.type === "entity.parse.failed") {
      res.status(400).json({ error: { code: "INVALID_JSON", message: "Request body must contain valid JSON" } });
      return;
    }
    const message = error instanceof Error ? error.message : "Unexpected server error";
    if (message.includes("LEDGER_UNBALANCED")) {
      res.status(400).json({ error: { code: "LEDGER_UNBALANCED", message: "Every transaction must have equal total debits and credits" } });
      return;
    }
    if (message.includes("UNIQUE constraint failed: users.username")) {
      res.status(409).json({ error: { code: "USER_ALREADY_EXISTS", message: "Username is already in use" } });
      return;
    }
    if (message.includes("UNIQUE constraint failed: month_closures.year_month")) {
      res.status(409).json({ error: { code: "PERIOD_ALREADY_CLOSED", message: "Accounting period is already closed" } });
      return;
    }
    if (message.includes("UNIQUE constraint failed: exchange_rates.from_currency")) {
      res.status(409).json({ error: { code: "FX_RATE_ALREADY_EXISTS", message: "A rate already exists for this currency pair and effective date" } });
      return;
    }
    if (message.includes("UNIQUE constraint failed: budget_envelopes.")) {
      res.status(409).json({ error: { code: "ENVELOPE_ALREADY_EXISTS", message: "An envelope already exists for this category, month, and currency" } });
      return;
    }
    console.error(error);
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "An unexpected server error occurred" } });
  };
  app.use(errors);
  return app;
}
