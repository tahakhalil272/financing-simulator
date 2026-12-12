UPDATE chart_accounts
SET type = 'asset', normal_balance = 'debit'
WHERE id IN (SELECT ledger_account_id FROM wallets);

CREATE TRIGGER wallets_require_debit_normal_asset
BEFORE INSERT ON wallets
WHEN NOT EXISTS (
  SELECT 1 FROM chart_accounts
  WHERE id = NEW.ledger_account_id AND type = 'asset' AND normal_balance = 'debit'
)
BEGIN
  SELECT RAISE(ABORT, 'WALLET_ACCOUNT_CLASSIFICATION_INVALID');
END;

CREATE TRIGGER wallets_keep_debit_normal_asset_on_update
BEFORE UPDATE OF ledger_account_id ON wallets
WHEN NOT EXISTS (
  SELECT 1 FROM chart_accounts
  WHERE id = NEW.ledger_account_id AND type = 'asset' AND normal_balance = 'debit'
)
BEGIN
  SELECT RAISE(ABORT, 'WALLET_ACCOUNT_CLASSIFICATION_INVALID');
END;

CREATE TRIGGER wallet_accounts_keep_debit_normal_asset
BEFORE UPDATE OF type, normal_balance ON chart_accounts
WHEN EXISTS (SELECT 1 FROM wallets WHERE ledger_account_id = OLD.id)
  AND (NEW.type != 'asset' OR NEW.normal_balance != 'debit')
BEGIN
  SELECT RAISE(ABORT, 'WALLET_ACCOUNT_CLASSIFICATION_INVALID');
END;
