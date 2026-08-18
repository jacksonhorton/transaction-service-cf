ALTER TABLE plaid_accounts
ADD COLUMN item_key TEXT;

UPDATE plaid_accounts
SET item_key = (
	SELECT plaid_items.item_key
	FROM plaid_items
	WHERE plaid_items.plaid_item_id = plaid_accounts.plaid_item_id
)
WHERE item_key IS NULL;

ALTER TABLE transactions
ADD COLUMN item_key TEXT;

UPDATE transactions
SET item_key = (
	SELECT plaid_items.item_key
	FROM plaid_items
	WHERE plaid_items.plaid_item_id = transactions.plaid_item_id
)
WHERE item_key IS NULL;

CREATE INDEX IF NOT EXISTS idx_plaid_accounts_item_key
ON plaid_accounts(item_key);

CREATE INDEX IF NOT EXISTS idx_transactions_item_key
ON transactions(item_key);

CREATE INDEX IF NOT EXISTS idx_transactions_export_ready
ON transactions(pending, removed, exported_to_sheets_at);
