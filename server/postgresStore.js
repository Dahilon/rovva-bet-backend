import { Pool } from 'pg';
import { fromMinorUnits } from '../src/domain/money.js';

function mapBet(row) {
  if (!row) return null;
  return {
    ...row,
    odds: Number(row.odds),
    stakeMinor: Number(row.stake_minor),
    potentialReturnMinor: Number(row.potential_return_minor),
    acceptedAt: row.accepted_at,
    updatedAt: row.updated_at,
    settledAt: row.settled_at,
    settlementReason: row.settlement_reason,
  };
}

function mapLedger(row) {
  if (!row) return null;
  return { ...row, amountMinor: Number(row.amount_minor), balanceAfterMinor: Number(row.balance_after_minor), createdAt: row.created_at };
}

export function createPostgresStore({ connectionString = process.env.DATABASE_URL, pool } = {}) {
  if (!pool && !connectionString) throw new Error('DATABASE_URL is required for the PostgreSQL repository.');
  const db = pool || new Pool({ connectionString, max: 10, application_name: 'rovva-bet-demo' });
  const query = (text, values) => db.query(text, values);
  return {
    async close() { if (typeof db.end === 'function') await db.end(); },
    async user() { const result = await query('SELECT id, name, created_at AS "createdAt" FROM users WHERE id = $1', ['demo-user']); return result.rows[0] || null; },
    async wallet() { const result = await query('SELECT id, user_id AS "userId", currency, balance_minor AS "balanceMinor", opening_balance_minor AS "openingBalanceMinor" FROM wallets WHERE id = $1', ['demo-wallet']); const row = result.rows[0]; return row ? { ...row, balanceMinor: Number(row.balanceMinor), openingBalanceMinor: Number(row.openingBalanceMinor) } : null; },
    async serializeWallet() { const row = await this.wallet(); return { ...row, balance: fromMinorUnits(row.balanceMinor) }; },
    async addQuote(quote, event) {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query(`INSERT INTO events (id, provider, provider_event_id, competition_id, competition_name, home_team, away_team, scheduled_at, status, home_score, away_score, last_updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, home_score = EXCLUDED.home_score, away_score = EXCLUDED.away_score, last_updated_at = EXCLUDED.last_updated_at`, [event.id, event.provider || 'mock', event.providerEventId || `mock-${event.id}`, event.competitionId || null, event.league || null, event.home, event.away, event.scheduledAt || null, event.status || 'scheduled', event.score ? Number(event.score.split('–')[0]) : null, event.score ? Number(event.score.split('–')[1]) : null, new Date().toISOString()]);
        const marketId = `market-${event.id}-result`;
        await client.query(`INSERT INTO markets (id, event_id, provider_market_id, type, status) VALUES ($1,$2,$3,'match_result','open') ON CONFLICT (id) DO NOTHING`, [marketId, event.id, `mock-market-${event.id}-result`]);
        const label = { home: event.home, draw: 'Draw', away: event.away };
        const odds = event.odds || {};
        for (const outcome of ['home', 'draw', 'away']) await client.query(`INSERT INTO selections (id, market_id, provider_selection_id, outcome, label) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET label = EXCLUDED.label`, [`${event.id}:${outcome}`, marketId, `mock-${event.id}:${outcome}`, outcome, label[outcome]]);
        await client.query(`INSERT INTO quotes (id, selection_id, version, odds, quoted_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING`, [quote.id, `${event.id}:${quote.outcome}`, quote.version, quote.odds, quote.quotedAt, quote.expiresAt]);
        await client.query('COMMIT');
        return quote;
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    },
    async quote(id) { const result = await query(`SELECT q.id, q.version, q.odds, q.quoted_at AS "quotedAt", q.expires_at AS "expiresAt", m.event_id AS "eventId", s.outcome FROM quotes q JOIN selections s ON s.id = q.selection_id JOIN markets m ON m.id = s.market_id WHERE q.id = $1`, [id]); const row = result.rows[0]; return row ? { ...row, odds: Number(row.odds) } : null; },
    async bets() { const result = await query('SELECT id, user_id AS "userId", event_id AS "eventId", quote_id AS "quoteId", provider_bet_id AS "providerBetId", idempotency_key AS "idempotencyKey", outcome, odds, stake_minor, potential_return_minor, status, accepted_at, updated_at, settled_at, settlement_reason FROM bets ORDER BY accepted_at DESC'); return result.rows.map(mapBet); },
    async bet(id) { const result = await query('SELECT id, user_id AS "userId", event_id AS "eventId", quote_id AS "quoteId", provider_bet_id AS "providerBetId", idempotency_key AS "idempotencyKey", outcome, odds, stake_minor, potential_return_minor, status, accepted_at, updated_at, settled_at, settlement_reason FROM bets WHERE id = $1', [id]); return mapBet(result.rows[0]); },
    async ledger() { const result = await query('SELECT id, wallet_id AS "walletId", bet_id AS "betId", type, amount_minor, balance_after_minor, created_at, description FROM ledger_entries ORDER BY created_at DESC'); return result.rows.map(mapLedger); },
    async acceptBetTransaction({ bet, ledgerEntry, auditEvent }) {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const existing = await client.query('SELECT id, user_id AS "userId", event_id AS "eventId", quote_id AS "quoteId", provider_bet_id AS "providerBetId", idempotency_key AS "idempotencyKey", outcome, odds, stake_minor, potential_return_minor, status, accepted_at, updated_at, settled_at, settlement_reason FROM bets WHERE idempotency_key = $1 FOR UPDATE', [bet.idempotencyKey]);
        if (existing.rows[0]) { await client.query('COMMIT'); return { duplicate: true, bet: mapBet(existing.rows[0]), ledgerEntry: null, balanceMinor: Number((await this.wallet()).balanceMinor) }; }
        const walletResult = await client.query('SELECT balance_minor FROM wallets WHERE id = $1 FOR UPDATE', ['demo-wallet']);
        const balanceMinor = Number(walletResult.rows[0]?.balance_minor);
        if (balanceMinor < bet.stakeMinor) throw new Error('Insufficient demo balance.');
        const balanceAfterMinor = balanceMinor - bet.stakeMinor;
        const acceptedAt = bet.acceptedAt;
        await client.query(`INSERT INTO bets (id,user_id,event_id,quote_id,provider_bet_id,idempotency_key,outcome,odds,stake_minor,potential_return_minor,status,accepted_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [bet.id, bet.userId, bet.eventId, bet.quoteId, bet.providerBetId, bet.idempotencyKey, bet.outcome, bet.odds, bet.stakeMinor, bet.potentialReturnMinor, bet.status, acceptedAt, acceptedAt]);
        await client.query(`INSERT INTO ledger_entries (id,wallet_id,bet_id,type,amount_minor,balance_after_minor,created_at,description) VALUES ($1,'demo-wallet',$2,$3,$4,$5,$6,$7)`, [ledgerEntry.id, bet.id, ledgerEntry.type, ledgerEntry.amountMinor, balanceAfterMinor, ledgerEntry.createdAt, ledgerEntry.description]);
        await client.query('UPDATE wallets SET balance_minor = $1 WHERE id = $2', [balanceAfterMinor, 'demo-wallet']);
        await client.query('INSERT INTO audit_events (id, action, entity_id, created_at) VALUES ($1,$2,$3,$4)', [auditEvent.id, auditEvent.action, auditEvent.entityId, auditEvent.createdAt]);
        await client.query('COMMIT');
        return { duplicate: false, bet, ledgerEntry: { ...ledgerEntry, balanceAfterMinor }, balanceMinor: balanceAfterMinor };
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    },
    async settleBetTransaction({ bet, settlement, ledgerEntry, auditEvent }) {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const currentResult = await client.query('SELECT status FROM bets WHERE id = $1 FOR UPDATE', [bet.id]);
        if (!currentResult.rows[0]) throw new Error('Bet not found.');
        const alreadySettled = await client.query(`SELECT 1 FROM settlements WHERE bet_id = $1 AND result <> 'corrected' LIMIT 1`, [bet.id]);
        if (alreadySettled.rows[0]) throw new Error('Bet has already been settled.');
        const walletResult = await client.query('SELECT balance_minor FROM wallets WHERE id = $1 FOR UPDATE', ['demo-wallet']);
        const balanceMinor = Number(walletResult.rows[0].balance_minor);
        const balanceAfterMinor = balanceMinor + settlement.creditMinor;
        if (balanceAfterMinor < 0) throw new Error('Settlement would make the wallet negative.');
        await client.query('UPDATE bets SET status = $1, updated_at = $2, settled_at = $3, settlement_reason = $4 WHERE id = $5', [bet.status, bet.updatedAt, bet.settledAt, bet.settlementReason || '', bet.id]);
        await client.query('INSERT INTO settlements (id,bet_id,result,credit_minor,reason,created_at) VALUES ($1,$2,$3,$4,$5,$6)', [settlement.id, bet.id, settlement.result, settlement.creditMinor, settlement.reason, settlement.createdAt]);
        if (ledgerEntry) await client.query(`INSERT INTO ledger_entries (id,wallet_id,bet_id,type,amount_minor,balance_after_minor,created_at,description) VALUES ($1,'demo-wallet',$2,$3,$4,$5,$6,$7)`, [ledgerEntry.id, bet.id, ledgerEntry.type, ledgerEntry.amountMinor, balanceAfterMinor, ledgerEntry.createdAt, ledgerEntry.description]);
        await client.query('UPDATE wallets SET balance_minor = $1 WHERE id = $2', [balanceAfterMinor, 'demo-wallet']);
        await client.query('INSERT INTO audit_events (id, action, entity_id, created_at) VALUES ($1,$2,$3,$4)', [auditEvent.id, auditEvent.action, auditEvent.entityId, auditEvent.createdAt]);
        await client.query('COMMIT');
        return { bet, settlement, ledgerEntry: ledgerEntry ? { ...ledgerEntry, balanceAfterMinor } : null, balanceMinor: balanceAfterMinor };
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    },
  };
}

export function createStoreFromEnvironment() {
  if (process.env.ROVVA_DB_MODE === 'json') return null;
  return createPostgresStore();
}
