ALTER TABLE workspaces ADD COLUMN base_currency TEXT NOT NULL DEFAULT 'USD'
  CHECK (base_currency GLOB '[A-Z][A-Z][A-Z]');
ALTER TABLE workspaces ADD COLUMN primary_wallet_id INTEGER REFERENCES wallets(id);

UPDATE workspaces
SET primary_wallet_id = (
  SELECT id FROM wallets
  WHERE wallets.workspace_id = workspaces.id
  ORDER BY id
  LIMIT 1
)
WHERE EXISTS (SELECT 1 FROM wallets WHERE wallets.workspace_id = workspaces.id);
