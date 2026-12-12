CREATE TABLE debts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
  principal_minor INTEGER NOT NULL CHECK (typeof(principal_minor) = 'integer' AND principal_minor > 0),
  annual_rate_bps INTEGER NOT NULL CHECK (typeof(annual_rate_bps) = 'integer' AND annual_rate_bps BETWEEN 0 AND 100000),
  term_months INTEGER NOT NULL CHECK (typeof(term_months) = 'integer' AND term_months BETWEEN 1 AND 600),
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  liability_account_id INTEGER NOT NULL UNIQUE REFERENCES chart_accounts(id),
  payment_wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  start_date TEXT NOT NULL CHECK (date(start_date, '+0 days') = start_date),
  origination_transaction_id TEXT NOT NULL UNIQUE REFERENCES transactions(id),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE debt_installments (
  debt_id TEXT NOT NULL REFERENCES debts(id) ON DELETE CASCADE,
  installment_number INTEGER NOT NULL CHECK (typeof(installment_number) = 'integer' AND installment_number BETWEEN 1 AND 600),
  due_date TEXT NOT NULL CHECK (date(due_date, '+0 days') = due_date),
  payment_minor INTEGER NOT NULL CHECK (typeof(payment_minor) = 'integer' AND payment_minor > 0),
  principal_minor INTEGER NOT NULL CHECK (typeof(principal_minor) = 'integer' AND principal_minor > 0),
  interest_minor INTEGER NOT NULL CHECK (typeof(interest_minor) = 'integer' AND interest_minor >= 0),
  balance_after_minor INTEGER NOT NULL CHECK (typeof(balance_after_minor) = 'integer' AND balance_after_minor >= 0),
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'paid')),
  transaction_id TEXT UNIQUE REFERENCES transactions(id),
  paid_at TEXT,
  PRIMARY KEY (debt_id, installment_number),
  CHECK (payment_minor = principal_minor + interest_minor),
  CHECK ((status = 'scheduled' AND transaction_id IS NULL AND paid_at IS NULL) OR
         (status = 'paid' AND transaction_id IS NOT NULL AND paid_at IS NOT NULL))
);

CREATE INDEX debt_installments_due_idx ON debt_installments(status, due_date);

CREATE TABLE bank_imports (
  id TEXT PRIMARY KEY,
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  csv_hash TEXT NOT NULL CHECK (length(csv_hash) = 64),
  total_rows INTEGER NOT NULL CHECK (typeof(total_rows) = 'integer' AND total_rows > 0),
  imported_rows INTEGER NOT NULL CHECK (typeof(imported_rows) = 'integer' AND imported_rows >= 0),
  duplicate_rows INTEGER NOT NULL CHECK (typeof(duplicate_rows) = 'integer' AND duplicate_rows >= 0),
  imported_by INTEGER NOT NULL REFERENCES users(id),
  imported_at TEXT NOT NULL,
  CHECK (total_rows = imported_rows + duplicate_rows)
);

CREATE INDEX bank_imports_wallet_date_idx ON bank_imports(wallet_id, imported_at DESC);

CREATE TABLE bank_reconciliation_lines (
  id INTEGER PRIMARY KEY,
  import_id TEXT NOT NULL REFERENCES bank_imports(id) ON DELETE CASCADE,
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  row_number INTEGER NOT NULL CHECK (typeof(row_number) = 'integer' AND row_number > 0),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
  posted_on TEXT NOT NULL CHECK (date(posted_on, '+0 days') = posted_on),
  description TEXT NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 200),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer' AND amount_minor != 0),
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  status TEXT NOT NULL DEFAULT 'unmatched' CHECK (status IN ('unmatched', 'matched', 'transfer', 'duplicate')),
  matched_entry_id INTEGER REFERENCES ledger_entries(id),
  duplicate_of_line_id INTEGER REFERENCES bank_reconciliation_lines(id),
  created_at TEXT NOT NULL,
  UNIQUE (import_id, row_number),
  CHECK ((status = 'matched' AND matched_entry_id IS NOT NULL AND duplicate_of_line_id IS NULL) OR
         (status != 'matched' AND matched_entry_id IS NULL)),
  CHECK ((status = 'duplicate' AND duplicate_of_line_id IS NOT NULL) OR
         (status != 'duplicate' AND duplicate_of_line_id IS NULL))
);

CREATE INDEX bank_reconciliation_wallet_status_idx
  ON bank_reconciliation_lines(wallet_id, status, posted_on DESC);
CREATE INDEX bank_reconciliation_fingerprint_idx
  ON bank_reconciliation_lines(wallet_id, fingerprint, status);
CREATE UNIQUE INDEX bank_reconciliation_matched_entry_idx
  ON bank_reconciliation_lines(matched_entry_id) WHERE matched_entry_id IS NOT NULL;

INSERT OR IGNORE INTO chart_accounts (code, name, type, normal_balance)
VALUES ('SYS-INTEREST', 'Interest expense', 'expense', 'debit');
