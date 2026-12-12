CREATE TABLE exchange_rates (
  id INTEGER PRIMARY KEY,
  from_currency TEXT NOT NULL CHECK (from_currency GLOB '[A-Z][A-Z][A-Z]'),
  to_currency TEXT NOT NULL CHECK (to_currency GLOB '[A-Z][A-Z][A-Z]'),
  effective_date TEXT NOT NULL CHECK (
    effective_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date(effective_date, '+0 days') = effective_date
  ),
  rate_scaled INTEGER NOT NULL CHECK (typeof(rate_scaled) = 'integer' AND rate_scaled > 0 AND rate_scaled <= 1000000000000),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  CHECK (from_currency != to_currency),
  UNIQUE (from_currency, to_currency, effective_date)
);

CREATE TRIGGER exchange_rates_no_update
BEFORE UPDATE ON exchange_rates BEGIN
  SELECT RAISE(ABORT, 'EXCHANGE_RATE_IMMUTABLE');
END;

CREATE TRIGGER exchange_rates_no_delete
BEFORE DELETE ON exchange_rates BEGIN
  SELECT RAISE(ABORT, 'EXCHANGE_RATE_IMMUTABLE');
END;

CREATE TABLE transaction_fx (
  transaction_id TEXT PRIMARY KEY REFERENCES transactions(id),
  exchange_rate_id INTEGER NOT NULL REFERENCES exchange_rates(id),
  source_wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  target_wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  from_currency TEXT NOT NULL CHECK (from_currency GLOB '[A-Z][A-Z][A-Z]'),
  to_currency TEXT NOT NULL CHECK (to_currency GLOB '[A-Z][A-Z][A-Z]'),
  source_minor INTEGER NOT NULL CHECK (typeof(source_minor) = 'integer' AND source_minor > 0),
  target_minor INTEGER NOT NULL CHECK (typeof(target_minor) = 'integer' AND target_minor > 0),
  rate_scaled INTEGER NOT NULL CHECK (typeof(rate_scaled) = 'integer' AND rate_scaled > 0),
  rate_scale INTEGER NOT NULL DEFAULT 100000000 CHECK (rate_scale = 100000000),
  effective_date TEXT NOT NULL,
  rounding_rule TEXT NOT NULL CHECK (rounding_rule = 'half_up')
);

CREATE TRIGGER transaction_fx_validate_snapshot
BEFORE INSERT ON transaction_fx
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM exchange_rates r JOIN transactions t ON t.id = NEW.transaction_id
      WHERE r.id = NEW.exchange_rate_id AND r.from_currency = NEW.from_currency
        AND r.to_currency = NEW.to_currency AND r.rate_scaled = NEW.rate_scaled
        AND r.effective_date = NEW.effective_date AND r.effective_date <= substr(t.occurred_at, 1, 10)
        AND (t.status = 'draft' OR EXISTS (SELECT 1 FROM restore_context WHERE id = 1))
        AND t.kind = 'transfer'
    ) THEN RAISE(ABORT, 'FX_RATE_SNAPSHOT_MISMATCH')
    WHEN NOT EXISTS (
      SELECT 1 FROM wallets s JOIN wallets d
      WHERE s.id = NEW.source_wallet_id AND d.id = NEW.target_wallet_id
        AND s.currency = NEW.from_currency AND d.currency = NEW.to_currency
        AND s.id != d.id
    ) THEN RAISE(ABORT, 'FX_WALLET_MISMATCH')
    WHEN (SELECT COUNT(*) FROM ledger_entries WHERE transaction_id = NEW.transaction_id AND currency = NEW.from_currency) != 2
      OR (SELECT COALESCE(SUM(debit_minor), 0) FROM ledger_entries WHERE transaction_id = NEW.transaction_id AND currency = NEW.from_currency) != NEW.source_minor
      OR (SELECT COALESCE(SUM(credit_minor), 0) FROM ledger_entries WHERE transaction_id = NEW.transaction_id AND currency = NEW.from_currency) != NEW.source_minor
      THEN RAISE(ABORT, 'FX_LEDGER_MISMATCH')
    WHEN (SELECT COUNT(*) FROM ledger_entries WHERE transaction_id = NEW.transaction_id AND currency = NEW.to_currency) != 2
      OR (SELECT COALESCE(SUM(debit_minor), 0) FROM ledger_entries WHERE transaction_id = NEW.transaction_id AND currency = NEW.to_currency) != NEW.target_minor
      OR (SELECT COALESCE(SUM(credit_minor), 0) FROM ledger_entries WHERE transaction_id = NEW.transaction_id AND currency = NEW.to_currency) != NEW.target_minor
      THEN RAISE(ABORT, 'FX_LEDGER_MISMATCH')
    WHEN NOT EXISTS (
      SELECT 1 FROM wallets w JOIN ledger_entries e ON e.transaction_id = NEW.transaction_id
        AND e.account_id = w.ledger_account_id
      WHERE w.id = NEW.source_wallet_id AND e.currency = NEW.from_currency
        AND e.credit_minor = NEW.source_minor
    ) THEN RAISE(ABORT, 'FX_SOURCE_WALLET_ENTRY_MISSING')
    WHEN NOT EXISTS (
      SELECT 1 FROM wallets w JOIN ledger_entries e ON e.transaction_id = NEW.transaction_id
        AND e.account_id = w.ledger_account_id
      WHERE w.id = NEW.target_wallet_id AND e.currency = NEW.to_currency
        AND e.debit_minor = NEW.target_minor
    ) THEN RAISE(ABORT, 'FX_TARGET_WALLET_ENTRY_MISSING')
  END;
END;

CREATE TRIGGER transaction_fx_no_update
BEFORE UPDATE ON transaction_fx BEGIN
  SELECT RAISE(ABORT, 'LEDGER_IMMUTABLE');
END;

CREATE TRIGGER transaction_fx_no_delete
BEFORE DELETE ON transaction_fx
WHEN NOT EXISTS (SELECT 1 FROM restore_context WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'LEDGER_IMMUTABLE');
END;

DROP TRIGGER posted_transaction_must_balance;
CREATE TRIGGER posted_transaction_must_balance
BEFORE UPDATE OF status ON transactions
WHEN NEW.status = 'posted' AND OLD.status != 'posted'
BEGIN
  SELECT CASE
    WHEN (SELECT COUNT(*) FROM ledger_entries WHERE transaction_id = NEW.id) < 2
      THEN RAISE(ABORT, 'LEDGER_INVALID_ENTRY_COUNT')
    WHEN (SELECT COALESCE(SUM(debit_minor), 0) FROM ledger_entries WHERE transaction_id = NEW.id) <= 0
      THEN RAISE(ABORT, 'LEDGER_INVALID_AMOUNT')
    WHEN (SELECT COALESCE(SUM(debit_minor), 0) FROM ledger_entries WHERE transaction_id = NEW.id)
       != (SELECT COALESCE(SUM(credit_minor), 0) FROM ledger_entries WHERE transaction_id = NEW.id)
      THEN RAISE(ABORT, 'LEDGER_UNBALANCED')
    WHEN (SELECT COUNT(DISTINCT currency) FROM ledger_entries WHERE transaction_id = NEW.id) NOT BETWEEN 1 AND 2
      THEN RAISE(ABORT, 'LEDGER_CURRENCY_MISMATCH')
    WHEN (SELECT COUNT(DISTINCT currency) FROM ledger_entries WHERE transaction_id = NEW.id) = 2
      AND NOT EXISTS (SELECT 1 FROM transaction_fx WHERE transaction_id = NEW.id)
      THEN RAISE(ABORT, 'LEDGER_FX_SNAPSHOT_REQUIRED')
  END;
END;

CREATE TABLE recurring_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('income', 'expense')),
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer' AND amount_minor > 0),
  description TEXT NOT NULL,
  frequency TEXT NOT NULL CHECK (frequency IN ('daily', 'weekly', 'monthly')),
  start_date TEXT NOT NULL CHECK (date(start_date, '+0 days') = start_date),
  end_date TEXT CHECK (end_date IS NULL OR date(end_date, '+0 days') = end_date),
  next_run_date TEXT NOT NULL CHECK (date(next_run_date, '+0 days') = next_run_date),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX recurring_rules_due_idx ON recurring_rules(status, next_run_date);

CREATE TABLE recurring_runs (
  id INTEGER PRIMARY KEY,
  rule_id TEXT NOT NULL REFERENCES recurring_rules(id),
  occurrence_date TEXT NOT NULL CHECK (date(occurrence_date, '+0 days') = occurrence_date),
  transaction_id TEXT NOT NULL UNIQUE REFERENCES transactions(id),
  created_at TEXT NOT NULL,
  UNIQUE (rule_id, occurrence_date)
);

CREATE TABLE budget_envelopes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  period_month TEXT NOT NULL CHECK (period_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]' AND substr(period_month, 6, 2) BETWEEN '01' AND '12'),
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  limit_minor INTEGER NOT NULL CHECK (typeof(limit_minor) = 'integer' AND limit_minor > 0),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (category COLLATE NOCASE, period_month, currency)
);

CREATE TABLE goal_accounts (
  goal_id TEXT PRIMARY KEY REFERENCES goals(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL UNIQUE REFERENCES chart_accounts(id)
);

INSERT OR IGNORE INTO chart_accounts (code, name, type, normal_balance)
SELECT 'GOAL-' || lower(hex(substr(id, 1, 16))), 'Savings goal: ' || name, 'asset', 'debit' FROM goals;

INSERT OR IGNORE INTO goal_accounts (goal_id, account_id)
SELECT g.id, a.id FROM goals g
JOIN chart_accounts a ON a.code = 'GOAL-' || lower(hex(substr(g.id, 1, 16)));

CREATE TABLE goal_movements (
  id INTEGER PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  transaction_id TEXT NOT NULL UNIQUE REFERENCES transactions(id),
  kind TEXT NOT NULL CHECK (kind IN ('contribution', 'withdrawal')),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer' AND amount_minor > 0),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE INDEX goal_movements_goal_idx ON goal_movements(goal_id, created_at);

CREATE TRIGGER recurring_runs_no_update
BEFORE UPDATE ON recurring_runs BEGIN
  SELECT RAISE(ABORT, 'RECURRING_RUN_IMMUTABLE');
END;

CREATE TRIGGER recurring_runs_no_delete
BEFORE DELETE ON recurring_runs
WHEN NOT EXISTS (SELECT 1 FROM restore_context WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'RECURRING_RUN_IMMUTABLE');
END;

CREATE TRIGGER goal_movements_no_update
BEFORE UPDATE ON goal_movements BEGIN
  SELECT RAISE(ABORT, 'GOAL_MOVEMENT_IMMUTABLE');
END;

CREATE TRIGGER goal_movements_no_delete
BEFORE DELETE ON goal_movements
WHEN NOT EXISTS (SELECT 1 FROM restore_context WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'GOAL_MOVEMENT_IMMUTABLE');
END;
