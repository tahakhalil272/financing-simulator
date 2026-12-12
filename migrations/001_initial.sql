CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member', 'auditor')),
  created_at TEXT NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE restore_context (
  id INTEGER PRIMARY KEY CHECK (id = 1)
);

CREATE TABLE chart_accounts (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'income', 'expense')),
  normal_balance TEXT NOT NULL CHECK (normal_balance IN ('debit', 'credit'))
);

CREATE TABLE wallets (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  ledger_account_id INTEGER NOT NULL UNIQUE REFERENCES chart_accounts(id),
  created_at TEXT NOT NULL
);

CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('income', 'expense', 'transfer', 'opening')),
  description TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted')),
  created_at TEXT NOT NULL
);

CREATE TABLE ledger_entries (
  id INTEGER PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  account_id INTEGER NOT NULL REFERENCES chart_accounts(id),
  debit_minor INTEGER NOT NULL DEFAULT 0 CHECK (debit_minor >= 0),
  credit_minor INTEGER NOT NULL DEFAULT 0 CHECK (credit_minor >= 0),
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  memo TEXT,
  CHECK (typeof(debit_minor) = 'integer' AND typeof(credit_minor) = 'integer'),
  CHECK ((debit_minor > 0 AND credit_minor = 0) OR (credit_minor > 0 AND debit_minor = 0))
);

CREATE INDEX ledger_entries_account_idx ON ledger_entries(account_id);
CREATE INDEX transactions_occurred_idx ON transactions(occurred_at);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  actor_id INTEGER REFERENCES users(id),
  actor_username TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT,
  before_json TEXT,
  after_json TEXT,
  occurred_at TEXT NOT NULL
);

CREATE TRIGGER audit_log_no_update
BEFORE UPDATE ON audit_log BEGIN
  SELECT RAISE(ABORT, 'AUDIT_IMMUTABLE');
END;

CREATE TRIGGER audit_log_no_delete
BEFORE DELETE ON audit_log BEGIN
  SELECT RAISE(ABORT, 'AUDIT_IMMUTABLE');
END;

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
    WHEN (SELECT COUNT(DISTINCT currency) FROM ledger_entries WHERE transaction_id = NEW.id) != 1
      THEN RAISE(ABORT, 'LEDGER_CURRENCY_MISMATCH')
  END;
END;

CREATE TRIGGER posted_transactions_no_insert
BEFORE INSERT ON transactions
WHEN NEW.status = 'posted' AND NOT EXISTS (SELECT 1 FROM restore_context WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'LEDGER_POSTING_REQUIRED');
END;

CREATE TRIGGER posted_entries_no_insert
BEFORE INSERT ON ledger_entries
WHEN (SELECT status FROM transactions WHERE id = NEW.transaction_id) = 'posted'
  AND NOT EXISTS (SELECT 1 FROM restore_context WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'LEDGER_IMMUTABLE');
END;

CREATE TRIGGER posted_entries_no_update
BEFORE UPDATE ON ledger_entries
WHEN (SELECT status FROM transactions WHERE id = OLD.transaction_id) = 'posted'
  AND NOT EXISTS (SELECT 1 FROM restore_context WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'LEDGER_IMMUTABLE');
END;

CREATE TRIGGER posted_entries_no_delete
BEFORE DELETE ON ledger_entries
WHEN (SELECT status FROM transactions WHERE id = OLD.transaction_id) = 'posted'
  AND NOT EXISTS (SELECT 1 FROM restore_context WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'LEDGER_IMMUTABLE');
END;

CREATE TRIGGER posted_transactions_no_update
BEFORE UPDATE ON transactions
WHEN OLD.status = 'posted' AND NOT EXISTS (SELECT 1 FROM restore_context WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'LEDGER_IMMUTABLE');
END;

CREATE TRIGGER posted_transactions_no_delete
BEFORE DELETE ON transactions
WHEN OLD.status = 'posted' AND NOT EXISTS (SELECT 1 FROM restore_context WHERE id = 1)
BEGIN
  SELECT RAISE(ABORT, 'LEDGER_IMMUTABLE');
END;

CREATE TABLE month_closures (
  year_month TEXT PRIMARY KEY CHECK (year_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]' AND substr(year_month, 6, 2) BETWEEN '01' AND '12'),
  closed_by INTEGER NOT NULL REFERENCES users(id),
  closed_at TEXT NOT NULL
);

CREATE TABLE budgets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  year_month TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE goals (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  target_minor INTEGER NOT NULL CHECK (target_minor > 0),
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  target_date TEXT,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);
