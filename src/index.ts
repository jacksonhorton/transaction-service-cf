import {
	Configuration,
	CountryCode,
	PlaidApi,
	PlaidEnvironments,
	Products,
	type AccountBase,
	type RemovedTransaction,
	type Transaction,
} from "plaid";

interface SecretBindings {
	PLAID_CLIENT_ID: string;
	PLAID_SECRET: string;
	GOOGLE_SERVICE_ACCOUNT_EMAIL: string;
	GOOGLE_PRIVATE_KEY: string;
	SYNC_SECRET?: string;
}

type AppEnv = Omit<
	Env,
	"PLAID_ENV" | "GOOGLE_SHEET_ID" | "GOOGLE_TRANSACTIONS_TAB"
> &
	SecretBindings & {
		PLAID_ENV?: string;
		GOOGLE_SHEET_ID: string;
		GOOGLE_TRANSACTIONS_TAB?: string;
	};

interface PlaidItemRow {
	item_key: string;
	plaid_item_id: string | null;
	label: string;
	institution_id: string | null;
	institution_name: string | null;
	access_token: string;
	transactions_cursor: string | null;
}

interface TransactionExportRow {
	transaction_id: string;
	date: string;
	authorized_date: string | null;
	institution: string | null;
	account_name: string | null;
	account_mask: string | null;
	merchant_name: string | null;
	name: string;
	signed_amount: number;
	currency: string | null;
}

interface SyncChanges {
	added: Transaction[];
	modified: Transaction[];
	removed: RemovedTransaction[];
	nextCursor: string;
}

interface LinkTokenRequest {
	itemKey: string;
	label: string;
}

const TRANSACTION_SHEET_HEADERS = [
	"Date",
	"Authorized Date",
	"Institution",
	"Account",
	"Account Mask",
	"Merchant",
	"Description",
	"Amount",
	"Currency",
	"Category",
	"Notes",
	"Transaction ID",
	"Exclude",
];

const TRANSACTION_ID_COLUMN = sheetColumnName(
	TRANSACTION_SHEET_HEADERS.indexOf("Transaction ID") + 1,
);

export default {
	async scheduled(
		controller: ScheduledController,
		env: AppEnv,
		ctx: ExecutionContext,
	): Promise<void> {
		ctx.waitUntil(
			runFullSync(env).then((result) => {
				console.log(
					JSON.stringify({
						message: "scheduled sync completed",
						cron: controller.cron,
						result,
					}),
				);
			}).catch((error) => {
				console.error(
					JSON.stringify({
						message: "scheduled sync failed",
						cron: controller.cron,
						error: errorMessage(error),
					}),
				);
			}),
		);
	},

	async fetch(request: Request, env: AppEnv): Promise<Response> {
		const url = new URL(request.url);

		if (request.method === "GET" && url.pathname === "/") {
			return json({
				ok: true,
				service: "Plaid to Google Sheets transaction sync",
			});
		}

		if (request.method === "GET" && url.pathname === "/link") {
			return html(renderPlaidLinkPage());
		}

		if (request.method === "POST" && url.pathname === "/link-token") {
			if (!(await isAuthorized(request, env))) {
				return json({ error: "Unauthorized" }, 401);
			}

			try {
				const result = await createLinkToken(request, env);
				return json(result);
			} catch (error) {
				return json({ error: errorMessage(error) }, 400);
			}
		}

		if (request.method === "GET" && url.pathname === "/items") {
			if (!(await isAuthorized(request, env))) {
				return json({ error: "Unauthorized" }, 401);
			}

			return json({
				items: await listPlaidItems(env),
			});
		}

		if (request.method === "POST" && url.pathname === "/items") {
			if (!(await isAuthorized(request, env))) {
				return json({ error: "Unauthorized" }, 401);
			}

			try {
				const result = await registerPlaidItem(request, env);
				return json(result, 201);
			} catch (error) {
				return json({ error: errorMessage(error) }, 400);
			}
		}

		if (
			request.method === "POST" &&
			(url.pathname === "/sync" || url.pathname === "/scheduled-sync")
		) {
			return handleManualSync(request, env, url.pathname);
		}

		return json({ error: "Not found" }, 404);
	},
};

async function handleManualSync(
	request: Request,
	env: AppEnv,
	pathname: string,
): Promise<Response> {
	if (!(await isAuthorized(request, env))) {
		return json({ error: "Unauthorized" }, 401);
	}

	try {
		const result = await runFullSync(env);
		return json(result, result.success ? 200 : 207);
	} catch (error) {
		console.error(
			JSON.stringify({
				message: "manual sync failed",
				pathname,
				error: errorMessage(error),
			}),
		);

		return json({ success: false, error: errorMessage(error) }, 500);
	}
}

async function runFullSync(env: AppEnv) {
	const startedAt = new Date().toISOString();
	const client = createPlaidClient(env);
	const items = await getActivePlaidItems(env);
	const plaidResults = [];

	for (const item of items) {
		try {
			const result = await syncPlaidItem(env, client, item);
			plaidResults.push({
				item_key: item.item_key,
				success: true,
				...result,
			});
		} catch (error) {
			const message = errorMessage(error);

			await env.DB.prepare(`
				UPDATE plaid_items
				SET
					last_error = ?,
					updated_at = CURRENT_TIMESTAMP
				WHERE item_key = ?
			`).bind(message, item.item_key).run();

			plaidResults.push({
				item_key: item.item_key,
				success: false,
				error: message,
			});
		}
	}

	const sheetResult = await exportReadyTransactions(env);
	const allItemsSynced = plaidResults.every((result) => result.success);

	return {
		success: allItemsSynced,
		started_at: startedAt,
		finished_at: new Date().toISOString(),
		plaid_items: plaidResults,
		google_sheets: sheetResult,
	};
}

async function createLinkToken(request: Request, env: AppEnv) {
	const { itemKey, label } = await readLinkTokenRequest(request);
	const client = createPlaidClient(env);
	const response = await client.linkTokenCreate({
		client_name: "Transaction Service",
		language: "en",
		country_codes: [CountryCode.Us],
		products: [Products.Transactions],
		user: {
			client_user_id: itemKey,
		},
		transactions: {
			days_requested: 30,
		},
	});

	return {
		item_key: itemKey,
		label,
		link_token: response.data.link_token,
		expiration: response.data.expiration,
		request_id: response.data.request_id,
	};
}

async function syncPlaidItem(
	env: AppEnv,
	client: PlaidApi,
	item: PlaidItemRow,
) {
	const refreshed = await refreshPlaidAccounts(env, client, item);

	if (!item.transactions_cursor) {
		const cursor = await initializeTransactionsCursor(client, item.access_token);

		await markItemSyncSuccess(env, item.item_key, cursor);

		return {
			initialized_from_now: true,
			accounts: refreshed.accounts.length,
			added: 0,
			modified: 0,
			removed: 0,
		};
	}

	const changes = await collectTransactionChanges(
		client,
		item.access_token,
		item.transactions_cursor,
	);

	await applyTransactionChanges(
		env,
		item.item_key,
		refreshed.plaidItemId,
		changes,
	);
	await markItemSyncSuccess(env, item.item_key, changes.nextCursor);

	return {
		initialized_from_now: false,
		accounts: refreshed.accounts.length,
		added: changes.added.length,
		modified: changes.modified.length,
		removed: changes.removed.length,
	};
}

async function registerPlaidItem(request: Request, env: AppEnv) {
	const body = await readJsonObject(request);
	const itemKey = requireString(body, "item_key");
	const label = optionalString(body, "label") ?? itemKey;
	const client = createPlaidClient(env);
	const publicToken = optionalString(body, "public_token");
	let accessToken = optionalString(body, "access_token");
	let plaidItemId = optionalString(body, "plaid_item_id");

	if (!publicToken && !accessToken) {
		throw new Error("Provide either public_token or access_token.");
	}

	if (publicToken) {
		const exchangeResponse = await client.itemPublicTokenExchange({
			public_token: publicToken,
		});

		accessToken = exchangeResponse.data.access_token;
		plaidItemId = exchangeResponse.data.item_id;
	}

	if (!accessToken) {
		throw new Error("Unable to resolve Plaid access token.");
	}

	const accountsResponse = await client.accountsGet({
		access_token: accessToken,
	});

	const item = accountsResponse.data.item;
	const initialCursor = await initializeTransactionsCursor(client, accessToken);

	await env.DB.prepare(`
		INSERT INTO plaid_items (
			item_key,
			plaid_item_id,
			label,
			institution_id,
			institution_name,
			access_token,
			transactions_cursor,
			active,
			last_sync_at,
			last_error,
			created_at,
			updated_at
		)
		VALUES (?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
		ON CONFLICT(item_key)
		DO UPDATE SET
			plaid_item_id = excluded.plaid_item_id,
			label = excluded.label,
			institution_id = excluded.institution_id,
			institution_name = excluded.institution_name,
			access_token = excluded.access_token,
			transactions_cursor = excluded.transactions_cursor,
			active = 1,
			last_sync_at = CURRENT_TIMESTAMP,
			last_error = NULL,
			updated_at = CURRENT_TIMESTAMP
	`).bind(
		itemKey,
		plaidItemId ?? item.item_id,
		label,
		item.institution_id ?? null,
		item.institution_name ?? null,
		accessToken,
		initialCursor,
	).run();

	await upsertAccounts(
		env,
		itemKey,
		plaidItemId ?? item.item_id,
		accountsResponse.data.accounts,
	);

	return {
		item_key: itemKey,
		plaid_item_id: plaidItemId ?? item.item_id,
		institution_name: item.institution_name ?? null,
		accounts: accountsResponse.data.accounts.length,
		initialized_from_now: true,
	};
}

async function refreshPlaidAccounts(
	env: AppEnv,
	client: PlaidApi,
	item: PlaidItemRow,
): Promise<{ accounts: AccountBase[]; plaidItemId: string }> {
	const response = await client.accountsGet({
		access_token: item.access_token,
	});

	await env.DB.prepare(`
		UPDATE plaid_items
		SET
			plaid_item_id = ?,
			institution_id = ?,
			institution_name = ?,
			updated_at = CURRENT_TIMESTAMP
		WHERE item_key = ?
	`).bind(
		response.data.item.item_id,
		response.data.item.institution_id ?? null,
		response.data.item.institution_name ?? null,
		item.item_key,
	).run();

	await upsertAccounts(
		env,
		item.item_key,
		response.data.item.item_id,
		response.data.accounts,
	);

	return {
		accounts: response.data.accounts,
		plaidItemId: response.data.item.item_id,
	};
}

async function initializeTransactionsCursor(
	client: PlaidApi,
	accessToken: string,
): Promise<string | null> {
	const response = await client.transactionsSync({
		access_token: accessToken,
		cursor: "now",
		count: 500,
	});

	return response.data.next_cursor || null;
}

async function collectTransactionChanges(
	client: PlaidApi,
	accessToken: string,
	startingCursor: string,
): Promise<SyncChanges> {
	const maxAttempts = 3;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		let cursor = startingCursor;
		const added: Transaction[] = [];
		const modified: Transaction[] = [];
		const removed: RemovedTransaction[] = [];

		try {
			while (true) {
				const response = await client.transactionsSync({
					access_token: accessToken,
					cursor,
					count: 500,
				});

				added.push(...response.data.added);
				modified.push(...response.data.modified);
				removed.push(...response.data.removed);
				cursor = response.data.next_cursor;

				if (!response.data.has_more) {
					return {
						added,
						modified,
						removed,
						nextCursor: cursor,
					};
				}
			}
		} catch (error) {
			if (
				getPlaidErrorCode(error) ===
					"TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" &&
				attempt < maxAttempts
			) {
				console.warn(
					JSON.stringify({
						message: "Plaid transactions changed during pagination; restarting from original cursor.",
						attempt,
					}),
				);

				continue;
			}

			throw error;
		}
	}

	throw new Error("Unable to complete Plaid transaction pagination.");
}

async function applyTransactionChanges(
	env: AppEnv,
	itemKey: string,
	plaidItemId: string | null,
	changes: SyncChanges,
): Promise<void> {
	const upserts = [...changes.added, ...changes.modified].map((transaction) =>
		transactionUpsertStatement(env, itemKey, plaidItemId, transaction)
	);

	await batchStatements(env.DB, upserts);

	const removals = changes.removed.map((transaction) =>
		env.DB.prepare(`
			UPDATE transactions
			SET
				removed = 1,
				updated_at = CURRENT_TIMESTAMP
			WHERE transaction_id = ?
		`).bind(transaction.transaction_id)
	);

	await batchStatements(env.DB, removals);
}

function transactionUpsertStatement(
	env: AppEnv,
	itemKey: string,
	plaidItemId: string | null,
	transaction: Transaction,
): D1PreparedStatement {
	const currency =
		transaction.iso_currency_code ?? transaction.unofficial_currency_code ?? null;

	return env.DB.prepare(`
		INSERT INTO transactions (
			transaction_id,
			pending_transaction_id,
			plaid_item_id,
			item_key,
			account_id,
			date,
			authorized_date,
			name,
			merchant_name,
			amount,
			signed_amount,
			currency,
			pending,
			removed,
			created_at,
			updated_at
		)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
		ON CONFLICT(transaction_id)
		DO UPDATE SET
			pending_transaction_id = excluded.pending_transaction_id,
			plaid_item_id = excluded.plaid_item_id,
			item_key = excluded.item_key,
			account_id = excluded.account_id,
			date = excluded.date,
			authorized_date = excluded.authorized_date,
			name = excluded.name,
			merchant_name = excluded.merchant_name,
			amount = excluded.amount,
			signed_amount = excluded.signed_amount,
			currency = excluded.currency,
			pending = excluded.pending,
			removed = 0,
			updated_at = CURRENT_TIMESTAMP
	`).bind(
		transaction.transaction_id,
		transaction.pending_transaction_id,
		plaidItemId,
		itemKey,
		transaction.account_id,
		transaction.date,
		transaction.authorized_date,
		transaction.name,
		transaction.merchant_name ?? null,
		transaction.amount,
		transaction.amount * -1,
		currency,
		transaction.pending ? 1 : 0,
	);
}

async function exportReadyTransactions(env: AppEnv) {
	const accessToken = await getGoogleAccessToken(env);
	const tabName = env.GOOGLE_TRANSACTIONS_TAB ?? "Transactions";

	await ensureTransactionSheet(env, accessToken, tabName);

	const transactions = await getReadyTransactions(env);
	const existingIds = await getExistingSheetTransactionIds(
		env,
		accessToken,
		tabName,
	);
	const alreadyInSheet = transactions
		.filter((transaction) => existingIds.has(transaction.transaction_id))
		.map((transaction) => transaction.transaction_id);
	const toAppend = transactions.filter(
		(transaction) => !existingIds.has(transaction.transaction_id),
	);

	if (alreadyInSheet.length > 0) {
		await markTransactionsExported(env, alreadyInSheet);
	}

	if (toAppend.length === 0) {
		return {
			spreadsheet_id: env.GOOGLE_SHEET_ID,
			tab: tabName,
			appended: 0,
			already_present: alreadyInSheet.length,
		};
	}

	await appendTransactionRows(
		env,
		accessToken,
		tabName,
		toAppend.map(transactionToSheetRow),
	);
	await markTransactionsExported(
		env,
		toAppend.map((transaction) => transaction.transaction_id),
	);

	return {
		spreadsheet_id: env.GOOGLE_SHEET_ID,
		tab: tabName,
		appended: toAppend.length,
		already_present: alreadyInSheet.length,
	};
}

async function getReadyTransactions(env: AppEnv): Promise<TransactionExportRow[]> {
	const response = await env.DB.prepare(`
		SELECT
			t.transaction_id,
			t.date,
			t.authorized_date,
			COALESCE(pi.institution_name, pi.label, t.item_key) AS institution,
			pa.name AS account_name,
			pa.mask AS account_mask,
			t.merchant_name,
			t.name,
			t.signed_amount,
			t.currency
		FROM transactions t
		LEFT JOIN plaid_items pi
			ON pi.item_key = t.item_key
		LEFT JOIN plaid_accounts pa
			ON pa.account_id = t.account_id
		WHERE
			t.pending = 0
			AND t.removed = 0
			AND t.exported_to_sheets_at IS NULL
		ORDER BY
			t.date ASC,
			t.transaction_id ASC
	`).all<TransactionExportRow>();

	return response.results ?? [];
}

function transactionToSheetRow(
	transaction: TransactionExportRow,
): (string | number | null)[] {
	return [
		transaction.date,
		transaction.authorized_date,
		transaction.institution,
		transaction.account_name,
		transaction.account_mask,
		transaction.merchant_name,
		transaction.name,
		transaction.signed_amount,
		transaction.currency,
		"",
		"",
		transaction.transaction_id,
	];
}

async function ensureTransactionSheet(
	env: AppEnv,
	accessToken: string,
	tabName: string,
): Promise<void> {
	await ensureSheetExists(env, accessToken, tabName);

	const headerRange = `'${escapeSheetName(tabName)}'!A1:${sheetColumnName(
		TRANSACTION_SHEET_HEADERS.length,
	)}1`;
	const response = await googleRequest<{ values?: string[][] }>(
		`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
			env.GOOGLE_SHEET_ID,
		)}/values/${encodeURIComponent(headerRange)}`,
		accessToken,
	);
	const existingHeader = response.values?.[0] ?? [];
	const hasHeader = existingHeader.some((value) => value.trim() !== "");

	if (!hasHeader) {
		await updateSheetValues(env, accessToken, headerRange, [
			TRANSACTION_SHEET_HEADERS,
		]);
		return;
	}

	const expected = TRANSACTION_SHEET_HEADERS.join("\u0000");
	const actual = existingHeader.slice(0, TRANSACTION_SHEET_HEADERS.length).join(
		"\u0000",
	);

	if (actual !== expected) {
		throw new Error(buildTransactionHeaderMismatchMessage(tabName, existingHeader));
	}
}

function buildTransactionHeaderMismatchMessage(
	tabName: string,
	existingHeader: string[],
): string {
	const expectedHeader = TRANSACTION_SHEET_HEADERS;
	const comparedHeader = existingHeader.slice(0, expectedHeader.length);
	const mismatchCount = Math.max(expectedHeader.length, comparedHeader.length);
	const mismatches: string[] = [];

	for (let index = 0; index < mismatchCount; index++) {
		const expected = expectedHeader[index];
		const actual = comparedHeader[index];

		if (actual === expected) {
			continue;
		}

		mismatches.push(
			`${sheetColumnName(index + 1)} (column ${
				index + 1
			}): expected ${formatHeaderValue(expected)} but found ${formatHeaderValue(
				actual,
			)}${formatHeaderDifference(expected, actual)}`,
		);
	}

	return [
		`The "${tabName}" header does not match the Worker export format.`,
		`Expected ${expectedHeader.length} columns, found ${comparedHeader.length}.`,
		`Mismatches: ${mismatches.join("; ") || "none"}.`,
		`Expected header: ${expectedHeader.map(formatHeaderValue).join(", ")}.`,
		`Found header: ${
			comparedHeader.length > 0
				? comparedHeader.map(formatHeaderValue).join(", ")
				: "(empty)"
		}.`,
	].join(" ");
}

function formatHeaderValue(value: string | undefined): string {
	return value === undefined ? "(missing)" : JSON.stringify(value);
}

function formatHeaderDifference(
	expected: string | undefined,
	actual: string | undefined,
): string {
	if (expected === undefined || actual === undefined) {
		return "";
	}

	const notes: string[] = [];
	const leadingWhitespace = actual.match(/^\s*/)?.[0].length ?? 0;
	const trailingWhitespace = actual.match(/\s*$/)?.[0].length ?? 0;

	if (actual.trim() === expected) {
		notes.push("matches after trimming");
	} else if (actual.toLowerCase() === expected.toLowerCase()) {
		notes.push("case differs");
	} else if (actual.trim().toLowerCase() === expected.toLowerCase()) {
		notes.push("matches after trimming and ignoring case");
	}

	if (leadingWhitespace > 0) {
		notes.push(`leading whitespace: ${leadingWhitespace}`);
	}

	if (trailingWhitespace > 0) {
		notes.push(`trailing whitespace: ${trailingWhitespace}`);
	}

	return notes.length > 0 ? ` (${notes.join("; ")})` : "";
}

async function ensureSheetExists(
	env: AppEnv,
	accessToken: string,
	tabName: string,
): Promise<void> {
	const metadata = await googleRequest<{
		sheets?: { properties?: { title?: string } }[];
	}>(
		`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
			env.GOOGLE_SHEET_ID,
		)}?fields=sheets.properties.title`,
		accessToken,
	);

	const exists = metadata.sheets?.some(
		(sheet) => sheet.properties?.title === tabName,
	);

	if (exists) {
		return;
	}

	await googleRequest(
		`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
			env.GOOGLE_SHEET_ID,
		)}:batchUpdate`,
		accessToken,
		{
			method: "POST",
			body: JSON.stringify({
				requests: [
					{
						addSheet: {
							properties: {
								title: tabName,
							},
						},
					},
				],
			}),
		},
	);
}

async function getExistingSheetTransactionIds(
	env: AppEnv,
	accessToken: string,
	tabName: string,
): Promise<Set<string>> {
	const range = `'${escapeSheetName(tabName)}'!${TRANSACTION_ID_COLUMN}2:${TRANSACTION_ID_COLUMN}`;
	const response = await googleRequest<{ values?: string[][] }>(
		`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
			env.GOOGLE_SHEET_ID,
		)}/values/${encodeURIComponent(range)}`,
		accessToken,
	);

	return new Set(
		(response.values ?? [])
			.map((row) => row[0])
			.filter((value): value is string => Boolean(value)),
	);
}

async function appendTransactionRows(
	env: AppEnv,
	accessToken: string,
	tabName: string,
	rows: (string | number | null)[][],
): Promise<void> {
	const range = `'${escapeSheetName(tabName)}'!A:${sheetColumnName(
		TRANSACTION_SHEET_HEADERS.length,
	)}`;
	const url =
		`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
			env.GOOGLE_SHEET_ID,
		)}/values/${encodeURIComponent(
			range,
		)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;

	await googleRequest(url, accessToken, {
		method: "POST",
		body: JSON.stringify({
			majorDimension: "ROWS",
			values: rows,
		}),
	});
}

async function updateSheetValues(
	env: AppEnv,
	accessToken: string,
	range: string,
	values: string[][],
): Promise<void> {
	await googleRequest(
		`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
			env.GOOGLE_SHEET_ID,
		)}/values/${encodeURIComponent(range)}?valueInputOption=RAW`,
		accessToken,
		{
			method: "PUT",
			body: JSON.stringify({
				majorDimension: "ROWS",
				values,
			}),
		},
	);
}

async function googleRequest<T>(
	url: string,
	accessToken: string,
	init: RequestInit = {},
): Promise<T> {
	const response = await fetch(url, {
		...init,
		headers: {
			Authorization: `Bearer ${accessToken}`,
			"Content-Type": "application/json",
			...init.headers,
		},
	});

	if (!response.ok) {
		throw new Error(
			`Google Sheets API failed: ${response.status} ${await response.text()}`,
		);
	}

	if (response.status === 204) {
		return {} as T;
	}

	return (await response.json()) as T;
}

async function markTransactionsExported(
	env: AppEnv,
	transactionIds: string[],
): Promise<void> {
	const exportedAt = new Date().toISOString();
	const statements = transactionIds.map((transactionId) =>
		env.DB.prepare(`
			UPDATE transactions
			SET
				exported_to_sheets_at = COALESCE(exported_to_sheets_at, ?),
				updated_at = CURRENT_TIMESTAMP
			WHERE transaction_id = ?
		`).bind(exportedAt, transactionId)
	);

	await batchStatements(env.DB, statements);
}

async function upsertAccounts(
	env: AppEnv,
	itemKey: string,
	plaidItemId: string,
	accounts: AccountBase[],
): Promise<void> {
	const statements = accounts.map((account) => {
		const currency =
			account.balances.iso_currency_code ??
			account.balances.unofficial_currency_code ??
			null;

		return env.DB.prepare(`
			INSERT INTO plaid_accounts (
				account_id,
				plaid_item_id,
				item_key,
				name,
				official_name,
				mask,
				type,
				subtype,
				currency,
				current_balance,
				available_balance,
				credit_limit,
				updated_at
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
			ON CONFLICT(account_id)
			DO UPDATE SET
				plaid_item_id = excluded.plaid_item_id,
				item_key = excluded.item_key,
				name = excluded.name,
				official_name = excluded.official_name,
				mask = excluded.mask,
				type = excluded.type,
				subtype = excluded.subtype,
				currency = excluded.currency,
				current_balance = excluded.current_balance,
				available_balance = excluded.available_balance,
				credit_limit = excluded.credit_limit,
				updated_at = CURRENT_TIMESTAMP
		`).bind(
			account.account_id,
			plaidItemId,
			itemKey,
			account.name,
			account.official_name ?? null,
			account.mask ?? null,
			account.type,
			account.subtype ?? null,
			currency,
			account.balances.current ?? null,
			account.balances.available ?? null,
			account.balances.limit ?? null,
		);
	});

	await batchStatements(env.DB, statements);
}

async function getActivePlaidItems(env: AppEnv): Promise<PlaidItemRow[]> {
	const response = await env.DB.prepare(`
		SELECT
			item_key,
			plaid_item_id,
			label,
			institution_id,
			institution_name,
			access_token,
			transactions_cursor
		FROM plaid_items
		WHERE active = 1
		ORDER BY item_key ASC
	`).all<PlaidItemRow>();

	return response.results ?? [];
}

async function listPlaidItems(env: AppEnv) {
	const response = await env.DB.prepare(`
		SELECT
			item_key,
			plaid_item_id,
			label,
			institution_id,
			institution_name,
			active,
			last_sync_at,
			last_error,
			created_at,
			updated_at
		FROM plaid_items
		ORDER BY item_key ASC
	`).all();

	return response.results ?? [];
}

async function markItemSyncSuccess(
	env: AppEnv,
	itemKey: string,
	cursor: string | null,
): Promise<void> {
	await env.DB.prepare(`
		UPDATE plaid_items
		SET
			transactions_cursor = ?,
			last_sync_at = CURRENT_TIMESTAMP,
			last_error = NULL,
			updated_at = CURRENT_TIMESTAMP
		WHERE item_key = ?
	`).bind(cursor, itemKey).run();
}

function createPlaidClient(env: AppEnv): PlaidApi {
	const plaidEnvironment = env.PLAID_ENV ?? "production";

	if (plaidEnvironment !== "production" && plaidEnvironment !== "sandbox") {
		throw new Error(`Unsupported PLAID_ENV: ${plaidEnvironment}`);
	}

	const configuration = new Configuration({
		basePath:
			plaidEnvironment === "sandbox"
				? PlaidEnvironments.sandbox
				: PlaidEnvironments.production,
		baseOptions: {
			headers: {
				"PLAID-CLIENT-ID": env.PLAID_CLIENT_ID,
				"PLAID-SECRET": env.PLAID_SECRET,
				"Plaid-Version": "2020-09-14",
			},
		},
	});

	return new PlaidApi(configuration);
}

async function getGoogleAccessToken(env: AppEnv): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	const header = {
		alg: "RS256",
		typ: "JWT",
	};
	const payload = {
		iss: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
		scope: "https://www.googleapis.com/auth/spreadsheets",
		aud: "https://oauth2.googleapis.com/token",
		iat: now,
		exp: now + 3600,
	};
	const encodedHeader = base64UrlEncodeString(JSON.stringify(header));
	const encodedPayload = base64UrlEncodeString(JSON.stringify(payload));
	const unsignedJwt = `${encodedHeader}.${encodedPayload}`;
	const privateKey = await importGooglePrivateKey(env.GOOGLE_PRIVATE_KEY);
	const signature = await crypto.subtle.sign(
		{ name: "RSASSA-PKCS1-v1_5" },
		privateKey,
		new TextEncoder().encode(unsignedJwt),
	);
	const signedJwt = `${unsignedJwt}.${base64UrlEncodeBytes(
		new Uint8Array(signature),
	)}`;
	const tokenBody = new URLSearchParams();

	tokenBody.set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer");
	tokenBody.set("assertion", signedJwt);

	const response = await fetch("https://oauth2.googleapis.com/token", {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
		},
		body: tokenBody.toString(),
	});

	if (!response.ok) {
		throw new Error(
			`Unable to obtain Google access token: ${response.status} ${await response.text()}`,
		);
	}

	const data = (await response.json()) as {
		access_token?: string;
	};

	if (!data.access_token) {
		throw new Error("Google token response did not include access_token.");
	}

	return data.access_token;
}

async function importGooglePrivateKey(privateKeyPem: string): Promise<CryptoKey> {
	const normalizedPem = privateKeyPem.replace(/\\n/g, "\n");
	const base64 = normalizedPem
		.replace("-----BEGIN PRIVATE KEY-----", "")
		.replace("-----END PRIVATE KEY-----", "")
		.replace(/\s/g, "");
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);

	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index);
	}

	return crypto.subtle.importKey(
		"pkcs8",
		bytes.buffer,
		{
			name: "RSASSA-PKCS1-v1_5",
			hash: "SHA-256",
		},
		false,
		["sign"],
	);
}

async function batchStatements(
	db: D1Database,
	statements: D1PreparedStatement[],
	chunkSize = 100,
): Promise<void> {
	if (statements.length === 0) {
		return;
	}

	for (let index = 0; index < statements.length; index += chunkSize) {
		await db.batch(statements.slice(index, index + chunkSize));
	}
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
	const parsed = await request.json();

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Request body must be a JSON object.");
	}

	return parsed as Record<string, unknown>;
}

async function readLinkTokenRequest(request: Request): Promise<LinkTokenRequest> {
	const body = await readJsonObject(request);
	const itemKey = optionalString(body, "item_key") ?? optionalString(body, "itemKey");

	if (!itemKey) {
		throw new Error("Missing required field: item_key");
	}

	const label = optionalString(body, "label") ?? itemKey;

	return {
		itemKey,
		label,
	};
}

function requireString(body: Record<string, unknown>, field: string): string {
	const value = optionalString(body, field);

	if (!value) {
		throw new Error(`Missing required field: ${field}`);
	}

	return value;
}

function optionalString(
	body: Record<string, unknown>,
	field: string,
): string | undefined {
	const value = body[field];

	if (value === undefined || value === null) {
		return undefined;
	}

	if (typeof value !== "string") {
		throw new Error(`${field} must be a string.`);
	}

	const trimmed = value.trim();
	return trimmed || undefined;
}

async function isAuthorized(request: Request, env: AppEnv): Promise<boolean> {
	if (!env.SYNC_SECRET) {
		return false;
	}

	const authorization = request.headers.get("Authorization") ?? "";
	const expected = `Bearer ${env.SYNC_SECRET}`;

	return constantTimeEqual(authorization, expected);
}

async function constantTimeEqual(left: string, right: string): Promise<boolean> {
	const encoder = new TextEncoder();
	const [leftDigest, rightDigest] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(left)),
		crypto.subtle.digest("SHA-256", encoder.encode(right)),
	]);

	return crypto.subtle.timingSafeEqual(leftDigest, rightDigest);
}

function getPlaidErrorCode(error: unknown): string | undefined {
	const payload = getPlaidErrorPayload(error);
	return typeof payload?.error_code === "string" ? payload.error_code : undefined;
}

function errorMessage(error: unknown): string {
	const plaidPayload = getPlaidErrorPayload(error);

	if (plaidPayload) {
		const message =
			typeof plaidPayload.error_message === "string"
				? plaidPayload.error_message
				: "Plaid API request failed.";
		const code =
			typeof plaidPayload.error_code === "string"
				? ` (${plaidPayload.error_code})`
				: "";
		const requestId =
			typeof plaidPayload.request_id === "string"
				? ` [Request: ${plaidPayload.request_id}]`
				: "";

		return `${message}${code}${requestId}`;
	}

	if (error instanceof Error) {
		return error.message;
	}

	return String(error);
}

function getPlaidErrorPayload(error: unknown): Record<string, unknown> | null {
	if (!error || typeof error !== "object" || !("response" in error)) {
		return null;
	}

	const response = (error as { response?: { data?: unknown } }).response;

	if (!response?.data || typeof response.data !== "object") {
		return null;
	}

	return response.data as Record<string, unknown>;
}

function escapeSheetName(name: string): string {
	return name.replace(/'/g, "''");
}

function sheetColumnName(columnNumber: number): string {
	let remaining = columnNumber;
	let name = "";

	while (remaining > 0) {
		const modulo = (remaining - 1) % 26;
		name = String.fromCharCode(65 + modulo) + name;
		remaining = Math.floor((remaining - modulo) / 26);
	}

	return name;
}

function base64UrlEncodeString(value: string): string {
	return base64UrlEncodeBytes(new TextEncoder().encode(value));
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
	let binary = "";

	for (let index = 0; index < bytes.length; index++) {
		binary += String.fromCharCode(bytes[index]);
	}

	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/g, "");
}

function renderPlaidLinkPage(): string {
	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>Add Plaid Item</title>
	<script src="https://cdn.plaid.com/link/v2/stable/link-initialize.js"></script>
	<style>
		:root {
			color-scheme: light dark;
			font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
			background: #f6f7f9;
			color: #1b1f24;
		}

		body {
			margin: 0;
			min-height: 100vh;
			display: grid;
			place-items: center;
			padding: 24px;
		}

		main {
			width: min(100%, 520px);
			background: #ffffff;
			border: 1px solid #d8dee4;
			border-radius: 8px;
			padding: 24px;
			box-shadow: 0 12px 32px rgb(27 31 36 / 10%);
		}

		h1 {
			margin: 0 0 18px;
			font-size: 22px;
			line-height: 1.2;
		}

		label {
			display: grid;
			gap: 6px;
			margin: 14px 0;
			font-size: 14px;
			font-weight: 600;
		}

		input {
			box-sizing: border-box;
			width: 100%;
			border: 1px solid #c9d1d9;
			border-radius: 6px;
			padding: 10px 12px;
			font: inherit;
		}

		button {
			width: 100%;
			margin-top: 12px;
			border: 0;
			border-radius: 6px;
			background: #0969da;
			color: #ffffff;
			padding: 11px 14px;
			font: inherit;
			font-weight: 700;
			cursor: pointer;
		}

		button:disabled {
			opacity: 0.55;
			cursor: not-allowed;
		}

		pre {
			white-space: pre-wrap;
			overflow-wrap: anywhere;
			margin: 16px 0 0;
			padding: 12px;
			background: #f6f8fa;
			border: 1px solid #d8dee4;
			border-radius: 6px;
			font-size: 13px;
		}

		@media (prefers-color-scheme: dark) {
			:root {
				background: #0d1117;
				color: #e6edf3;
			}

			main {
				background: #161b22;
				border-color: #30363d;
			}

			input {
				background: #0d1117;
				border-color: #30363d;
				color: #e6edf3;
			}

			pre {
				background: #0d1117;
				border-color: #30363d;
			}
		}
	</style>
</head>
<body>
	<main>
		<h1>Add Plaid Item</h1>
		<form id="link-form">
			<label>
				Sync secret
				<input id="sync-secret" name="syncSecret" type="password" autocomplete="current-password" required>
			</label>
			<label>
				Item key
				<input id="item-key" name="itemKey" placeholder="chase" autocomplete="off" required>
			</label>
			<label>
				Label
				<input id="label" name="label" placeholder="Chase" autocomplete="off" required>
			</label>
			<button id="submit-button" type="submit">Connect bank</button>
		</form>
		<pre id="status">Ready.</pre>
	</main>
	<script>
		const form = document.getElementById("link-form");
		const button = document.getElementById("submit-button");
		const statusBox = document.getElementById("status");

		function setStatus(value) {
			statusBox.textContent = typeof value === "string"
				? value
				: JSON.stringify(value, null, 2);
		}

		async function workerFetch(path, syncSecret, init) {
			const response = await fetch(path, {
				...init,
				headers: {
					Authorization: "Bearer " + syncSecret,
					"Content-Type": "application/json",
					...(init && init.headers ? init.headers : {}),
				},
			});
			const payload = await response.json();

			if (!response.ok) {
				throw new Error(payload.error || JSON.stringify(payload));
			}

			return payload;
		}

		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			button.disabled = true;

			const syncSecret = document.getElementById("sync-secret").value;
			const itemKey = document.getElementById("item-key").value.trim();
			const label = document.getElementById("label").value.trim();

			try {
				setStatus("Creating Plaid Link token...");
				const tokenPayload = await workerFetch("/link-token", syncSecret, {
					method: "POST",
					body: JSON.stringify({
						item_key: itemKey,
						label,
					}),
				});

				const handler = Plaid.create({
					token: tokenPayload.link_token,
					onSuccess: async (publicToken) => {
						try {
							setStatus("Exchanging public token and storing Item...");
							const stored = await workerFetch("/items", syncSecret, {
								method: "POST",
								body: JSON.stringify({
									item_key: itemKey,
									label,
									public_token: publicToken,
								}),
							});
							setStatus(stored);
						} catch (error) {
							setStatus("Store failed: " + error.message);
						} finally {
							button.disabled = false;
						}
					},
					onExit: (error) => {
						setStatus(error ? error : "Plaid Link closed.");
						button.disabled = false;
					},
				});

				handler.open();
			} catch (error) {
				setStatus("Link token failed: " + error.message);
				button.disabled = false;
			}
		});
	</script>
</body>
</html>`;
}

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value, null, 2), {
		status,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
		},
	});
}

function html(value: string, status = 200): Response {
	return new Response(value, {
		status,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
		},
	});
}
