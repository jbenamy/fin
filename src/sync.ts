import type { Plaid } from "plaid";
import { DAY_MS, isoDate } from "./dates.js";
import { db, transaction } from "./db.js";
import { invalidatePlaidStatus } from "./plaidStatus.js";
import { plaid, plaidError } from "./plaid.js";
import type { ItemRow } from "./types.js";

export type SyncItem = Pick<ItemRow, "item_id" | "access_token" | "cursor">;

type Phase = "balances" | "transactions" | "holdings";
export type SyncEvent =
  | { event: "start"; institutions: string[] }
  | { event: "item_start"; institution: string }
  | { event: "phase"; institution: string; phase: Phase; detail: string }
  | { event: "item_done"; result: SyncResult }
  | { event: "done"; results: SyncResult[] };
export type Progress = (e: SyncEvent) => void;

export interface SyncResult {
  institution: string; ok: boolean; error?: string;
  accounts: number; registerAccounts: number; balanceOnlyAccounts: number;
  added: number; modified: number; removed: number; holdings: number;
}

const upsertAccount = db.prepare(`
  INSERT INTO accounts (account_id, item_id, name, mask, type, subtype, current_balance, available_balance, currency, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(account_id) DO UPDATE SET name=excluded.name, mask=excluded.mask, type=excluded.type,
    subtype=excluded.subtype, current_balance=excluded.current_balance,
    available_balance=excluded.available_balance, currency=excluded.currency, updated_at=excluded.updated_at`);
const upsertTx = db.prepare(`
  INSERT INTO transactions (transaction_id, account_id, date, name, merchant, category, amount, pending)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(transaction_id) DO UPDATE SET account_id=excluded.account_id, date=excluded.date, name=excluded.name,
    merchant=excluded.merchant, category=excluded.category, amount=excluded.amount, pending=excluded.pending`);
const deleteTx = db.prepare("DELETE FROM transactions WHERE transaction_id = ?");
const snapshotBalance = db.prepare("INSERT OR REPLACE INTO balance_history (account_id, date, balance) VALUES (?, ?, ?)");

/** "?,?,?" for an SQL IN list of `ids`. */
const placeholders = (ids: string[]) => ids.map(() => "?").join(",");

interface Registers {
  /** Accounts whose transactions come from /transactions/sync. */
  cash: Set<string>;
  /** Investment accounts with a register (e.g. cash management): their activity is copied into transactions. */
  investment: Set<string>;
}
/** Every live investment account, with the date its activity was last fetched. */
type InvestmentAccount = { account_id: string; inv_activity_synced: string | null };

async function syncBalances(item: SyncItem): Promise<{ registers: Registers; investmentAccounts: InvestmentAccount[]; total: number }> {
  const data = await plaid.accounts.get({ access_token: item.access_token });
  const now = new Date().toISOString(), today = isoDate();
  transaction(() => {
    for (const a of data.accounts) {
      upsertAccount.run(
        a.account_id, item.item_id, a.official_name ?? a.name, a.mask ?? null, a.type, a.subtype ?? null,
        a.balances.current ?? null, a.balances.available ?? null, a.balances.iso_currency_code ?? "USD", now,
      );
      snapshotBalance.run(a.account_id, today, a.balances.current ?? null);
    }
  });
  // account_view decides which accounts have a register (most investment accounts show a balance only).
  // Only accounts Plaid still returns: a closed account left in the database would be rejected in account_ids.
  const live = new Set(data.accounts.map((a) => a.account_id));
  const rows = (db.prepare("SELECT account_id, type, register, inv_activity_synced FROM account_view WHERE item_id = ?")
    .all(item.item_id) as { account_id: string; type: string; register: number; inv_activity_synced: string | null }[])
    .filter((r) => live.has(r.account_id));
  const registerIds = (list: typeof rows) => new Set(list.filter((r) => r.register === 1).map((r) => r.account_id));
  const investmentAccounts = rows.filter((r) => r.type === "investment");
  return {
    registers: { cash: registerIds(rows.filter((r) => r.type !== "investment")), investment: registerIds(investmentAccounts) },
    investmentAccounts, total: data.accounts.length,
  };
}

async function syncTransactions(item: SyncItem, registerAccounts: Set<string>, onFetched: (n: number) => void) {
  const saved = item.cursor ?? undefined;
  for (;;) {
    const added: Plaid.Transaction[] = [], modified: Plaid.Transaction[] = [];
    const removed: Plaid.RemovedTransaction[] = [];
    let next = saved, more = true;
    try {
      while (more) {
        const data = await plaid.transactions.sync({ access_token: item.access_token, cursor: next, count: 500 });
        added.push(...data.added); modified.push(...data.modified); removed.push(...data.removed);
        more = data.has_more; next = data.next_cursor;
        onFetched(added.length + modified.length + removed.length);
      }
    } catch (e) {
      // Data changed mid-pagination: restart from the last saved cursor.
      if (plaidError(e)?.error_code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION") continue;
      throw e;
    }
    const keep = (t: Plaid.Transaction) => registerAccounts.has(t.account_id);
    transaction(() => {
      for (const t of [...added, ...modified]) {
        if (!keep(t)) continue;
        upsertTx.run(
          t.transaction_id, t.account_id, t.date, t.name, t.merchant_name ?? null,
          t.personal_finance_category?.primary ?? null, t.amount, t.pending ? 1 : 0,
        );
      }
      for (const r of removed) deleteTx.run(r.transaction_id!);
      db.prepare("UPDATE items SET cursor = ? WHERE item_id = ?").run(next ?? null, item.item_id);
    });
    return { added: added.filter(keep).length, modified: modified.filter(keep).length, removed: removed.length };
  }
}

const upsertInvTx = db.prepare(`
  INSERT OR REPLACE INTO investment_transactions (investment_transaction_id, account_id, date, name, type, subtype, amount, quantity, price, fees, security_id, currency)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

/**
 * Activity in every investment account (buys, sells, dividends, contributions...) from /investments/transactions/get:
 * the full history (Plaid keeps 24 months) the first time, then the last 30 days so late corrections and
 * cancellations land. The window is replaced as a whole. Accounts with a register (cash management) get their
 * activity copied into transactions; /transactions/sync never covers investment accounts.
 * Returns null when investments data isn't available for the Item (INVESTMENTS_UNAVAILABLE).
 */
async function syncInvestmentTransactions(item: SyncItem, accounts: InvestmentAccount[], registers: Set<string>, onFetched: (n: number) => void) {
  const now = Date.now(), end = isoDate(now);
  const start = isoDate(Math.min(...accounts.map((a) => a.inv_activity_synced ? Date.parse(a.inv_activity_synced) - 30 * DAY_MS : now - 730 * DAY_MS)));
  const ids = accounts.map((a) => a.account_id);
  const fetched: Plaid.InvestmentTransaction[] = [];
  try {
    // Offset pages until total_investment_transactions is reached. Not the SDK's page iterator: it stops at the
    // first page shorter than count, and Plaid can return a short page before the end.
    for (let total = Infinity; fetched.length < total;) {
      const { response } = await plaid.investments.getTransactions({
        access_token: item.access_token, start_date: start, end_date: end,
        options: { account_ids: ids, count: 500, offset: fetched.length },
      });
      fetched.push(...response.investment_transactions);
      total = response.total_investment_transactions;
      onFetched(fetched.length);
      if (response.investment_transactions.length === 0) break;
    }
  } catch (e) {
    // Right after Link the data may still be loading, or the Item has no Investments consent: keep what's stored.
    if (INVESTMENTS_UNAVAILABLE.has(plaidError(e)?.error_code ?? "")) return null;
    throw e;
  }
  const inList = placeholders(ids), reg = [...registers], regList = placeholders(reg);
  const registerIds = () => new Set((db.prepare(`SELECT transaction_id FROM transactions WHERE account_id IN (${regList})`)
    .all(...reg) as { transaction_id: string }[]).map((r) => r.transaction_id));
  const before = registerIds();
  transaction(() => {
    db.prepare(`DELETE FROM investment_transactions WHERE account_id IN (${inList}) AND date >= ?`).run(...ids, start);
    for (const t of fetched) {
      upsertInvTx.run(
        t.investment_transaction_id, t.account_id, t.date, t.name ?? null, t.type ?? null, t.subtype ?? null, t.amount ?? 0,
        t.quantity ?? null, t.price ?? null, t.fees ?? null, t.security_id ?? null, t.iso_currency_code ?? t.unofficial_currency_code ?? null,
      );
    }
    db.prepare(`UPDATE accounts SET inv_activity_synced = ? WHERE account_id IN (${inList})`).run(end, ...ids);
    if (reg.length) {
      // Registers are rebuilt from the stored activity, so one switched on later gets its full history.
      // Same sign convention as /transactions/sync: positive = money out. The subtype (deposit, dividend, buy…) is the category.
      db.prepare(`DELETE FROM transactions WHERE account_id IN (${regList})`).run(...reg);
      db.prepare(`INSERT INTO transactions (transaction_id, account_id, date, name, merchant, category, amount, pending)
        SELECT investment_transaction_id, account_id, date, COALESCE(name, ''), NULL, COALESCE(subtype, type), amount, 0
        FROM investment_transactions WHERE account_id IN (${regList})`).run(...reg);
    }
  });
  const after = registerIds();
  return { added: [...after].filter((id) => !before.has(id)).length, removed: [...before].filter((id) => !after.has(id)).length };
}

// Plaid errors that mean "no investments data for this Item right now", not a failed sync: data still loading after
// Link, the institution or Item doesn't offer Investments, or the Item was linked without Investments consent.
const INVESTMENTS_UNAVAILABLE = new Set([
  "PRODUCT_NOT_READY", "PRODUCTS_NOT_SUPPORTED", "NO_INVESTMENT_ACCOUNTS", "ADDITIONAL_CONSENT_REQUIRED", "INVALID_PRODUCT", "CONSENT_NOT_GRANTED",
]);

const isCash = (s: Plaid.Security | undefined) => !!s?.is_cash_equivalent || s?.type === "cash";

/**
 * Price and value of a position: the broker's, unless the security's market close is more recent (cash is always the
 * broker's). Plaid can return null quantity, price or value when the institution doesn't provide them; value is then
 * quantity × price if both are known, else null.
 */
function pricing(h: Plaid.Holding & { quantity: number }, s: Plaid.Security | undefined) {
  const brokerAsOf = h.institution_price_as_of ?? h.institution_price_datetime?.slice(0, 10) ?? null;
  const close = s?.close_price, closeAsOf = s?.close_price_as_of ?? null;
  if (!isCash(s) && close != null && closeAsOf && (!brokerAsOf || closeAsOf > brokerAsOf)) {
    return { price: close, asOf: closeAsOf, value: h.quantity * close };
  }
  const price = h.institution_price;
  return { price, asOf: brokerAsOf, value: h.institution_value ?? (price != null ? h.quantity * price : null) };
}

/**
 * Positions in the Item's investment accounts, from /investments/holdings/get (one call returns every account with
 * its securities). Replaces the Item's stored holdings and records today's snapshot. When holdings are unavailable
 * (INVESTMENTS_UNAVAILABLE) the previous holdings are kept and null is returned.
 */
async function syncHoldings(item: SyncItem, accountIds: string[]): Promise<number | null> {
  let holdings: Plaid.Holding[], securities: Plaid.Security[];
  try {
    ({ holdings, securities } = await plaid.investments.getHoldings({ access_token: item.access_token }));
  } catch (e) {
    if (INVESTMENTS_UNAVAILABLE.has(plaidError(e)?.error_code ?? "")) return null;
    throw e;
  }
  const byId = new Map(securities.map((s) => [s.security_id, s]));
  const today = isoDate(), inList = placeholders(accountIds);
  // A security can appear twice in one account (e.g. separate lots): add them up. Unknown cost basis stays unknown.
  const upsert = db.prepare(`
    INSERT INTO holdings (account_id, security_id, name, ticker, security_type, sector, is_cash, quantity, price, price_as_of, value, cost_basis, vested_value, currency)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, security_id) DO UPDATE SET quantity = quantity + excluded.quantity, value = value + excluded.value,
      cost_basis = cost_basis + excluded.cost_basis, vested_value = vested_value + excluded.vested_value`);
  transaction(() => {
    db.prepare(`DELETE FROM holdings WHERE account_id IN (${inList})`).run(...accountIds);
    db.prepare(`DELETE FROM holding_history WHERE account_id IN (${inList}) AND date = ?`).run(...accountIds, today);
    for (const h of holdings) {
      // A position without a quantity or a value can't be shown or counted in totals: leave it out.
      if (h.quantity == null) continue;
      const s = byId.get(h.security_id), p = pricing({ ...h, quantity: h.quantity }, s);
      if (p.value == null) continue;
      upsert.run(
        h.account_id, h.security_id, s?.name ?? null, s?.ticker_symbol ?? null, s?.type ?? null, s?.sector ?? null,
        isCash(s) ? 1 : 0, h.quantity, p.price, p.asOf, p.value, h.cost_basis ?? null,
        h.vested_value ?? null, h.iso_currency_code ?? "USD",
      );
    }
    db.prepare(`INSERT INTO holding_history (account_id, security_id, date, ticker, name, quantity, price, value, cost_basis)
      SELECT account_id, security_id, ?, ticker, name, quantity, price, value, cost_basis FROM holdings WHERE account_id IN (${inList})`).run(today, ...accountIds);
  });
  return holdings.length;
}

export async function syncItem(item: SyncItem, onProgress: Progress = () => {}): Promise<SyncResult> {
  const institution = (db.prepare("SELECT institution FROM items WHERE item_id = ?").get(item.item_id) as { institution: string } | undefined)?.institution ?? "Unknown";
  const result: SyncResult = { institution, ok: true, accounts: 0, registerAccounts: 0, balanceOnlyAccounts: 0, added: 0, modified: 0, removed: 0, holdings: 0 };
  const phase = (p: Phase, detail: string) => onProgress({ event: "phase", institution, phase: p, detail });
  onProgress({ event: "item_start", institution });
  try {
    phase("balances", "Fetching accounts and balances…");
    const { registers, investmentAccounts, total } = await syncBalances(item);
    const withRegister = registers.cash.size + registers.investment.size;
    result.accounts = total; result.registerAccounts = withRegister; result.balanceOnlyAccounts = total - withRegister;
    phase("balances", `${total} account${total === 1 ? "" : "s"} updated`);
    if (registers.cash.size > 0) {
      phase("transactions", "Fetching transactions…");
      Object.assign(result, await syncTransactions(item, registers.cash, (n) => phase("transactions", `${n} transaction changes fetched…`)));
    }
    if (investmentAccounts.length > 0) {
      phase("transactions", "Fetching investment activity…");
      const inv = await syncInvestmentTransactions(item, investmentAccounts, registers.investment, (n) => phase("transactions", `${n} investment transactions fetched…`));
      if (inv) { result.added += inv.added; result.removed += inv.removed; }
      phase("holdings", "Fetching investment holdings…");
      result.holdings = (await syncHoldings(item, investmentAccounts.map((a) => a.account_id))) ?? 0;
    }
    db.prepare("UPDATE items SET last_synced = ?, last_error = NULL WHERE item_id = ?").run(new Date().toISOString(), item.item_id);
  } catch (e) {
    const p = plaidError(e);
    const msg = p?.error_code ? `${p.error_code}: ${p.error_message}` : String(e);
    db.prepare("UPDATE items SET last_error = ? WHERE item_id = ?").run(msg, item.item_id);
    console.error(`sync failed for ${item.item_id}: ${msg}`);
    result.ok = false; result.error = msg;
  }
  invalidatePlaidStatus(item.item_id);
  onProgress({ event: "item_done", result });
  return result;
}

let running = false;
export const isSyncRunning = () => running;

/** Sync every linked Item, one at a time. Only one run at a time (cron and button share this guard). */
export async function syncAll(onProgress: Progress = () => {}): Promise<SyncResult[]> {
  if (running) throw new Error("A sync is already running");
  running = true;
  try {
    const items = db.prepare("SELECT item_id, access_token, cursor, institution FROM items").all() as unknown as (SyncItem & { institution: string })[];
    onProgress({ event: "start", institutions: items.map((i) => i.institution) });
    const results: SyncResult[] = [];
    for (const item of items) results.push(await syncItem(item, onProgress));
    onProgress({ event: "done", results });
    console.log(`synced ${items.length} item(s) at ${new Date().toISOString()}`);
    return results;
  } finally { running = false; }
}
