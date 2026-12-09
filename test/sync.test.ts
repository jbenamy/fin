import assert from "node:assert/strict";
import { test } from "node:test";
import { useTempDb } from "./helpers.js";

useTempDb();
const { db } = await import("../src/db.js");
const { plaid } = await import("../src/plaid.js");
const { PlaidError } = await import("plaid");
const { syncItem } = await import("../src/sync.js");
const { getPlaidStatus, invalidatePlaidStatus } = await import("../src/plaidStatus.js");

/** Replace one SDK method ("accounts.get") with fn's result: the body, or for a paginated method ("page"), a page of it. */
const stub = (name: string, fn: (...a: any[]) => unknown, page = false) => {
  const [group, method] = name.split(".");
  (plaid as any)[group!][method!] = async (...a: any[]) => {
    const body = await fn(...a);
    return page ? { response: body } : body;
  };
};
const stubPage = (name: string, fn: (...a: any[]) => unknown) => stub(name, fn, true);
const fail = (name: string, f: () => Promise<never>) => { const [group, method] = name.split("."); (plaid as any)[group!][method!] = f; };
/** A Plaid call that fails the way the SDK does: a PlaidError carrying Plaid's error body. */
const plaidFailure = (error_code: string, error_message?: string) => async (): Promise<never> => {
  throw new PlaidError({ statusCode: 400, body: { error_type: "API_ERROR", error_code, error_message, request_id: "r1" } });
};
// Default: no holdings. Tests that care about holdings replace this stub.
stub("investments.getHoldings", () => ({ holdings: [], securities: [] }));
// Default: no investment activity.
stubPage("investments.getTransactions", () => ({ investment_transactions: [], total_investment_transactions: 0 }));
const tx = (id: string, account: string) => ({ transaction_id: id, account_id: account, date: "2026-10-01", name: "x", merchant_name: null, amount: 5, pending: false });

test("sync stores balances and cash transactions, skips brokerage transactions", async () => {
  db.exec(`INSERT INTO items (item_id, access_token, institution) VALUES ('i1','tok','Charles Schwab')`);
  stub("accounts.get", () => ({ accounts: [
    { account_id: "cash", name: "Checking", mask: "1", type: "depository", subtype: "checking", balances: { current: 10, available: 9, iso_currency_code: "USD" } },
    { account_id: "brk", name: "Brokerage", mask: "2", type: "investment", subtype: "brokerage", balances: { current: 500, available: null, iso_currency_code: "USD" } },
  ] }));
  stub("transactions.sync", () => ({ added: [tx("t1", "cash"), tx("t2", "brk")], modified: [], removed: [], has_more: false, next_cursor: "c1" }));

  const result = await syncItem({ item_id: "i1", access_token: "tok", cursor: null });

  assert.equal(result.ok, true);
  assert.deepEqual([result.accounts, result.registerAccounts, result.balanceOnlyAccounts], [2, 1, 1]);
  assert.deepEqual([result.added, result.modified, result.removed], [1, 0, 0]);   // the brokerage transaction is not counted
  assert.deepEqual(db.prepare("SELECT transaction_id FROM transactions").all().map((r: any) => r.transaction_id), ["t1"]);
  const item = db.prepare("SELECT cursor, last_error FROM items").get() as any;
  assert.deepEqual([item.cursor, item.last_error], ["c1", null]);
});

test("a manual owner override survives later syncs", async () => {
  db.prepare("UPDATE accounts SET owner_override = 'Someone Else' WHERE account_id = 'cash'").run();
  await syncItem({ item_id: "i1", access_token: "tok", cursor: "c1" });
  assert.equal((db.prepare("SELECT owner FROM account_view WHERE account_id = 'cash'").get() as any).owner, "Someone Else");
});

test("a Plaid failure is recorded on the item instead of throwing", async () => {
  fail("accounts.get", plaidFailure("ITEM_LOGIN_REQUIRED", "login required"));
  const result = await syncItem({ item_id: "i1", access_token: "tok", cursor: null });
  assert.equal(result.ok, false);
  assert.match(result.error!, /ITEM_LOGIN_REQUIRED/);
  assert.match((db.prepare("SELECT last_error FROM items").get() as any).last_error, /ITEM_LOGIN_REQUIRED/);
});

test("Plaid item status is cached, refreshable, and invalidated", async () => {
  let calls = 0;
  stub("item.get", () => { calls++; return { item: { error: null, consented_products: [] }, status: null }; });
  invalidatePlaidStatus("i9");
  await getPlaidStatus("i9", "tok");
  await getPlaidStatus("i9", "tok");
  assert.equal(calls, 1);                       // second call served from cache
  await getPlaidStatus("i9", "tok", true);
  assert.equal(calls, 2);                       // force bypasses the cache
  invalidatePlaidStatus("i9");
  await getPlaidStatus("i9", "tok");
  assert.equal(calls, 3);                       // invalidation drops it
  fail("item.get", plaidFailure("RATE_LIMIT"));
  invalidatePlaidStatus("i9");
  const failed = await getPlaidStatus("i9", "tok");
  assert.deepEqual([failed.info, failed.error], [null, "RATE_LIMIT"]);
});

const invTx = (id: string, account: string, date = "2026-10-01") =>
  ({ investment_transaction_id: id, account_id: account, date, name: "Deposit", amount: -100, type: "cash", subtype: "deposit" });

test("investment activity is stored for every investment account; cash management also gets a register", async () => {
  db.exec(`INSERT INTO items (item_id, access_token, institution) VALUES ('i2','tok2','Charles Schwab')`);
  stub("accounts.get", () => ({ accounts: [
    { account_id: "cma", name: "Cash Management", mask: "3", type: "investment", subtype: "cash management", balances: { current: 50, available: 50, iso_currency_code: "USD" } },
    { account_id: "brk2", name: "Brokerage", mask: "4", type: "investment", subtype: "brokerage", balances: { current: 900, available: null, iso_currency_code: "USD" } },
  ] }));
  stub("transactions.sync", () => { throw new Error("transactionsSync should not run for investment-only items"); });
  const calls: any[] = [];
  let pages = [[invTx("v1", "cma"), invTx("v2", "cma")], [invTx("v3", "cma")]];
  stubPage("investments.getTransactions", (req: any) => {
    calls.push(req);
    const page = pages[req.options.offset === 0 ? 0 : 1];
    return { investment_transactions: page, total_investment_transactions: 3 };
  });

  const r1 = await syncItem({ item_id: "i2", access_token: "tok2", cursor: null });
  assert.equal(r1.ok, true);
  assert.deepEqual([r1.registerAccounts, r1.balanceOnlyAccounts, r1.added], [1, 1, 3]);
  assert.deepEqual(calls.map((c) => [c.options.account_ids, c.options.offset]), [[["cma", "brk2"], 0], [["cma", "brk2"], 2]]);
  const reg = (db.prepare("SELECT category, amount, pending FROM transactions WHERE transaction_id = 'v1'").get() as any);
  assert.deepEqual({ ...reg }, { category: "deposit", amount: -100, pending: 0 });
  const synced = (db.prepare("SELECT inv_activity_synced FROM accounts WHERE account_id = 'cma'").get() as any).inv_activity_synced;
  assert.match(synced, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal((db.prepare("SELECT inv_activity_synced FROM accounts WHERE account_id = 'brk2'").get() as any).inv_activity_synced, synced);
  const act = db.prepare("SELECT type, subtype, amount FROM investment_transactions WHERE investment_transaction_id = 'v1'").get() as any;
  assert.deepEqual({ ...act }, { type: "cash", subtype: "deposit", amount: -100 });

  // Later syncs re-read a 30-day window and drop what Plaid no longer returns.
  calls.length = 0;
  db.prepare("UPDATE investment_transactions SET date = ? WHERE investment_transaction_id IN ('v1','v2','v3')").run(synced);
  pages = [[invTx("v1", "cma", synced)], []];
  stubPage("investments.getTransactions", (req: any) => { calls.push(req); return { investment_transactions: pages[0], total_investment_transactions: 1 }; });
  const r2 = await syncItem({ item_id: "i2", access_token: "tok2", cursor: null });
  assert.deepEqual([r2.added, r2.removed], [0, 2]);
  assert.equal(calls[0].start_date, new Date(Date.parse(synced) - 30 * 86_400_000).toISOString().slice(0, 10));
  assert.deepEqual(db.prepare("SELECT transaction_id FROM transactions WHERE account_id = 'cma'").all().map((r: any) => r.transaction_id), ["v1"]);
  assert.deepEqual(db.prepare("SELECT investment_transaction_id AS id FROM investment_transactions WHERE account_id = 'cma'").all().map((r: any) => r.id), ["v1"]);
});

test("a brokerage account switched on manually gets a register; PRODUCT_NOT_READY is not a failure", async () => {
  db.prepare("UPDATE accounts SET register_override = 1 WHERE account_id = 'brk2'").run();
  db.prepare("UPDATE accounts SET register_override = 0 WHERE account_id = 'cma'").run();
  // brk2's older activity was stored before its register was on; the register gets all of it.
  db.prepare("INSERT INTO investment_transactions (investment_transaction_id, account_id, date, type, subtype, amount) VALUES ('old', 'brk2', '2025-01-02', 'cash', 'dividend', -5)").run();
  const seen: string[][] = [];
  stubPage("investments.getTransactions", (req: any) => { seen.push(req.options.account_ids); return { investment_transactions: [invTx("v9", "brk2")], total_investment_transactions: 1 }; });
  const r = await syncItem({ item_id: "i2", access_token: "tok2", cursor: null });
  assert.equal(r.ok, true);
  assert.deepEqual(seen, [["cma", "brk2"]]);
  assert.deepEqual([r.registerAccounts, r.balanceOnlyAccounts], [1, 1]);
  assert.deepEqual(db.prepare("SELECT transaction_id, category FROM transactions WHERE account_id = 'brk2' ORDER BY date").all().map((r: any) => ({ ...r })),
    [{ transaction_id: "old", category: "dividend" }, { transaction_id: "v9", category: "deposit" }]);

  fail("investments.getTransactions", plaidFailure("PRODUCT_NOT_READY"));
  const r2 = await syncItem({ item_id: "i2", access_token: "tok2", cursor: null });
  assert.equal(r2.ok, true);
});

test("holdings: stored per account with the fresher price, lots added up, snapshots recorded, kept when unavailable", async () => {
  db.exec(`INSERT INTO items (item_id, access_token, institution) VALUES ('i3','tok3','Fidelity')`);
  stub("accounts.get", () => ({ accounts: [
    { account_id: "ira", name: "IRA", mask: "5", type: "investment", subtype: "ira", balances: { current: 3000, available: null, iso_currency_code: "USD" } },
  ] }));
  const holding = (security_id: string, quantity: number, price: number, cost_basis: number | null, asOf = "2026-10-20") =>
    ({ account_id: "ira", security_id, quantity, institution_price: price, institution_price_as_of: asOf, institution_value: quantity * price, cost_basis, iso_currency_code: "USD" });
  stub("investments.getHoldings", () => ({
    holdings: [holding("vti", 10, 200, 1500), holding("vti", 2, 200, 300), holding("mmf", 500, 1, 500, "2026-10-01"), holding("old", 1, 50, null, "2026-10-01")],
    securities: [
      { security_id: "vti", name: "Vanguard Total Stock Market ETF", ticker_symbol: "VTI", type: "etf", close_price: 199, close_price_as_of: "2026-10-19" },
      { security_id: "mmf", name: "Money Market", ticker_symbol: "SPAXX", type: "mutual fund", is_cash_equivalent: true, close_price: 1, close_price_as_of: "2026-10-21" },
      { security_id: "old", name: "Old Fund", ticker_symbol: null, type: "mutual fund", close_price: 55, close_price_as_of: "2026-10-21" },
    ],
  }));
  const r = await syncItem({ item_id: "i3", access_token: "tok3", cursor: null });
  assert.equal(r.ok, true);
  assert.equal(r.holdings, 4);
  const rows = Object.fromEntries(db.prepare("SELECT * FROM holdings WHERE account_id = 'ira'").all().map((h: any) => [h.security_id, h]));
  assert.deepEqual([rows.vti.quantity, rows.vti.value, rows.vti.cost_basis, rows.vti.price], [12, 2400, 1800, 200]);   // broker price is newer than the close
  assert.deepEqual([rows.old.price, rows.old.price_as_of, rows.old.value], [55, "2026-10-21", 55]);                    // the close is newer
  assert.deepEqual([rows.mmf.is_cash, rows.mmf.price, rows.mmf.price_as_of], [1, 1, "2026-10-01"]);                   // cash keeps the broker's price
  const today = new Date().toISOString().slice(0, 10);
  assert.deepEqual(db.prepare("SELECT date, balance FROM balance_history WHERE account_id = 'ira'").all().map((r: any) => ({ ...r })), [{ date: today, balance: 3000 }]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM holding_history WHERE account_id = 'ira' AND date = ?").get(today) as any).n, 3);

  // A second sync the same day replaces today's snapshot rather than adding to it.
  await syncItem({ item_id: "i3", access_token: "tok3", cursor: null });
  const snap = db.prepare("SELECT value, cost_basis FROM holding_history WHERE account_id = 'ira' AND security_id = 'vti'").get() as any;
  assert.deepEqual([snap.value, snap.cost_basis], [2400, 1800]);

  // Holdings not available (still loading, no consent...) keep what was stored and don't fail the sync.
  fail("investments.getHoldings", plaidFailure("PRODUCT_NOT_READY"));
  const r2 = await syncItem({ item_id: "i3", access_token: "tok3", cursor: null });
  assert.deepEqual([r2.ok, r2.holdings], [true, 0]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM holdings WHERE account_id = 'ira'").get() as any).n, 3);

  // Any other Plaid error fails the sync like other phases do.
  fail("investments.getHoldings", plaidFailure("INTERNAL_SERVER_ERROR"));
  const r3 = await syncItem({ item_id: "i3", access_token: "tok3", cursor: null });
  assert.equal(r3.ok, false);
  assert.match(r3.error!, /INTERNAL_SERVER_ERROR/);
});

test("missing quantities, prices and amounts from the institution don't fail the sync", async () => {
  db.exec(`INSERT INTO items (item_id, access_token, institution) VALUES ('i4','tok4','Vanguard')`);
  stub("accounts.get", () => ({ accounts: [
    { account_id: "roth", name: "Roth", mask: "6", type: "investment", subtype: "roth", balances: { current: 900, available: null, iso_currency_code: "USD" } },
  ] }));
  const base = { account_id: "roth", institution_price_as_of: "2026-10-20", cost_basis: null, iso_currency_code: "USD" };
  stub("investments.getHoldings", () => ({
    holdings: [
      { ...base, security_id: "a", quantity: 3, institution_price: 100, institution_value: null },   // value from quantity × price
      { ...base, security_id: "b", quantity: null, institution_price: 10, institution_value: 600 }, // no quantity: skipped
      { ...base, security_id: "c", quantity: 5, institution_price: null, institution_value: null }, // no value: skipped
    ],
    securities: [{ security_id: "a", type: "etf" }, { security_id: "b", type: "etf" }, { security_id: "c", type: "etf" }],
  }));
  stubPage("investments.getTransactions", () => ({ investment_transactions: [
    { investment_transaction_id: "n1", account_id: "roth", date: "2026-10-02", name: null, type: "buy", subtype: "buy", amount: null, quantity: 1, price: 100, security_id: "a" },
  ], total_investment_transactions: 1 }));
  const r = await syncItem({ item_id: "i4", access_token: "tok4", cursor: null });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(db.prepare("SELECT security_id, quantity, value FROM holdings WHERE account_id = 'roth'").all().map((h: any) => ({ ...h })),
    [{ security_id: "a", quantity: 3, value: 300 }]);
  assert.equal((db.prepare("SELECT amount FROM investment_transactions WHERE investment_transaction_id = 'n1'").get() as any).amount, 0);
  stubPage("investments.getTransactions", () => ({ investment_transactions: [], total_investment_transactions: 0 }));
});

test("items without investment accounts never call the holdings endpoint", async () => {
  stub("accounts.get", () => ({ accounts: [
    { account_id: "cash", name: "Checking", mask: "1", type: "depository", subtype: "checking", balances: { current: 10, available: 9, iso_currency_code: "USD" } },
  ] }));
  stub("transactions.sync", () => ({ added: [], modified: [], removed: [], has_more: false, next_cursor: "c2" }));
  fail("investments.getHoldings", async () => { throw new Error("should not be called"); });
  const r = await syncItem({ item_id: "i1", access_token: "tok", cursor: "c1" });
  assert.equal(r.ok, true);
});
