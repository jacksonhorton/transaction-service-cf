# Transaction Service Worker

Cloudflare Worker that syncs finalized Plaid transactions into a Google Sheet.

The Worker runs every 6 hours, stores Plaid Items/accounts/transactions in D1, and appends only transactions where `pending = false` and `exported_to_sheets_at IS NULL`.

## Required Secrets

Set these with Wrangler:

```bash
npx wrangler secret put PLAID_CLIENT_ID
npx wrangler secret put PLAID_SECRET
npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_EMAIL
npx wrangler secret put GOOGLE_PRIVATE_KEY
npx wrangler secret put SYNC_SECRET
```

`GOOGLE_PRIVATE_KEY` can contain literal `\n` characters or real newlines.

## Wrangler Vars

`wrangler.json` stores non-secret settings:

```json
{
	"PLAID_ENV": "production",
	"GOOGLE_SHEET_ID": "your-spreadsheet-id",
	"GOOGLE_TRANSACTIONS_TAB": "Transactions"
}
```

Share the spreadsheet with `GOOGLE_SERVICE_ACCOUNT_EMAIL` or Google Sheets writes will fail.

## D1 Setup

Apply the migration:

```bash
npx wrangler d1 migrations apply transaction-service
```

For local development:

```bash
npx wrangler d1 migrations apply transaction-service --local
```

## Register Plaid Items

The easiest way to connect a real bank is to open:

```txt
https://your-worker.workers.dev/link
```

Enter your `SYNC_SECRET`, an `item_key`, and a label. The page opens Plaid Link, then stores the resulting Plaid access token in D1.

You can also create a Link token directly:

```bash
curl -X POST "https://your-worker.workers.dev/link-token" \
	-H "Authorization: Bearer $SYNC_SECRET" \
	-H "Content-Type: application/json" \
	-d '{
		"item_key": "chase",
		"label": "Chase"
	}'
```

Register a bank item with a Plaid `public_token`:

```bash
curl -X POST "https://your-worker.workers.dev/items" \
	-H "Authorization: Bearer $SYNC_SECRET" \
	-H "Content-Type: application/json" \
	-d '{
		"item_key": "chase",
		"label": "Chase",
		"public_token": "public-production-..."
	}'
```

Or register an existing `access_token`:

```bash
curl -X POST "https://your-worker.workers.dev/items" \
	-H "Authorization: Bearer $SYNC_SECRET" \
	-H "Content-Type: application/json" \
	-d '{
		"item_key": "chase",
		"label": "Chase",
		"access_token": "access-production-..."
	}'
```

Registration initializes the Plaid transactions cursor from `now`, so old transaction history is not exported.

List registered items:

```bash
curl -H "Authorization: Bearer $SYNC_SECRET" \
	"https://your-worker.workers.dev/items"
```

## Manual Sync

```bash
curl -X POST "https://your-worker.workers.dev/scheduled-sync" \
	-H "Authorization: Bearer $SYNC_SECRET"
```

`POST /sync` is also supported as a shorter alias.

## Google Sheet Columns

The Worker creates the tab if needed and writes this header if the sheet is empty:

```txt
Date, Authorized Date, Institution, Account, Account Mask, Merchant, Description, Amount, Currency, Category, Notes, Transaction ID
```

`Category` and `Notes` are intentionally blank so you can categorize transactions manually.
