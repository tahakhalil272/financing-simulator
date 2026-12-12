CREATE TABLE investment_holdings (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL CHECK (length(trim(symbol)) BETWEEN 1 AND 12),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  account_id INTEGER NOT NULL UNIQUE REFERENCES chart_accounts(id),
  units_micros INTEGER NOT NULL CHECK (typeof(units_micros) = 'integer' AND units_micros >= 0),
  cost_basis_minor INTEGER NOT NULL CHECK (typeof(cost_basis_minor) = 'integer' AND cost_basis_minor >= 0),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  CHECK ((units_micros = 0 AND cost_basis_minor = 0) OR (units_micros > 0 AND cost_basis_minor > 0))
);

CREATE TABLE investment_prices (
  id INTEGER PRIMARY KEY,
  investment_id TEXT NOT NULL REFERENCES investment_holdings(id),
  price_minor INTEGER NOT NULL CHECK (typeof(price_minor) = 'integer' AND price_minor > 0),
  effective_date TEXT NOT NULL CHECK (date(effective_date, '+0 days') = effective_date),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (investment_id, effective_date)
);

CREATE INDEX investment_prices_lookup_idx ON investment_prices(investment_id, effective_date DESC);

CREATE TABLE investment_sales (
  id TEXT PRIMARY KEY,
  investment_id TEXT NOT NULL REFERENCES investment_holdings(id),
  units_micros INTEGER NOT NULL CHECK (typeof(units_micros) = 'integer' AND units_micros > 0),
  proceeds_minor INTEGER NOT NULL CHECK (typeof(proceeds_minor) = 'integer' AND proceeds_minor > 0),
  cost_basis_minor INTEGER NOT NULL CHECK (typeof(cost_basis_minor) = 'integer' AND cost_basis_minor > 0),
  realized_gain_minor INTEGER NOT NULL CHECK (typeof(realized_gain_minor) = 'integer'),
  transaction_id TEXT NOT NULL UNIQUE REFERENCES transactions(id),
  sold_on TEXT NOT NULL CHECK (date(sold_on, '+0 days') = sold_on),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE tax_category_mappings (
  category_key TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (length(trim(category)) BETWEEN 1 AND 100),
  bucket TEXT NOT NULL CHECK (bucket IN ('deductible_expense', 'non_deductible_expense', 'taxable_income', 'tax_exempt_income')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  updated_at TEXT NOT NULL
);

CREATE TRIGGER investment_holding_classification_insert
BEFORE INSERT ON investment_holdings
WHEN NOT EXISTS (
  SELECT 1 FROM chart_accounts a JOIN wallets w ON w.id = NEW.wallet_id
  WHERE a.id = NEW.account_id AND a.type = 'asset' AND a.normal_balance = 'debit'
    AND w.currency = NEW.currency
)
BEGIN
  SELECT RAISE(ABORT, 'INVESTMENT_ACCOUNT_INVALID');
END;

CREATE TRIGGER investment_holding_classification_update
BEFORE UPDATE OF wallet_id, account_id, currency ON investment_holdings
WHEN NOT EXISTS (
  SELECT 1 FROM chart_accounts a JOIN wallets w ON w.id = NEW.wallet_id
  WHERE a.id = NEW.account_id AND a.type = 'asset' AND a.normal_balance = 'debit'
    AND w.currency = NEW.currency
)
BEGIN
  SELECT RAISE(ABORT, 'INVESTMENT_ACCOUNT_INVALID');
END;

CREATE TRIGGER investment_prices_no_update
BEFORE UPDATE ON investment_prices
BEGIN
  SELECT RAISE(ABORT, 'INVESTMENT_PRICE_IMMUTABLE');
END;

CREATE TRIGGER investment_sales_no_update
BEFORE UPDATE ON investment_sales
BEGIN
  SELECT RAISE(ABORT, 'INVESTMENT_SALE_IMMUTABLE');
END;
