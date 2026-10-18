// The only module allowed to change money. Everything here takes a pg client that is already inside a transaction
// (the caller owns BEGIN/COMMIT), so a money movement commits or rolls back together with the bet, payment intent or
// settlement that caused it.
//
// Lock order, always: domain row (bet / payment intent) -> wallet row -> financial_transactions row -> user accounts.
// The wallet is locked *before* a transaction row is inserted or read: inserting a row that references the wallet takes
// a shared key lock on it, and upgrading that to FOR UPDATE later deadlocks as soon as two requests race.
import { LedgerError, insufficientFunds, illegalTransition, unbalanced } from './errors.js';
import { canTransition, TX_ACTOR, TX_KIND, TX_STATE } from './transitions.js';
import { ensureWalletAccounts, isProduction, systemAccountId, userAccountId, USER_AVAILABLE, USER_HELD } from './accounts.js';

export const FAKE_SIGNUP_FUNDING_MINOR = 100_000; // ETB 1,000.00 of fake money for new development wallets

const USER_LEGS = new Set([USER_AVAILABLE, USER_HELD]);

async function lockWallet(client, walletId) {
  const wallet = await client.query('SELECT id FROM wallets WHERE id = $1 FOR UPDATE', [walletId]);
  if (!wallet.rows[0]) throw new LedgerError('Wallet not found.', { statusCode: 404, code: 'not_found' });
}

export function mapTransaction(row) {
  if (!row) return null;
  return {
    id: row.id, userId: row.user_id, walletId: row.wallet_id, kind: row.kind, state: row.state,
    amountMinor: Number(row.amount_minor), currency: row.currency, idempotencyKey: row.idempotency_key,
    provider: row.provider, providerRef: row.provider_ref, betId: row.bet_id, intentId: row.intent_id,
    reversesTransactionId: row.reverses_transaction_id, createdAt: row.created_at, updatedAt: row.updated_at, stateChangedAt: row.state_changed_at,
  };
}

async function insertEvent(client, { transactionId, fromState, toState, reason, actor, providerEventHash, createdAt }) {
  await client.query(
    'INSERT INTO financial_transaction_events (transaction_id, from_state, to_state, reason, actor, provider_event_hash, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [transactionId, fromState, toState, reason, actor, providerEventHash || null, createdAt],
  );
}

// ---------------------------------------------------------------------------
// Wallets
// ---------------------------------------------------------------------------

/** Creates the wallet and its two accounts. New development wallets get fake signup money; production wallets start empty. */
export async function ensureWallet(client, { userId, walletId = `wallet-${userId}`, env = process.env, createdAt = new Date().toISOString() }) {
  const fund = isProduction(env) ? 0 : FAKE_SIGNUP_FUNDING_MINOR;
  const inserted = await client.query(
    `INSERT INTO wallets (id, user_id, currency, balance_minor, opening_balance_minor, held_minor) VALUES ($1,$2,'ETB',0,$3,0) ON CONFLICT (user_id) DO NOTHING RETURNING id`,
    [walletId, userId, fund],
  );
  if (!inserted.rows[0]) return { created: false, walletId };
  await ensureWalletAccounts(client, { walletId, userId });
  if (fund > 0) await devFund(client, { userId, walletId, amountMinor: fund, idempotencyKey: `signup:${walletId}`, type: 'opening_balance', description: 'Fake-money opening balance', createdAt, env });
  return { created: true, walletId };
}

/** Fake money for development and the simulation. Refused in production, and the source account does not exist there. */
export async function devFund(client, { userId, walletId, amountMinor, idempotencyKey, transactionId, entryId, type = 'adjustment_credit', description = 'Development funding', createdAt = new Date().toISOString(), env = process.env }) {
  if (isProduction(env)) throw new LedgerError('Fake-money funding is disabled in production.', { statusCode: 403, code: 'fake_funding_disabled' });
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) throw new LedgerError('Funding amount must be a positive integer.', { statusCode: 400, code: 'invalid_amount' });
  const opened = await openTransaction(client, { id: transactionId || `ftx-fund-${idempotencyKey}`, userId, walletId, kind: TX_KIND.DEV_FUNDING, amountMinor, idempotencyKey, createdAt });
  if (!opened.created && opened.tx.state === TX_STATE.SUCCEEDED) return { duplicate: true, tx: opened.tx, entries: [] };
  const result = await transition(client, opened.tx.id, TX_STATE.SUCCEEDED, {
    reason: description, createdAt,
    legs: [
      { account: 'fake_funding', amountMinor: -amountMinor, type, description },
      { account: USER_AVAILABLE, id: entryId, amountMinor, type, description },
    ],
  });
  return { duplicate: false, ...result };
}

export async function readWallet(queryable, userId) {
  const wallet = await queryable.query('SELECT id, user_id AS "userId", currency, balance_minor, held_minor, opening_balance_minor FROM wallets WHERE user_id = $1', [userId]);
  const row = wallet.rows[0];
  if (!row) return null;
  const pending = await queryable.query(
    `SELECT COALESCE(SUM(amount_minor) FILTER (WHERE kind = 'deposit' AND state = 'pending'), 0) AS pending_in,
            COALESCE(SUM(amount_minor) FILTER (WHERE kind = 'withdrawal' AND state IN ('held', 'submitted')), 0) AS pending_out
       FROM financial_transactions WHERE wallet_id = $1 AND state IN ('pending', 'held', 'submitted')`, [row.id]);
  const seq = await queryable.query(`SELECT last_seq FROM ledger_accounts WHERE id = $1`, [userAccountId(row.id, USER_AVAILABLE)]);
  const openItems = await countOpenReconciliation(queryable, row.userId);
  return {
    id: row.id, userId: row.userId, currency: row.currency,
    balanceMinor: Number(row.balance_minor), availableMinor: Number(row.balance_minor), heldMinor: Number(row.held_minor),
    pendingInMinor: Number(pending.rows[0].pending_in), pendingOutMinor: Number(pending.rows[0].pending_out),
    openingBalanceMinor: Number(row.opening_balance_minor), ledgerSeq: Number(seq.rows[0]?.last_seq || 0),
    openReconciliationItems: openItems, withdrawalsBlocked: openItems > 0,
  };
}

/** What the user sees as their statement: movements of spendable money. Held-bucket and counterparty legs are internal. */
export async function listUserLedger(queryable, userId) {
  const result = await queryable.query(
    `SELECT e.id, a.wallet_id AS "walletId", e.bet_id AS "betId", e.type, e.amount_minor, e.balance_after_minor, e.created_at, e.description
       FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
      WHERE a.user_id = $1 AND a.kind = 'user_available' AND e.type <> 'opening_balance'
      ORDER BY e.created_at DESC, e.seq DESC`, [userId]);
  return result.rows;
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

/** Creates a transaction in state `created`, or returns the one that already exists for this id / idempotency key / provider reference. */
export async function openTransaction(client, spec) {
  const { id, userId = null, walletId = null, kind, amountMinor, idempotencyKey = null, provider = null, providerRef = null, betId = null, intentId = null,
    reversesTransactionId = null, createdAt = new Date().toISOString(), actor = TX_ACTOR.SYSTEM, reason = '' } = spec;
  if (!id || !kind) throw new LedgerError('A transaction needs an id and a kind.', { statusCode: 500, code: 'invalid_transaction' });
  if (!Number.isInteger(amountMinor) || amountMinor < 0) throw new LedgerError('Transaction amount must be a non-negative integer of minor units.', { statusCode: 400, code: 'invalid_amount' });
  if (walletId) await lockWallet(client, walletId);
  const inserted = await client.query(
    `INSERT INTO financial_transactions (id,user_id,wallet_id,kind,state,amount_minor,idempotency_key,provider,provider_ref,bet_id,intent_id,reverses_transaction_id,created_at,updated_at,state_changed_at)
     VALUES ($1,$2,$3,$4,'created',$5,$6,$7,$8,$9,$10,$11,$12,$12,$12) ON CONFLICT DO NOTHING RETURNING *`,
    [id, userId, walletId, kind, amountMinor, idempotencyKey, provider, providerRef, betId, intentId, reversesTransactionId, createdAt]);
  if (inserted.rows[0]) {
    await insertEvent(client, { transactionId: id, fromState: null, toState: TX_STATE.CREATED, reason, actor, createdAt });
    return { tx: mapTransaction(inserted.rows[0]), created: true };
  }
  const existing = await client.query(
    `SELECT * FROM financial_transactions WHERE id = $1
        OR ($2::text IS NOT NULL AND user_id = $3 AND kind = $4 AND idempotency_key = $2)
        OR ($5::text IS NOT NULL AND provider = $6 AND provider_ref = $5) LIMIT 1`,
    [id, idempotencyKey, userId, kind, providerRef, provider]);
  const tx = mapTransaction(existing.rows[0]);
  if (!tx || tx.kind !== kind || tx.userId !== userId || tx.amountMinor !== amountMinor) {
    throw new LedgerError('This idempotency key or reference was already used for a different transaction.', { statusCode: 409, code: 'idempotency_conflict' });
  }
  return { tx, created: false };
}

export async function getTransaction(queryable, id) {
  const result = await queryable.query('SELECT * FROM financial_transactions WHERE id = $1', [id]);
  return mapTransaction(result.rows[0]);
}

/**
 * Moves a transaction to `toState`, posting `legs` in the same database transaction.
 * Repeating a transition that already happened is a no-op (`duplicate: true`), which makes retries and replayed webhooks harmless.
 */
export async function transition(client, txId, toState, { actor = TX_ACTOR.SYSTEM, reason = '', legs = [], providerEventHash = null, providerRef = null, createdAt = new Date().toISOString() } = {}) {
  const peek = await client.query('SELECT wallet_id FROM financial_transactions WHERE id = $1', [txId]);
  if (!peek.rows[0]) throw new LedgerError(`Financial transaction ${txId} not found.`, { statusCode: 404, code: 'not_found' });
  if (peek.rows[0].wallet_id) await lockWallet(client, peek.rows[0].wallet_id);
  const found = await client.query('SELECT * FROM financial_transactions WHERE id = $1 FOR UPDATE', [txId]);
  const row = found.rows[0];
  if (row.state === toState) return { tx: mapTransaction(row), duplicate: true, entries: [] };
  if (!canTransition(row.kind, row.state, toState)) throw illegalTransition(row.kind, row.state, toState, txId);
  const entries = legs.length ? await postLegs(client, row, legs, createdAt, toState) : [];
  const updated = await client.query(
    'UPDATE financial_transactions SET state = $2, state_changed_at = $3, updated_at = $3, provider_ref = COALESCE($4, provider_ref) WHERE id = $1 RETURNING *',
    [txId, toState, createdAt, providerRef]);
  await insertEvent(client, { transactionId: txId, fromState: row.state, toState, reason, actor, providerEventHash, createdAt });
  return { tx: mapTransaction(updated.rows[0]), duplicate: false, entries };
}

async function postLegs(client, txRow, legs, createdAt, toState) {
  const total = legs.reduce((sum, leg) => sum + leg.amountMinor, 0);
  for (const leg of legs) {
    if (!Number.isInteger(leg.amountMinor) || leg.amountMinor === 0) throw new LedgerError('Every ledger leg needs a non-zero integer amount.', { statusCode: 422, code: 'invalid_leg' });
    if (!leg.type) throw new LedgerError('Every ledger leg needs a type.', { statusCode: 500, code: 'invalid_leg' });
  }
  if (total !== 0) throw unbalanced(total);

  const hasUserLeg = legs.some((leg) => USER_LEGS.has(leg.account));
  let walletId = null;
  const state = new Map(); // account id -> { kind, balance, lastSeq, user }
  if (hasUserLeg) {
    walletId = txRow.wallet_id;
    if (!walletId) throw new LedgerError('A transaction with user legs needs a wallet.', { statusCode: 500, code: 'no_wallet' });
    await lockWallet(client, walletId);
    const accounts = await client.query('SELECT id, kind, balance_minor, last_seq FROM ledger_accounts WHERE id = ANY($1) ORDER BY id FOR UPDATE',
      [[userAccountId(walletId, USER_AVAILABLE), userAccountId(walletId, USER_HELD)]]);
    for (const account of accounts.rows) state.set(account.id, { user: true, balance: Number(account.balance_minor), lastSeq: Number(account.last_seq) });
    if (state.size !== 2) throw new LedgerError('Wallet accounts are missing.', { statusCode: 500, code: 'no_account' });
  }

  // Credits first, so an entry's balance_after is never lower than the final balance.
  const ordered = [...legs].map((leg, index) => ({ leg, index })).sort((a, b) => (b.leg.amountMinor > 0) - (a.leg.amountMinor > 0) || a.index - b.index);
  const entries = [];
  for (const { leg, index } of ordered) {
    const user = USER_LEGS.has(leg.account);
    const accountId = user ? userAccountId(walletId, leg.account) : await systemAccountId(client, leg.account);
    let balanceAfter = null;
    let seq = null;
    if (user) {
      const account = state.get(accountId);
      account.balance += leg.amountMinor;
      if (account.balance < 0) throw insufficientFunds(leg.insufficientMessage);
      account.lastSeq += 1;
      balanceAfter = account.balance;
      seq = account.lastSeq;
    }
    const entryId = leg.id || `${txRow.id}:${toState}:${index + 1}`;
    await client.query(
      `INSERT INTO ledger_entries (id, wallet_id, bet_id, type, amount_minor, balance_after_minor, created_at, description, account_id, transaction_id, seq)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [entryId, user ? walletId : null, leg.betId ?? txRow.bet_id, leg.type, leg.amountMinor, balanceAfter, createdAt, leg.description || '', accountId, txRow.id, seq]);
    entries.push({ id: entryId, accountKind: user ? leg.account : 'system', type: leg.type, amountMinor: leg.amountMinor, balanceAfterMinor: balanceAfter, description: leg.description || '', createdAt, betId: leg.betId ?? txRow.bet_id });
  }

  if (hasUserLeg) {
    for (const [accountId, account] of state) {
      await client.query('UPDATE ledger_accounts SET balance_minor = $2, last_seq = $3 WHERE id = $1', [accountId, account.balance, account.lastSeq]);
    }
    await client.query('UPDATE wallets SET balance_minor = $2, held_minor = $3 WHERE id = $1',
      [walletId, state.get(userAccountId(walletId, USER_AVAILABLE)).balance, state.get(userAccountId(walletId, USER_HELD)).balance]);
  }
  return entries;
}

/** Convenience for money movements that begin and end in one step (settlements, cash-outs, funding). */
export async function postImmediate(client, spec, { toState = TX_STATE.SUCCEEDED, legs, reason = '', actor = TX_ACTOR.SYSTEM }) {
  const opened = await openTransaction(client, { ...spec, actor, reason });
  if (!opened.created && opened.tx.state === toState) return { duplicate: true, tx: opened.tx, entries: [] };
  return transition(client, opened.tx.id, toState, { actor, reason, legs, createdAt: spec.createdAt });
}

// ---------------------------------------------------------------------------
// Reconciliation and webhook inbox
// ---------------------------------------------------------------------------

export async function openReconciliationItem(client, { id, transactionId = null, provider = null, providerRef = null, kind, detail = {} }) {
  const result = await client.query(
    `INSERT INTO reconciliation_items (id, transaction_id, provider, provider_ref, kind, detail) VALUES ($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [id, transactionId, provider, providerRef, kind, JSON.stringify(detail)]);
  return { created: Boolean(result.rows[0]), id };
}

/** Items that a human still has to look at for this user's payments. While any is open the user cannot start new withdrawals. */
export async function countOpenReconciliation(queryable, userId) {
  const result = await queryable.query(
    `SELECT COUNT(*)::int AS n FROM reconciliation_items r JOIN financial_transactions t ON t.id = r.transaction_id WHERE t.user_id = $1 AND r.status = 'open'`, [userId]);
  return result.rows[0].n;
}

export async function assertNoOpenReconciliation(queryable, userId) {
  if (await countOpenReconciliation(queryable, userId) > 0) {
    throw new LedgerError('Withdrawals are paused while a payment on your account is under review. Deposits and bets are not affected.', { statusCode: 409, code: 'reconciliation_open' });
  }
}

export async function listReconciliationItems(queryable, { status = 'open', limit = 100 } = {}) {
  const result = await queryable.query(
    `SELECT r.id, r.transaction_id AS "transactionId", t.user_id AS "userId", t.kind AS "transactionKind", t.state AS "transactionState", t.amount_minor AS "amountMinor",
            r.provider, r.provider_ref AS "providerRef", r.kind, r.status, r.detail, r.opened_at AS "openedAt", r.resolved_at AS "resolvedAt", r.resolved_by AS "resolvedBy"
       FROM reconciliation_items r LEFT JOIN financial_transactions t ON t.id = r.transaction_id WHERE r.status = $1 ORDER BY r.opened_at LIMIT $2`, [status, limit]);
  return result.rows.map((row) => ({ ...row, amountMinor: row.amountMinor == null ? null : Number(row.amountMinor) }));
}

/** Closes an item. It never moves money: an operator who decides a payment really succeeded or failed does that through a separate, audited posting. */
export async function resolveReconciliationItem(client, { id, resolution, resolvedBy, note }) {
  if (!['resolved', 'dismissed'].includes(resolution)) throw new LedgerError('Resolution must be "resolved" or "dismissed".', { statusCode: 400, code: 'invalid_resolution' });
  if (!resolvedBy) throw new LedgerError('An operator id is required.', { statusCode: 400, code: 'invalid_operator' });
  if (!String(note || '').trim()) throw new LedgerError('A note explaining the decision is required.', { statusCode: 400, code: 'note_required' });
  const result = await client.query(
    `UPDATE reconciliation_items SET status = $2, resolved_at = now(), resolved_by = $3, detail = detail || jsonb_build_object('resolutionNote', $4::text)
      WHERE id = $1 AND status = 'open' RETURNING id`, [id, resolution, resolvedBy, String(note).trim().slice(0, 500)]);
  if (!result.rows[0]) {
    const exists = await client.query('SELECT status FROM reconciliation_items WHERE id = $1', [id]);
    if (!exists.rows[0]) throw new LedgerError('Reconciliation item not found.', { statusCode: 404, code: 'not_found' });
    return { id, alreadyClosed: true, status: exists.rows[0].status };
  }
  return { id, alreadyClosed: false, status: resolution };
}

/** Parks a transaction for a human: moves it to reconciliation_required when the graph allows it, always opens an item. */
export async function flagForReconciliation(client, txId, { itemId, kind, detail = {}, reason = '', actor = TX_ACTOR.PROVIDER, providerEventHash = null }) {
  const tx = await getTransaction(client, txId);
  if (!tx) throw new LedgerError(`Financial transaction ${txId} not found.`, { statusCode: 404, code: 'not_found' });
  let moved = false;
  if (canTransition(tx.kind, tx.state, TX_STATE.RECONCILIATION_REQUIRED)) {
    await transition(client, txId, TX_STATE.RECONCILIATION_REQUIRED, { reason: reason || kind, actor, providerEventHash });
    moved = true;
  }
  const item = await openReconciliationItem(client, { id: itemId, transactionId: txId, provider: tx.provider, providerRef: tx.providerRef, kind, detail });
  return { moved, item };
}

/** Records a provider event. `first: false` means we have seen this exact event; `processed` says whether we finished handling it last time. */
export async function recordWebhook(queryable, { provider, eventHash, signatureValid }) {
  const result = await queryable.query(
    'INSERT INTO webhook_inbox (provider, event_hash, signature_valid) VALUES ($1,$2,$3) ON CONFLICT (provider, event_hash) DO NOTHING RETURNING id', [provider, eventHash, signatureValid]);
  if (result.rows[0]) return { first: true, id: result.rows[0].id, processed: false };
  const existing = await queryable.query('SELECT id, processed_at FROM webhook_inbox WHERE provider = $1 AND event_hash = $2', [provider, eventHash]);
  return { first: false, id: existing.rows[0]?.id ?? null, processed: Boolean(existing.rows[0]?.processed_at) };
}

export async function finishWebhook(queryable, id, { result, transactionId = null }) {
  if (id == null) return;
  await queryable.query('UPDATE webhook_inbox SET processed_at = now(), result = $2, transaction_id = $3 WHERE id = $1', [id, result, transactionId]);
}
