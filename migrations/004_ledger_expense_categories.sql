ALTER TABLE ledger_entries ADD COLUMN category TEXT
  CHECK (category IS NULL OR (category = trim(category) AND length(category) BETWEEN 1 AND 100));

UPDATE ledger_entries
SET category = (
  SELECT a.name FROM chart_accounts a
  WHERE a.id = ledger_entries.account_id AND a.type = 'expense' AND a.code LIKE 'EXP-%'
)
WHERE EXISTS (
  SELECT 1 FROM chart_accounts a
  WHERE a.id = ledger_entries.account_id AND a.type = 'expense' AND a.code LIKE 'EXP-%'
);

CREATE INDEX ledger_entries_category_currency_idx ON ledger_entries(lower(trim(category)), currency);
