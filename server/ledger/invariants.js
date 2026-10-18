// Read-only checks that prove the books are internally consistent. Used by tests, the rebuild script and the start-up self-check.

export async function verifyLedger(queryable) {
  const unbalancedTransactions = (await queryable.query(
    'SELECT transaction_id AS "transactionId", SUM(amount_minor)::bigint AS total FROM ledger_entries GROUP BY transaction_id HAVING SUM(amount_minor) <> 0')).rows;

  // Cached account balance and sequence must equal what the entries add up to, and the sequence must have no gaps.
  const accountMismatches = (await queryable.query(
    `SELECT a.id, a.kind, a.balance_minor AS cached, COALESCE(s.total, 0) AS derived, a.last_seq AS "cachedSeq", COALESCE(s.max_seq, 0) AS "derivedSeq", COALESCE(s.n, 0) AS entries
       FROM ledger_accounts a
       LEFT JOIN (SELECT account_id, SUM(amount_minor) AS total, MAX(seq) AS max_seq, COUNT(seq) AS n FROM ledger_entries GROUP BY account_id) s ON s.account_id = a.id
      WHERE a.kind IN ('user_available', 'user_held')
        AND (a.balance_minor <> COALESCE(s.total, 0) OR a.last_seq <> COALESCE(s.max_seq, 0) OR a.last_seq <> COALESCE(s.n, 0))`)).rows;

  const walletMismatches = (await queryable.query(
    `SELECT w.id, w.balance_minor AS "cachedAvailable", av.balance_minor AS "ledgerAvailable", w.held_minor AS "cachedHeld", hd.balance_minor AS "ledgerHeld"
       FROM wallets w
       LEFT JOIN ledger_accounts av ON av.wallet_id = w.id AND av.kind = 'user_available'
       LEFT JOIN ledger_accounts hd ON hd.wallet_id = w.id AND hd.kind = 'user_held'
      WHERE av.id IS NULL OR hd.id IS NULL OR w.balance_minor <> av.balance_minor OR w.held_minor <> hd.balance_minor`)).rows;

  // Each user entry's balance_after must equal the running sum in sequence order.
  const chainBreaks = (await queryable.query(
    `SELECT id, "accountId", seq FROM (
       SELECT e.id, e.account_id AS "accountId", e.seq, e.balance_after_minor,
              SUM(e.amount_minor) OVER (PARTITION BY e.account_id ORDER BY e.seq) AS running
         FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id WHERE a.kind IN ('user_available', 'user_held')) x
      WHERE balance_after_minor IS DISTINCT FROM running LIMIT 50`)).rows;

  // A transaction's current state must be the last state in its history.
  const stateDrift = (await queryable.query(
    `SELECT t.id, t.state, last.to_state AS "lastEventState" FROM financial_transactions t
       JOIN LATERAL (SELECT to_state FROM financial_transaction_events e WHERE e.transaction_id = t.id ORDER BY e.id DESC LIMIT 1) last ON true
      WHERE last.to_state <> t.state LIMIT 50`)).rows;

  const ok = [unbalancedTransactions, accountMismatches, walletMismatches, chainBreaks, stateDrift].every((list) => list.length === 0);
  return { ok, unbalancedTransactions, accountMismatches, walletMismatches, chainBreaks, stateDrift };
}

/** Recomputes a wallet from its entries alone. Compare with the cached columns to prove nothing drifted. */
export async function rebuildWalletFromLedger(queryable, walletId) {
  const result = await queryable.query(
    `SELECT COALESCE(SUM(e.amount_minor) FILTER (WHERE a.kind = 'user_available'), 0) AS available,
            COALESCE(SUM(e.amount_minor) FILTER (WHERE a.kind = 'user_held'), 0) AS held,
            COALESCE(MAX(e.seq) FILTER (WHERE a.kind = 'user_available'), 0) AS "lastSeq"
       FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id WHERE a.wallet_id = $1`, [walletId]);
  const row = result.rows[0];
  return { availableMinor: Number(row.available), heldMinor: Number(row.held), lastSeq: Number(row.lastSeq) };
}

/** Net position per system account, derived from entries. The provider clearing account should mirror what the provider owes or holds. */
export async function systemAccountBalances(queryable) {
  const result = await queryable.query(
    `SELECT a.id, a.kind, a.provider, COALESCE(SUM(e.amount_minor), 0)::bigint AS balance
       FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id WHERE a.kind LIKE 'system\\_%' GROUP BY a.id ORDER BY a.id`);
  return result.rows.map((row) => ({ ...row, balance: Number(row.balance) }));
}
