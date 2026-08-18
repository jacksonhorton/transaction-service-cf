CREATE TABLE IF NOT EXISTS plaid_items (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	item_key TEXT NOT NULL UNIQUE,
	plaid_item_id TEXT UNIQUE,
	label TEXT NOT NULL,
	institution_id TEXT,
	institution_name TEXT,
	access_token TEXT NOT NULL,
	transactions_cursor TEXT,
	active INTEGER NOT NULL DEFAULT 1,
	last_sync_at TEXT,
	last_error TEXT,
	created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_plaid_items_active
ON plaid_items(active);

CREATE TABLE IF NOT EXISTS plaid_accounts (
	account_id TEXT PRIMARY KEY,
	plaid_item_id TEXT NOT NULL,
	name TEXT NOT NULL,
	official_name TEXT,
	mask TEXT,
	type TEXT,
	subtype TEXT,
	currency TEXT,
	current_balance REAL,
	available_balance REAL,
	credit_limit REAL,
	updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_plaid_accounts_plaid_item_id
ON plaid_accounts(plaid_item_id);

CREATE TABLE IF NOT EXISTS transactions (
	transaction_id TEXT PRIMARY KEY,
	pending_transaction_id TEXT,
	plaid_item_id TEXT NOT NULL,
	account_id TEXT NOT NULL,
	date TEXT NOT NULL,
	authorized_date TEXT,
	name TEXT NOT NULL,
	merchant_name TEXT,
	amount REAL NOT NULL,
	signed_amount REAL NOT NULL,
	currency TEXT,
	category_primary TEXT,
	category_detailed TEXT,
	pending INTEGER NOT NULL,
	removed INTEGER NOT NULL DEFAULT 0,
	exported_to_sheets_at TEXT,
	created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
	updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_transactions_plaid_item_id
ON transactions(plaid_item_id);

CREATE INDEX IF NOT EXISTS idx_transactions_account_id
ON transactions(account_id);

CREATE INDEX IF NOT EXISTS idx_transactions_export_ready
ON transactions(pending, removed, exported_to_sheets_at);

CREATE INDEX IF NOT EXISTS idx_transactions_date
ON transactions(date);
