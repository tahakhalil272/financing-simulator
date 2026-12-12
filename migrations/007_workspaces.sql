CREATE TABLE workspaces (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  owner_user_id INTEGER,
  created_at TEXT NOT NULL
);

INSERT INTO workspaces (id, name, created_at)
VALUES (1, 'Demo household', '2025-01-01T00:00:00.000Z');

ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT '';
UPDATE users SET email = username;
CREATE UNIQUE INDEX users_email_unique_idx ON users(email);
ALTER TABLE users ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN last_login_at TEXT;
ALTER TABLE users ADD COLUMN onboarding_completed INTEGER NOT NULL DEFAULT 1
  CHECK (onboarding_completed IN (0, 1));
UPDATE users SET onboarding_completed = 1;
UPDATE users SET onboarding_completed = 0
WHERE username NOT IN ('owner@demo.local', 'member@demo.local', 'auditor@demo.local');
INSERT INTO workspaces (name, owner_user_id, created_at)
SELECT username || '''s workspace', id, created_at FROM users
WHERE username NOT IN ('owner@demo.local', 'member@demo.local', 'auditor@demo.local');
UPDATE users SET workspace_id = (
  SELECT w.id FROM workspaces w WHERE w.owner_user_id = users.id
) WHERE username NOT IN ('owner@demo.local', 'member@demo.local', 'auditor@demo.local');
UPDATE workspaces SET owner_user_id = (
  SELECT id FROM users WHERE username = 'owner@demo.local'
) WHERE id = 1;

ALTER TABLE sessions ADD COLUMN remember_me INTEGER NOT NULL DEFAULT 0 CHECK (remember_me IN (0, 1));

ALTER TABLE chart_accounts ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE wallets ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE transactions ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE ledger_entries ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE audit_log ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE budgets ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE goals ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE exchange_rates ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE recurring_rules ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE recurring_runs ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE goal_accounts ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE goal_movements ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE debts ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE debt_installments ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE bank_imports ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE bank_reconciliation_lines ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE investment_holdings ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE investment_prices ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE investment_sales ADD COLUMN workspace_id INTEGER NOT NULL DEFAULT 1;

CREATE INDEX wallets_workspace_idx ON wallets(workspace_id, id);
CREATE INDEX chart_accounts_workspace_idx ON chart_accounts(workspace_id, type, code);
CREATE INDEX transactions_workspace_idx ON transactions(workspace_id, occurred_at);
CREATE INDEX ledger_entries_workspace_idx ON ledger_entries(workspace_id, transaction_id);
CREATE INDEX audit_log_workspace_idx ON audit_log(workspace_id, id);
CREATE INDEX recurring_rules_workspace_idx ON recurring_rules(workspace_id, status, next_run_date);
CREATE INDEX debts_workspace_idx ON debts(workspace_id, start_date);
CREATE INDEX investment_holdings_workspace_idx ON investment_holdings(workspace_id, symbol);

CREATE TABLE month_closures_workspace (
  workspace_id INTEGER NOT NULL DEFAULT 1,
  year_month TEXT NOT NULL CHECK (year_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]' AND substr(year_month, 6, 2) BETWEEN '01' AND '12'),
  closed_by INTEGER NOT NULL REFERENCES users(id),
  closed_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, year_month)
);
INSERT INTO month_closures_workspace (workspace_id, year_month, closed_by, closed_at)
SELECT 1, year_month, closed_by, closed_at FROM month_closures;
DROP TABLE month_closures;
ALTER TABLE month_closures_workspace RENAME TO month_closures;

CREATE TABLE budget_envelopes_workspace (
  id TEXT PRIMARY KEY,
  workspace_id INTEGER NOT NULL DEFAULT 1,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  period_month TEXT NOT NULL CHECK (period_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]' AND substr(period_month, 6, 2) BETWEEN '01' AND '12'),
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  limit_minor INTEGER NOT NULL CHECK (typeof(limit_minor) = 'integer' AND limit_minor > 0),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, category COLLATE NOCASE, period_month, currency)
);
INSERT INTO budget_envelopes_workspace
  (id, workspace_id, name, category, period_month, currency, limit_minor, created_by, created_at, updated_at)
SELECT id, 1, name, category, period_month, currency, limit_minor, created_by, created_at, updated_at FROM budget_envelopes;
DROP TABLE budget_envelopes;
ALTER TABLE budget_envelopes_workspace RENAME TO budget_envelopes;
CREATE INDEX budget_envelopes_workspace_period_idx ON budget_envelopes(workspace_id, period_month, category);

CREATE TABLE tax_category_mappings_workspace (
  category_key TEXT NOT NULL,
  workspace_id INTEGER NOT NULL DEFAULT 1,
  category TEXT NOT NULL CHECK (length(trim(category)) BETWEEN 1 AND 100),
  bucket TEXT NOT NULL CHECK (bucket IN ('deductible_expense', 'non_deductible_expense', 'taxable_income', 'tax_exempt_income')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, category_key)
);
INSERT INTO tax_category_mappings_workspace (category_key, workspace_id, category, bucket, created_by, updated_at)
SELECT category_key, 1, category, bucket, created_by, updated_at FROM tax_category_mappings;
DROP TABLE tax_category_mappings;
ALTER TABLE tax_category_mappings_workspace RENAME TO tax_category_mappings;
