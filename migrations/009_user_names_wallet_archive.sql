ALTER TABLE users ADD COLUMN full_name TEXT NOT NULL DEFAULT '';
UPDATE users
SET full_name = CASE username
  WHEN 'owner@demo.local' THEN 'Demo Owner'
  WHEN 'member@demo.local' THEN 'Demo Member'
  WHEN 'auditor@demo.local' THEN 'Demo Auditor'
  WHEN instr(username, '@') > 0 THEN
    upper(substr(username, 1, 1)) || replace(substr(username, 2, instr(username, '@') - 2), '.', ' ')
  ELSE upper(substr(username, 1, 1)) || substr(username, 2)
END
WHERE full_name = '';

ALTER TABLE wallets ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0
  CHECK (is_archived IN (0, 1));
