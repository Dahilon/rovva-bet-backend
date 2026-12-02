import { Pool } from 'pg';
import { readPaymentInvestigation } from './paymentInvestigation.js';
import { readReconciliationQueue } from './reconciliationQueue.js';
import { applyReconciliationCaseAction } from './reconciliationCaseActions.js';
import { readSupportQueue, readSupportCase, applySupportCaseAction, addSupportStaffReply } from './supportCaseActions.js';
import { recordPaymentVerification } from './paymentVerification.js';
import { matchSettlementReceipt, settlementConflict } from './settlementDelivery.js';
import { fromMinorUnits } from '../src/domain/money.js';
import { FINGERPRINT_VERSION, OPERATION_KEY_PATTERN, normalizeBetScope } from './betOperations.js';
import {
  assertNoOpenReconciliation, canTransition, devFund, ensureWallet, finishWebhook, flagForReconciliation, getTransaction, listReconciliationItems, listUserLedger, resolveReconciliationItem, openReconciliationItem, openTransaction,
  postImmediate, readWallet, rebuildWalletFromLedger, recordWebhook, transition, verifyLedger, ledgerSelfCheck, TX_KIND, TX_STATE,
} from './ledger/index.js';

function requireUserId(userId) {
  if (typeof userId !== 'string' || !userId.trim()) throw new TypeError('userId is required for user-owned store operations.');
  return userId;
}

const INTENT_COLUMNS = `id,user_id AS "userId",tx_ref AS "txRef",idempotency_key AS "idempotencyKey",direction,amount_minor AS "amountMinor",status,checkout_url AS "checkoutUrl",provider_reference AS "providerReference",funds_reserved AS "fundsReserved",transaction_id AS "transactionId",created_at AS "createdAt"`;
const mapIntent = (row) => (row ? { ...row, amountMinor: Number(row.amountMinor), ...(row.financialState === 'reconciliation_required' ? { intentStatus: row.status, status: 'pending', reconciliationRequired: true } : {}) } : null);

function mapBet(row) {
  if (!row) return null;
  return {
    ...row,
    odds: Number(row.odds),
    stakeMinor: Number(row.stake_minor),
    potentialReturnMinor: Number(row.potential_return_minor),
    returnedAmountMinor: row.returnedAmountMinor == null ? undefined : Number(row.returnedAmountMinor),
    acceptedAt: row.accepted_at,
    updatedAt: row.updated_at,
    settledAt: row.settled_at,
    settlementReason: row.settlement_reason,
    marketId: row.marketId || row.market_id || null,
    selectionId: row.selectionId || row.selection_id || null,
    marketType: row.marketType || row.market_type || 'MATCH_RESULT',
    period: row.period || 'FULL_MATCH',
    line: row.line == null ? null : Number(row.line),
    selectionLabel: row.selectionLabel || row.selection_label || row.outcome,
    requestFingerprint: row.requestFingerprint || row.request_fingerprint || null,
  };
}

const BET_COLUMNS = `bets.id, bets.user_id AS "userId", bets.event_id AS "eventId", bets.quote_id AS "quoteId", bets.provider_bet_id AS "providerBetId", bets.idempotency_key AS "idempotencyKey", bets.request_fingerprint AS "requestFingerprint", bets.outcome, bets.market_id AS "marketId", bets.selection_id AS "selectionId", bets.market_type AS "marketType", bets.period, bets.line, bets.selection_label AS "selectionLabel", bets.odds, bets.stake_minor, bets.potential_return_minor, bets.status, bets.accepted_at, bets.updated_at, bets.settled_at, bets.settlement_reason, (SELECT credit_minor FROM settlements WHERE bet_id = bets.id AND result = 'cashed_out' ORDER BY created_at DESC LIMIT 1) AS "returnedAmountMinor"`;
const OPERATION_COLUMNS = `operation_key AS "operationKey", state, reason_code AS "reasonCode", message, http_status AS "httpStatus", bet_id AS "betId", request_fingerprint AS "requestFingerprint", fingerprint_version AS "fingerprintVersion", created_at AS "createdAt", resolved_at AS "resolvedAt"`;

// Acceptance, rejection and cancellation of one operation all take these same two locks, in this order,
// so exactly one terminal decision can ever be written for a fully scoped operation identity.
async function lockBetOperation(client, userId, scope, operationKey) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`bet-key:${userId}:${operationKey}`]);
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`bet-op:${userId}:${scope.environment}:${scope.executionSource}:${operationKey}`]);
}

// Owner-scoped, indexed lookup. Falls back to the bets unique index for tickets that predate the operations table.
async function readBetOperation(client, userId, scope, operationKey) {
  const found = await client.query(`SELECT ${OPERATION_COLUMNS} FROM bet_operations WHERE user_id = $1 AND environment = $2 AND execution_source = $3 AND operation_key = $4`, [userId, scope.environment, scope.executionSource, operationKey]);
  const row = found.rows[0];
  if (row) {
    const decision = { ...row, httpStatus: row.httpStatus == null ? null : Number(row.httpStatus), fingerprintVersion: Number(row.fingerprintVersion), bet: null };
    if (row.betId) decision.bet = mapBet((await client.query(`SELECT ${BET_COLUMNS} FROM bets WHERE id = $1 AND user_id = $2`, [row.betId, userId])).rows[0]);
    return decision;
  }
  const legacy = mapBet((await client.query(`SELECT ${BET_COLUMNS} FROM bets WHERE user_id = $1 AND idempotency_key = $2`, [userId, operationKey])).rows[0]);
  if (!legacy) return null;
  return { operationKey, state: 'accepted', reasonCode: null, message: null, httpStatus: null, betId: legacy.id, requestFingerprint: legacy.requestFingerprint, fingerprintVersion: 0, createdAt: legacy.acceptedAt, resolvedAt: legacy.acceptedAt, bet: legacy };
}

function mapLedger(row) {
  if (!row) return null;
  return { ...row, amountMinor: Number(row.amount_minor), balanceAfterMinor: Number(row.balance_after_minor), createdAt: row.created_at };
}

const SQUAD_COLUMNS = `s.id, s.owner_id AS "ownerId", s.name, s.description, s.visibility, s.avatar_url AS "avatarUrl", s.position_sharing_mode AS "positionSharingMode", s.created_at AS "createdAt", s.updated_at AS "updatedAt"`;

const SUPPORT_TOPICS = new Set(['bet', 'wallet', 'account', 'technical', 'responsible_play', 'casino', 'other']);
function validateSupportRequest(input) {
  const topic = String(input.topic || 'other');
  const reason = String(input.reason || '').trim();
  const message = String(input.message || '').trim();
  if (!SUPPORT_TOPICS.has(topic)) throw Object.assign(new Error('Choose a valid support topic.'), { statusCode: 400, code: 'invalid_support_topic' });
  if (reason.length < 1 || reason.length > 80) throw Object.assign(new Error('A support reason is required.'), { statusCode: 400, code: 'invalid_support_reason' });
  if (message.length < 1 || message.length > 4000) throw Object.assign(new Error('Your support message must be between 1 and 4000 characters.'), { statusCode: 400, code: 'invalid_support_message' });
  return { topic, reason, message, betId: input.betId ? String(input.betId) : null, transactionId: input.transactionId ? String(input.transactionId) : null, sourcePage: input.sourcePage ? String(input.sourcePage).slice(0, 120) : null, locale: input.locale === 'am' ? 'am' : 'en' };
}

function mapSquad(row) {
  if (!row) return null;
  return { ...row, memberCount: row.memberCount != null ? Number(row.memberCount) : undefined };
}

export function createPostgresStore({ connectionString = process.env.DATABASE_URL, pool, max = 10 } = {}) {
  if (!pool && !connectionString) throw new Error('DATABASE_URL is required for the PostgreSQL repository.');
  const db = pool || new Pool({ connectionString, max, application_name: 'rovva-bet-demo' });
  const query = (text, values) => db.query(text, values);
  // Every money movement commits or rolls back together with the record that caused it.
  const withTransaction = async (work) => {
    const client = await db.connect();
    try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
    catch (error) { try { await client.query('ROLLBACK'); } catch { /* connection already gone */ } throw error; }
    finally { client.release(); }
  };
  // Writes a rejected/cancelled decision only if nothing is decided yet, under the same locks acceptance takes.
  // Returns { decision, created }: when a ticket was accepted first, decision is that accepted operation and created is false.
  const recordBetOperationDecision = async ({ userId, scope, operationKey, state, requestFingerprint, reasonCode, message, httpStatus, at }) => {
    userId = requireUserId(userId);
    if (!OPERATION_KEY_PATTERN.test(String(operationKey))) throw Object.assign(new Error('Invalid operation key.'), { statusCode: 400, code: 'invalid_operation_key' });
    if (!reasonCode) throw new TypeError('A declined operation needs a stable reason code.');
    const operationScope = normalizeBetScope(scope);
    return withTransaction(async (client) => {
      await lockBetOperation(client, userId, operationScope, operationKey);
      const existing = await readBetOperation(client, userId, operationScope, operationKey);
      if (existing) return { decision: existing, created: false };
      const decidedAt = at || new Date().toISOString();
      await client.query(`INSERT INTO bet_operations (user_id, environment, execution_source, operation_key, fingerprint_version, request_fingerprint, state, reason_code, message, http_status, created_at, resolved_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)`,
        [userId, operationScope.environment, operationScope.executionSource, operationKey, FINGERPRINT_VERSION, requestFingerprint || null, state, reasonCode, message || null, httpStatus || null, decidedAt]);
      return { decision: await readBetOperation(client, userId, operationScope, operationKey), created: true };
    });
  };
  return {
    async close() { if (typeof db.end === 'function') await db.end(); },
    poolStats() { return { total: db.totalCount ?? 0, idle: db.idleCount ?? 0, waiting: db.waitingCount ?? 0 }; },
    async saveMarketPriceHistory(points) {
      if (!points.length) return 0;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        for (const point of points) {
          await client.query(`INSERT INTO market_price_history (provider, provider_market_id, outcome, observed_at, price, resolution_seconds, volume, open_price, high_price, low_price, close_price, fetched_at)
            VALUES ($1,$2,$3,to_timestamp($4),$5,$6,$7,$8,$9,$10,$11,now())
            ON CONFLICT (provider, provider_market_id, outcome, observed_at) DO UPDATE SET price = EXCLUDED.price, resolution_seconds = EXCLUDED.resolution_seconds, volume = EXCLUDED.volume, open_price = EXCLUDED.open_price, high_price = EXCLUDED.high_price, low_price = EXCLUDED.low_price, close_price = EXCLUDED.close_price, fetched_at = now()`,
          [point.provider, String(point.marketId), point.outcome || '', point.timestamp, point.price, point.resolutionSeconds, point.volume, point.open, point.high, point.low, point.close]);
        }
        await client.query('COMMIT');
        return points.length;
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    },
    async marketPriceHistory({ provider, marketId, start, end, limit = 10000 }) {
      const result = await query(`SELECT provider, provider_market_id AS "marketId", NULLIF(outcome, '') AS outcome,
          EXTRACT(EPOCH FROM observed_at)::bigint AS timestamp, price::float8 AS price,
          resolution_seconds AS "resolutionSeconds", volume::float8 AS volume,
          open_price::float8 AS open, high_price::float8 AS high, low_price::float8 AS low,
          close_price::float8 AS close
        FROM market_price_history
        WHERE provider = $1 AND provider_market_id = $2
          AND ($3::bigint IS NULL OR observed_at >= to_timestamp($3))
          AND ($4::bigint IS NULL OR observed_at <= to_timestamp($4))
        ORDER BY observed_at ASC LIMIT $5`, [provider, String(marketId), start ?? null, end ?? null, limit]);
      return result.rows.map((point) => ({ ...point, timestamp: Number(point.timestamp) }));
    },
    async saveExternalMarkets(markets) {
      if (!markets.length) return 0;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        for (const market of markets) {
          await client.query(`INSERT INTO external_market_links (provider, provider_event_id, provider_market_id, provider_series_ticker, title, outcome, status, metadata, updated_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,now())
            ON CONFLICT (provider, provider_market_id) DO UPDATE SET provider_event_id = EXCLUDED.provider_event_id, provider_series_ticker = EXCLUDED.provider_series_ticker, title = EXCLUDED.title, outcome = EXCLUDED.outcome, status = EXCLUDED.status, metadata = EXCLUDED.metadata, updated_at = now()`,
          [market.provider, String(market.eventId || ''), String(market.marketId), market.seriesTicker || null, market.title || null, market.outcome || null, market.status || null, JSON.stringify(market)]);
        }
        await client.query('COMMIT');
        return markets.length;
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    },
    async externalMarkets({ provider, query: search = '', limit = 100 } = {}) {
      const result = await query(`SELECT provider, provider_event_id AS "eventId", provider_market_id AS "marketId", provider_series_ticker AS "seriesTicker", title, outcome, status, metadata, updated_at AS "updatedAt"
        FROM external_market_links
        WHERE ($1::text IS NULL OR provider = $1) AND ($2 = '' OR title ILIKE '%' || $2 || '%')
        ORDER BY updated_at DESC LIMIT $3`, [provider || null, search, limit]);
      return result.rows.map((row) => ({ ...row, ...row.metadata }));
    },
    async saveSportsbookSnapshots(events) {
      const snapshots = [];
      for (const event of events) for (const market of event.markets || []) for (const outcome of market.outcomes || []) snapshots.push({ provider: event.provider, providerEventId: event.providerEventId, sportKey: event.sportKey, league: event.league, homeTeam: event.home, awayTeam: event.away, scheduledAt: event.scheduledAt, marketKey: market.key, bookmakerKey: market.bookmaker, bookmakerName: market.bookmakerName, outcomeKey: outcome.key, outcomeName: outcome.name, point: outcome.point ?? 0, decimalOdds: outcome.price, observedAt: market.updatedAt || event.fetchedAt, fetchedAt: event.fetchedAt, raw: outcome });
      if (!snapshots.length) return 0;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        for (const row of snapshots) await client.query(`INSERT INTO sportsbook_odds_snapshots (provider, provider_event_id, sport_key, league, home_team, away_team, scheduled_at, market_key, bookmaker_key, bookmaker_name, outcome_key, outcome_name, point, decimal_odds, observed_at, fetched_at, raw)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb)
          ON CONFLICT (provider, provider_event_id, market_key, bookmaker_key, outcome_name, point, observed_at) DO UPDATE SET decimal_odds = EXCLUDED.decimal_odds, fetched_at = EXCLUDED.fetched_at, raw = EXCLUDED.raw`, [row.provider, row.providerEventId, row.sportKey, row.league, row.homeTeam, row.awayTeam, row.scheduledAt, row.marketKey, row.bookmakerKey, row.bookmakerName, row.outcomeKey, row.outcomeName, row.point, row.decimalOdds, row.observedAt, row.fetchedAt, JSON.stringify(row.raw)]);
        await client.query('COMMIT');
        return snapshots.length;
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    },
    async sportsbookSnapshots({ provider = 'the-odds-api', eventId, limit = 10000 } = {}) {
      const result = await query(`SELECT provider, provider_event_id AS "providerEventId", sport_key AS "sportKey", league, home_team AS home, away_team AS away, scheduled_at AS "scheduledAt", market_key AS "marketKey", bookmaker_key AS "bookmakerKey", bookmaker_name AS "bookmakerName", outcome_key AS "outcomeKey", outcome_name AS "outcomeName", point::float8 AS point, decimal_odds::float8 AS "decimalOdds", EXTRACT(EPOCH FROM observed_at)::bigint AS "observedAt", EXTRACT(EPOCH FROM fetched_at)::bigint AS "fetchedAt", raw FROM sportsbook_odds_snapshots WHERE provider = $1 AND ($2::text IS NULL OR provider_event_id = $2) ORDER BY observed_at DESC LIMIT $3`, [provider, eventId || null, limit]);
      return result.rows.map((row) => ({ ...row, observedAt: Number(row.observedAt), fetchedAt: Number(row.fetchedAt) }));
    },
    async user(userId) { userId = requireUserId(userId); const result = await query('SELECT id, name, email, phone, auth_provider AS "authProvider", auth_subject AS "authSubject", created_at AS "createdAt" FROM users WHERE id = $1', [userId]); return result.rows[0] || null; },
    async createSupportRequest(input) {
      const userId = requireUserId(input.userId);
      const data = validateSupportRequest(input);
      if (data.betId) {
        const found = await query('SELECT 1 FROM bets WHERE id = $1 AND user_id = $2', [data.betId, userId]);
        if (!found.rows[0]) throw Object.assign(new Error('The selected bet was not found for this account.'), { statusCode: 404, code: 'support_bet_not_found' });
      }
      if (data.transactionId) {
        const found = await query('SELECT 1 FROM financial_transactions WHERE id = $1 AND user_id = $2', [data.transactionId, userId]);
        if (!found.rows[0]) throw Object.assign(new Error('The selected transaction was not found for this account.'), { statusCode: 404, code: 'support_transaction_not_found' });
      }
      if (data.topic === 'bet' && !data.betId) throw Object.assign(new Error('Select the bet this request concerns.'), { statusCode: 400, code: 'support_bet_required' });
      if (data.topic === 'wallet' && !data.transactionId) throw Object.assign(new Error('Select the transaction this request concerns.'), { statusCode: 400, code: 'support_transaction_required' });
      const id = input.id;
      const result = await query(`INSERT INTO support_requests (id,user_id,topic,reason,message,bet_id,transaction_id,source_page,locale,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING id, user_id AS "userId", topic, reason, message, status, bet_id AS "betId", transaction_id AS "transactionId", source_page AS "sourcePage", locale, created_at AS "createdAt", updated_at AS "updatedAt"`, [id, userId, data.topic, data.reason, data.message, data.betId, data.transactionId, data.sourcePage, data.locale, input.createdAt || new Date().toISOString()]);
      return result.rows[0];
    },
    async supportRequests(userId) { userId = requireUserId(userId); const result = await query(`SELECT id, user_id AS "userId", topic, reason, message, status, bet_id AS "betId", transaction_id AS "transactionId", source_page AS "sourcePage", locale, created_at AS "createdAt", updated_at AS "updatedAt" FROM support_requests WHERE user_id = $1 ORDER BY created_at DESC, id DESC`, [userId]); return result.rows; },
    async supportRequest(id, userId) { userId = requireUserId(userId); const result = await query(`SELECT id, user_id AS "userId", topic, reason, message, status, bet_id AS "betId", transaction_id AS "transactionId", source_page AS "sourcePage", locale, created_at AS "createdAt", updated_at AS "updatedAt" FROM support_requests WHERE id = $1 AND user_id = $2`, [id, userId]); const request = result.rows[0] || null; if (!request) return null; const messages = (await query(`SELECT id, author_type AS "authorType", author_id AS "authorId", body, created_at AS "createdAt" FROM support_request_messages WHERE request_id=$1 ORDER BY created_at,id`, [id])).rows; return { ...request, messages: messages.map(({ authorId: _authorId, ...message }) => message) }; },
    async addSupportCustomerMessage({ requestId, userId, id, body, createdAt }) { userId = requireUserId(userId); const request = (await query('SELECT id FROM support_requests WHERE id=$1 AND user_id=$2', [requestId, userId])).rows[0]; if (!request) throw Object.assign(new Error('Support request not found.'), { statusCode: 404, code: 'support_request_not_found' }); const message = String(body || '').trim(); if (!message || message.length > 4000) throw Object.assign(new Error('Message must be between 1 and 4000 characters.'), { statusCode: 400, code: 'invalid_support_message' }); const result = await query(`INSERT INTO support_request_messages (id,request_id,author_type,author_id,body,created_at) VALUES ($1,$2,'customer',$3,$4,$5) RETURNING id,author_type AS "authorType",body,created_at AS "createdAt"`, [id, requestId, userId, message, createdAt || new Date().toISOString()]); await query('UPDATE support_requests SET updated_at=now(),status=CASE WHEN status=\'needs_information\' THEN \'in_review\' ELSE status END WHERE id=$1', [requestId]); return result.rows[0]; },
    async notifications(userId) { userId = requireUserId(userId); const result = await query(`SELECT id,kind,title,body,request_id AS "requestId",read_at AS "readAt",created_at AS "createdAt" FROM notifications WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT 50`, [userId]); return result.rows; },
    async markNotificationRead(id, userId) { userId = requireUserId(userId); const result = await query(`UPDATE notifications SET read_at=COALESCE(read_at,now()) WHERE id=$1 AND user_id=$2 RETURNING id,read_at AS "readAt"`, [id, userId]); return result.rows[0] || null; },
    supportQueue(params, access) { return readSupportQueue(db, params, access); },
    supportCase(id, access) { return readSupportCase(db, id, access); },
    addSupportStaffReply(input, role) { return addSupportStaffReply(db, input, role); },
    applySupportCaseAction(input, role) { return applySupportCaseAction(db, input, role); },
    async upsertUser(user) {
      const result = await query(`INSERT INTO users (id, name, email, phone, auth_provider, auth_subject, is_synthetic, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,now()) ON CONFLICT (id) DO UPDATE SET name = CASE WHEN $8 THEN users.name ELSE EXCLUDED.name END, email = EXCLUDED.email, phone = EXCLUDED.phone, auth_provider = EXCLUDED.auth_provider, auth_subject = EXCLUDED.auth_subject, is_synthetic = users.is_synthetic OR EXCLUDED.is_synthetic RETURNING id, name, email, phone, auth_provider AS "authProvider", auth_subject AS "authSubject", is_synthetic AS "isSynthetic", created_at AS "createdAt"`, [requireUserId(user.id), user.name || user.email || 'Rovva player', user.email || null, user.phone || null, user.authProvider || null, user.authSubject || null, Boolean(user.isSynthetic), Boolean(user.preserveName)]);
      await this.ensureWallet(user.id);
      return result.rows[0];
    },
    async updateUserName(userId, name) {
      const result = await query('UPDATE users SET name = $2 WHERE id = $1 RETURNING id, name', [requireUserId(userId), name]);
      return result.rows[0] || null;
    },
    // One cheap read on the hot path; the wallet, its accounts and (outside production) its fake opening balance are created together.
    async ensureWallet(userId) {
      if ((await query('SELECT 1 FROM wallets WHERE user_id = $1', [userId])).rows[0]) return;
      await withTransaction((client) => ensureWallet(client, { userId }));
    },
    async wallet(userId) { userId = requireUserId(userId); return readWallet(db, userId); },
    async serializeWallet(userId) {
      userId = requireUserId(userId);
      const row = await this.wallet(userId);
      return row ? { ...row, balance: fromMinorUnits(row.availableMinor), available: fromMinorUnits(row.availableMinor), held: fromMinorUnits(row.heldMinor), pendingIn: fromMinorUnits(row.pendingInMinor), pendingOut: fromMinorUnits(row.pendingOutMinor) } : row;
    },
    async addQuote(quote, event) {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        // Two first quotes for the same match must not race to create it; the second waits and then finds the row.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`event:${event.id}`]);
        await client.query(`INSERT INTO events (id, provider, provider_event_id, competition_id, competition_name, home_team, away_team, scheduled_at, status, home_score, away_score, last_updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, home_score = EXCLUDED.home_score, away_score = EXCLUDED.away_score, last_updated_at = EXCLUDED.last_updated_at`, [event.id, event.provider || 'mock', event.providerEventId || `mock-${event.id}`, event.competitionId || null, event.league || null, event.home, event.away, event.scheduledAt || null, event.status || 'scheduled', event.score ? Number(event.score.split('–')[0]) : null, event.score ? Number(event.score.split('–')[1]) : null, new Date().toISOString()]);
        const marketId = quote.marketId || `market-${event.id}-result`;
        const marketType = quote.marketType || 'MATCH_RESULT';
        const period = quote.period || 'FULL_MATCH';
        const line = quote.line ?? null;
        await client.query(`INSERT INTO markets (id, event_id, provider_market_id, type, status, period, line) VALUES ($1,$2,$3,$4,'open',$5,$6) ON CONFLICT (id) DO UPDATE SET status = 'open', period = EXCLUDED.period, line = EXCLUDED.line`, [marketId, event.id, quote.providerMarketId || `mock-market-${event.id}-result`, marketType, period, line]);
        const label = { home: event.home, draw: 'Draw', away: event.away };
        const odds = event.odds || {};
        const selectionId = quote.selectionId || `${event.id}:${quote.outcome}`;
        await client.query(`INSERT INTO selections (id, market_id, provider_selection_id, outcome, label) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET label = EXCLUDED.label`, [selectionId, marketId, quote.providerSelectionId || `mock-${event.id}:${quote.outcome}`, quote.outcome, quote.selectionLabel || label[quote.outcome] || quote.outcome]);
        await client.query(`INSERT INTO quotes (id, selection_id, version, odds, quoted_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING`, [quote.id, selectionId, quote.version, quote.odds, quote.quotedAt, quote.expiresAt]);
        await client.query('COMMIT');
        return quote;
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    },
    async addAuditEvent(event) {
      const { id, action, entityId, createdAt, metadata, ...details } = event;
      await query('INSERT INTO audit_events (id, action, entity_id, created_at, metadata) VALUES ($1,$2,$3,$4,$5::jsonb)', [id, action, entityId || event.quoteId || event.betId || 'request', createdAt || new Date().toISOString(), JSON.stringify({ schemaVersion: 1, ...details, ...(metadata || {}) })]);
      return event;
    },
    paymentInvestigation(reference, access) { return readPaymentInvestigation(db, reference, access); },
    reconciliationQueue(params, access) { return readReconciliationQueue(db, params, access); },
    applyReconciliationCaseAction(input, role) { return applyReconciliationCaseAction(db, input, role); },
    recordPaymentVerification(input) { return recordPaymentVerification(db, input); },
    async quote(id) { const result = await query(`SELECT q.id, q.version, q.odds, q.quoted_at AS "quotedAt", q.expires_at AS "expiresAt", m.event_id AS "eventId", m.id AS "marketId", m.type AS "marketType", m.period, m.line, s.id AS "selectionId", s.outcome, s.label AS "selectionLabel" FROM quotes q JOIN selections s ON s.id = q.selection_id JOIN markets m ON m.id = s.market_id WHERE q.id = $1`, [id]); const row = result.rows[0]; return row ? { ...row, odds: Number(row.odds), line: row.line == null ? null : Number(row.line) } : null; },
    async bets(userId) { userId = requireUserId(userId); const result = await query(`SELECT bets.id, bets.user_id AS "userId", bets.event_id AS "eventId", bets.quote_id AS "quoteId", bets.provider_bet_id AS "providerBetId", bets.idempotency_key AS "idempotencyKey", bets.request_fingerprint AS "requestFingerprint", bets.outcome, bets.market_id AS "marketId", bets.selection_id AS "selectionId", bets.market_type AS "marketType", bets.period, bets.line, bets.selection_label AS "selectionLabel", bets.odds, bets.stake_minor, bets.potential_return_minor, bets.status, bets.accepted_at, bets.updated_at, bets.settled_at, bets.settlement_reason, (SELECT credit_minor FROM settlements WHERE bet_id = bets.id AND result = 'cashed_out' ORDER BY created_at DESC LIMIT 1) AS "returnedAmountMinor" FROM bets WHERE bets.user_id = $1 ORDER BY bets.accepted_at DESC`, [userId]); return result.rows.map(mapBet); },
    async bet(id, userId) { userId = requireUserId(userId); const result = await query(`SELECT bets.id, bets.user_id AS "userId", bets.event_id AS "eventId", bets.quote_id AS "quoteId", bets.provider_bet_id AS "providerBetId", bets.idempotency_key AS "idempotencyKey", bets.request_fingerprint AS "requestFingerprint", bets.outcome, bets.market_id AS "marketId", bets.selection_id AS "selectionId", bets.market_type AS "marketType", bets.period, bets.line, bets.selection_label AS "selectionLabel", bets.odds, bets.stake_minor, bets.potential_return_minor, bets.status, bets.accepted_at, bets.updated_at, bets.settled_at, bets.settlement_reason, (SELECT credit_minor FROM settlements WHERE bet_id = bets.id AND result = 'cashed_out' ORDER BY created_at DESC LIMIT 1) AS "returnedAmountMinor" FROM bets WHERE bets.id = $1 AND bets.user_id = $2`, [id, userId]); return mapBet(result.rows[0]); },
    async ledger(userId) { userId = requireUserId(userId); return (await listUserLedger(db, userId)).map(mapLedger); },
    async createChapaIntent(intent) {
      requireUserId(intent.userId);
      return withTransaction(async (client) => {
        const result = await client.query(`INSERT INTO chapa_payment_intents (id,user_id,tx_ref,idempotency_key,direction,amount_minor,status,provider_response,created_at,updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,'initializing','{}'::jsonb,$7,$7)
          ON CONFLICT (user_id,idempotency_key) DO NOTHING
          RETURNING ${INTENT_COLUMNS}`,
        [intent.id, intent.userId, intent.txRef, intent.idempotencyKey, intent.direction, intent.amountMinor, intent.createdAt]);
        if (result.rows[0]) {
          await ensureWallet(client, { userId: intent.userId });
          const wallet = await client.query('SELECT id FROM wallets WHERE user_id = $1', [intent.userId]);
          const opened = await openTransaction(client, {
            id: `ftx-${intent.id}`, userId: intent.userId, walletId: wallet.rows[0].id, kind: intent.direction === 'withdrawal' ? TX_KIND.WITHDRAWAL : TX_KIND.DEPOSIT,
            amountMinor: intent.amountMinor, idempotencyKey: intent.idempotencyKey, provider: 'chapa', providerRef: intent.txRef, intentId: intent.id, createdAt: intent.createdAt,
          });
          await client.query('UPDATE chapa_payment_intents SET transaction_id = $2 WHERE id = $1', [intent.id, opened.tx.id]);
          return { created: true, intent: mapIntent({ ...result.rows[0], transactionId: opened.tx.id, transactionState: opened.tx.state }) };
        }
        const existing = await client.query(`SELECT ${INTENT_COLUMNS} FROM chapa_payment_intents WHERE user_id=$1 AND idempotency_key=$2`, [intent.userId, intent.idempotencyKey]);
        const row = existing.rows[0];
        if (!row || row.direction !== intent.direction || Number(row.amountMinor) !== intent.amountMinor) throw Object.assign(new Error('Idempotency key was already used for a different payment request.'), { statusCode: 409 });
        return { created: false, intent: mapIntent(row) };
      });
    },
    async updateChapaIntent({ id, status, checkoutUrl, providerReference, providerResponse = {} }) {
      return withTransaction(async (client) => {
        const result = await client.query(`UPDATE chapa_payment_intents SET status=CASE WHEN status='success' AND $2 <> 'success' THEN status ELSE $2 END,checkout_url=COALESCE($3,checkout_url),provider_reference=COALESCE($4,provider_reference),provider_response=$5::jsonb,updated_at=now() WHERE id=$1 RETURNING ${INTENT_COLUMNS}`, [id, status, checkoutUrl || null, providerReference || null, JSON.stringify(providerResponse)]);
        const row = result.rows[0];
        if (!row) return null;
        // Mirror the provider-facing status onto the money record, but never regress it and never skip the refund path.
        const tx = row.transactionId ? await getTransaction(client, row.transactionId) : null;
        if (tx) {
          const target = status === 'pending' ? (tx.kind === TX_KIND.WITHDRAWAL ? TX_STATE.SUBMITTED : TX_STATE.PENDING) : status === 'failed' ? TX_STATE.FAILED : null;
          const holdsMoney = tx.kind === TX_KIND.WITHDRAWAL && tx.state === TX_STATE.HELD && target === TX_STATE.FAILED;
          if (target && !holdsMoney && canTransition(tx.kind, tx.state, target)) await transition(client, tx.id, target, { reason: `intent ${status}`, providerRef: providerReference || null });
        }
        return mapIntent(row);
      });
    },
    async chapaIntentByRef(txRef, userId) {
      userId = requireUserId(userId);
      const result = await query(`SELECT ${INTENT_COLUMNS},(SELECT state FROM financial_transactions WHERE id=chapa_payment_intents.transaction_id) AS "financialState" FROM chapa_payment_intents WHERE tx_ref=$1 AND user_id=$2`, [txRef, userId]);
      return mapIntent(result.rows[0]);
    },
    async chapaIntentForProvider(txRef) {
      const result = await query(`SELECT ${INTENT_COLUMNS},(SELECT state FROM financial_transactions WHERE id=chapa_payment_intents.transaction_id) AS "financialState" FROM chapa_payment_intents WHERE tx_ref=$1`, [txRef]);
      return mapIntent(result.rows[0]);
    },
    async completeChapaIntent({ txRef, userId, status, providerReference, ledgerId, description, createdAt, verificationDigest = null }) {
      userId = requireUserId(userId);
      return withTransaction(async (client) => {
        const intentResult = await client.query(`SELECT ${INTENT_COLUMNS} FROM chapa_payment_intents WHERE tx_ref=$1 AND user_id=$2 FOR UPDATE`, [txRef, userId]);
        const intent = intentResult.rows[0];
        if (!intent) throw Object.assign(new Error('Payment reference not found.'), { statusCode: 404 });
        const amountMinor = Number(intent.amountMinor);
        const isDeposit = intent.direction === 'deposit';
        if (verificationDigest) {
          const observed = await client.query('SELECT id FROM payment_verifications WHERE transaction_id=$1 AND evidence_hash=$2', [intent.transactionId, verificationDigest]);
          if (!observed.rows.length) throw Object.assign(new Error('Verification evidence does not belong to this transaction.'), { statusCode: 409 });
        }
        const verifiedTransition = (id, state, spec = {}) => transition(client, id, state, { ...spec, providerEventHash: verificationDigest });
        const balance = async () => fromMinorUnits((await readWallet(client, userId)).availableMinor);
        const settleIntent = async (intentStatus, extra = '') => {
          await client.query(`UPDATE chapa_payment_intents SET status=$2,provider_reference=COALESCE($3,provider_reference)${extra},updated_at=now() WHERE id=$1`, [intent.id, intentStatus, providerReference || null]);
        };
        let tx = await getTransaction(client, intent.transactionId);
        const reconcile = async (kind, detail) => {
          await flagForReconciliation(client, intent.transactionId, { itemId: `rec-${intent.id}-${kind}`, kind, detail, reason: `provider reported ${status} after ${tx.state}` });
          return { duplicate: true, status: tx.state === TX_STATE.SUCCEEDED ? 'success' : 'failed', balance: await balance(), reconciliationRequired: true };
        };
        if (tx.state === TX_STATE.SUCCEEDED) return { duplicate: true, status: 'success', balance: await balance() };
        if (tx.state === TX_STATE.RECONCILIATION_REQUIRED) return { duplicate: true, status: 'pending', financialState: tx.state, balance: await balance(), reconciliationRequired: true };
        if ([TX_STATE.FAILED, TX_STATE.CANCELLED, TX_STATE.EXPIRED].includes(tx.state)) {
          // A provider that now says "success" for something we closed as failed is a discrepancy for a human, never an automatic credit.
          if (status === 'success') return reconcile('manual_review', { providerStatus: status, internalState: tx.state });
          return { duplicate: true, status: 'failed', balance: await balance() };
        }

        if (isDeposit) {
          if (status === 'success') {
            if (tx.state === TX_STATE.CREATED) await verifiedTransition(tx.id, TX_STATE.PENDING, { reason: 'verified by provider', createdAt });
            await verifiedTransition(tx.id, TX_STATE.SUCCEEDED, {
              actor: 'provider', reason: 'Provider verified the payment', providerRef: providerReference || null, createdAt,
              legs: [{ account: 'provider_clearing:chapa', amountMinor: -amountMinor, type: 'provider_clearing', description }, { id: ledgerId, account: 'user_available', amountMinor, type: 'deposit', description }],
            });
            await settleIntent('success', ',funds_reserved=FALSE');
            return { duplicate: false, status: 'success', balance: await balance() };
          }
          if (status === 'failed') {
            await verifiedTransition(tx.id, TX_STATE.FAILED, { actor: 'provider', reason: 'Provider reported failure', createdAt });
            await settleIntent('failed');
            return { duplicate: false, status: 'failed', balance: await balance() };
          }
          if (tx.state === TX_STATE.CREATED) await verifiedTransition(tx.id, TX_STATE.PENDING, { actor: 'provider', createdAt });
          await settleIntent('pending');
          return { duplicate: false, status: 'pending', balance: await balance() };
        }

        // Withdrawal. Money is reserved first (created -> held); the provider outcome then consumes or releases it.
        const reserve = async () => {
          if (tx.state !== TX_STATE.CREATED) return;
          await assertNoOpenReconciliation(client, userId);
          await transition(client, tx.id, TX_STATE.HELD, {
            reason: 'Funds reserved for withdrawal', createdAt,
            legs: [{ id: ledgerId, account: 'user_available', amountMinor: -amountMinor, type: 'withdrawal_pending', description, insufficientMessage: 'Insufficient wallet balance for this test withdrawal.' }, { account: 'user_held', amountMinor, type: 'withdrawal_hold', description }],
          });
          tx = await getTransaction(client, tx.id);
        };
        if (status === 'success') {
          await reserve();
          await verifiedTransition(tx.id, TX_STATE.SUCCEEDED, {
            actor: 'provider', reason: 'Provider confirmed the payout', providerRef: providerReference || null, createdAt,
            legs: [{ account: 'user_held', amountMinor: -amountMinor, type: 'withdrawal_paid', description }, { account: 'provider_clearing:chapa', amountMinor, type: 'provider_clearing', description }],
          });
          await settleIntent('success', ',funds_reserved=FALSE');
          return { duplicate: false, status: 'success', balance: await balance() };
        }
        if (status === 'failed') {
          if (tx.state === TX_STATE.CREATED) await verifiedTransition(tx.id, TX_STATE.FAILED, { actor: 'provider', createdAt });
          else {
            await verifiedTransition(tx.id, TX_STATE.FAILED, {
              actor: 'provider', reason: 'Provider reported payout failure; funds released', createdAt,
              legs: [{ account: 'user_held', amountMinor: -amountMinor, type: 'withdrawal_release', description }, { id: ledgerId, account: 'user_available', amountMinor, type: 'withdrawal_refund', description: `${description} refund` }],
            });
          }
          await settleIntent('failed', ',funds_reserved=FALSE');
          return { duplicate: false, status: 'failed', balance: await balance() };
        }
        if (tx.state === TX_STATE.HELD) await verifiedTransition(tx.id, TX_STATE.SUBMITTED, { actor: 'provider', createdAt });
        await settleIntent('pending');
        return { duplicate: false, status: 'pending', balance: await balance() };
      });
    },
    async reserveChapaWithdrawal({ txRef, userId, ledgerId, description, createdAt }) {
      userId = requireUserId(userId);
      return withTransaction(async (client) => {
        const intentResult = await client.query(`SELECT ${INTENT_COLUMNS} FROM chapa_payment_intents WHERE tx_ref=$1 AND user_id=$2 FOR UPDATE`, [txRef, userId]);
        const intent = intentResult.rows[0];
        if (!intent || intent.direction !== 'withdrawal') throw Object.assign(new Error('Test withdrawal not found.'), { statusCode: 404 });
        const tx = await getTransaction(client, intent.transactionId);
        const amountMinor = Number(intent.amountMinor);
        if (tx.state !== TX_STATE.CREATED) return { duplicate: true, balance: fromMinorUnits((await readWallet(client, userId)).availableMinor) };
        await assertNoOpenReconciliation(client, userId);
        await transition(client, tx.id, TX_STATE.HELD, {
          reason: 'Funds reserved for withdrawal', createdAt,
          legs: [{ id: ledgerId, account: 'user_available', amountMinor: -amountMinor, type: 'withdrawal_pending', description, insufficientMessage: 'Insufficient wallet balance for this test withdrawal.' }, { account: 'user_held', amountMinor, type: 'withdrawal_hold', description }],
        });
        await client.query(`UPDATE chapa_payment_intents SET status='pending',funds_reserved=TRUE,updated_at=now() WHERE id=$1`, [intent.id]);
        return { duplicate: false, balance: fromMinorUnits((await readWallet(client, userId)).availableMinor) };
      });
    },
    /** A provider told us money was reversed or refunded. Park the payment for a human; never move balances automatically. */
    async flagPaymentForReconciliation({ txRef, kind = 'reversal', detail = {}, eventHash = null }) {
      return withTransaction(async (client) => {
        const found = await client.query('SELECT transaction_id FROM chapa_payment_intents WHERE tx_ref = $1', [txRef]);
        const transactionId = found.rows[0]?.transaction_id;
        if (!transactionId) {
          const item = await openReconciliationItem(client, { id: `rec-ref-${txRef}-${kind}`, provider: 'chapa', providerRef: txRef, kind: 'unknown_reference', detail });
          return { flagged: false, unknownReference: true, ...item };
        }
        return { flagged: true, ...(await flagForReconciliation(client, transactionId, { itemId: `rec-${transactionId}-${kind}`, kind, detail, providerEventHash: eventHash })) };
      });
    },
    async recordWebhookEvent({ provider = 'chapa', eventHash, signatureValid }) { return recordWebhook(db, { provider, eventHash, signatureValid }); },
    async finishWebhookEvent(id, outcome) { return finishWebhook(db, id, outcome); },
    async reconciliationItems(options) { return listReconciliationItems(db, options); },
    async resolveReconciliationItem(input) { return withTransaction((client) => resolveReconciliationItem(client, input)); },
    async verifyLedger() { return verifyLedger(db); },
    async ledgerSelfCheck(options) { return ledgerSelfCheck(db, options); },
    async rebuildWallet(userId) { userId = requireUserId(userId); const wallet = await readWallet(db, userId); return wallet ? { cached: { availableMinor: wallet.availableMinor, heldMinor: wallet.heldMinor }, ledger: await rebuildWalletFromLedger(db, wallet.id) } : null; },
    async betOperation(userId, operationKey, scope) {
      userId = requireUserId(userId);
      return readBetOperation(db, userId, normalizeBetScope(scope), operationKey);
    },
    // Records a definitive rejection unless a decision already exists. Returns the decision that is now final,
    // which is the accepted ticket's if another request got there first.
    async recordBetOperationRejection({ userId, scope, operationKey, requestFingerprint, reasonCode, message, httpStatus, at }) {
      return recordBetOperationDecision({ userId, scope, operationKey, state: 'rejected', requestFingerprint, reasonCode, message, httpStatus, at });
    },
    // Abandons an unresolved placement attempt. An accepted ticket is returned unchanged; nothing is refunded or voided here.
    // Cancelling a key that was never submitted records a tombstone so that key can never be accepted later.
    async cancelBetOperation({ userId, scope, operationKey, reasonCode, message, at }) {
      return recordBetOperationDecision({ userId, scope, operationKey, state: 'cancelled', requestFingerprint: null, reasonCode, message, httpStatus: 409, at });
    },
    async acceptBetTransaction({ bet, ledgerEntry, auditEvent, scope }) {
      requireUserId(bet.userId);
      const operationScope = normalizeBetScope(scope);
      return withTransaction(async (client) => {
        // Requests carrying the same operation identity run one at a time, so a double tap gets the original bet back, not an error.
        await lockBetOperation(client, bet.userId, operationScope, bet.idempotencyKey);
        // A rejection or cancellation committed first is final: this request must not create a ticket.
        const prior = await client.query(`SELECT ${OPERATION_COLUMNS} FROM bet_operations WHERE user_id = $1 AND environment = $2 AND execution_source = $3 AND operation_key = $4`, [bet.userId, operationScope.environment, operationScope.executionSource, bet.idempotencyKey]);
        if (prior.rows[0] && prior.rows[0].state !== 'accepted') return { duplicate: false, declined: { ...prior.rows[0], httpStatus: prior.rows[0].httpStatus == null ? null : Number(prior.rows[0].httpStatus), bet: null } };
        const existing = await client.query('SELECT id, user_id AS "userId", event_id AS "eventId", quote_id AS "quoteId", provider_bet_id AS "providerBetId", idempotency_key AS "idempotencyKey", request_fingerprint AS "requestFingerprint", outcome, market_id AS "marketId", selection_id AS "selectionId", market_type AS "marketType", period, line, selection_label AS "selectionLabel", odds, stake_minor, potential_return_minor, status, accepted_at, updated_at, settled_at, settlement_reason FROM bets WHERE idempotency_key = $1 AND user_id = $2 FOR UPDATE', [bet.idempotencyKey, bet.userId]);
        if (existing.rows[0]) {
          const previous = mapBet(existing.rows[0]);
          const sameLegacyRequest = previous.eventId === bet.eventId && previous.outcome === bet.outcome && previous.quoteId === bet.quoteId && previous.stakeMinor === bet.stakeMinor && previous.marketId === bet.marketId && previous.selectionId === bet.selectionId;
          if (previous.requestFingerprint ? previous.requestFingerprint !== bet.requestFingerprint : !sameLegacyRequest) throw Object.assign(new Error('This idempotency key was already used for a different bet.'), { statusCode: 409, code: 'idempotency_conflict' });
          // Read the balance on this transaction's own connection: asking the pool for another one while the pool is full of waiters would deadlock.
          const current = await readWallet(client, bet.userId);
          return { duplicate: true, bet: previous, ledgerEntry: null, balanceMinor: current?.availableMinor };
        }
        const wallet = await client.query('SELECT id FROM wallets WHERE user_id = $1', [bet.userId]);
        const walletId = wallet.rows[0]?.id;
        if (!walletId) throw Object.assign(new Error('Wallet not found.'), { statusCode: 404 });
        const acceptedAt = bet.acceptedAt;
        await client.query(`INSERT INTO bets (id,user_id,event_id,quote_id,provider_bet_id,idempotency_key,request_fingerprint,outcome,market_id,selection_id,market_type,period,line,selection_label,odds,stake_minor,potential_return_minor,status,accepted_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`, [bet.id, bet.userId, bet.eventId, bet.quoteId, bet.providerBetId, bet.idempotencyKey, bet.requestFingerprint, bet.outcome, bet.marketId, bet.selectionId, bet.marketType, bet.period, bet.line, bet.selectionLabel, bet.odds, bet.stakeMinor, bet.potentialReturnMinor, bet.status, acceptedAt, acceptedAt]);
        // The stake leaves spendable money and sits in held until the bet settles.
        let posted;
        try {
          posted = await postImmediate(client, { id: `ftx-bet-${bet.id}`, userId: bet.userId, walletId, kind: TX_KIND.BET_STAKE, amountMinor: bet.stakeMinor, betId: bet.id, idempotencyKey: bet.idempotencyKey, createdAt: acceptedAt }, {
            toState: TX_STATE.HELD, reason: 'Bet accepted',
            legs: [{ id: ledgerEntry.id, account: 'user_available', amountMinor: -bet.stakeMinor, type: ledgerEntry.type, description: ledgerEntry.description, betId: bet.id }, { account: 'user_held', amountMinor: bet.stakeMinor, type: 'bet_hold', description: 'Stake held until the bet settles', betId: bet.id }],
          });
        } catch (error) {
          if (error?.code === 'insufficient_funds') throw new Error('Insufficient demo balance.');
          throw error;
        }
        const { id, action, entityId, createdAt, metadata, ...details } = auditEvent;
        await client.query('INSERT INTO audit_events (id, action, entity_id, created_at, metadata) VALUES ($1,$2,$3,$4,$5::jsonb)', [id, action, entityId, createdAt, JSON.stringify({ schemaVersion: 1, ...details, ...(metadata || {}) })]);
        // The decision commits with the ticket and the stake posting, or none of them does.
        if (OPERATION_KEY_PATTERN.test(bet.idempotencyKey)) {
          await client.query(`INSERT INTO bet_operations (user_id, environment, execution_source, operation_key, fingerprint_version, request_fingerprint, state, bet_id, created_at, resolved_at) VALUES ($1,$2,$3,$4,$5,$6,'accepted',$7,$8,$8)`, [bet.userId, operationScope.environment, operationScope.executionSource, bet.idempotencyKey, FINGERPRINT_VERSION, bet.requestFingerprint, bet.id, acceptedAt]);
        }
        const entry = posted.entries.find((candidate) => candidate.accountKind === 'user_available');
        return { duplicate: false, bet, ledgerEntry: { ...ledgerEntry, balanceAfterMinor: entry.balanceAfterMinor }, balanceMinor: entry.balanceAfterMinor };
      });
    },
    async settlementReceipt(userId, betId, delivery) {
      requireUserId(userId);
      const row = (await query('SELECT fingerprint, receipt FROM original_settlement_receipts WHERE user_id=$1 AND bet_id=$2 AND environment=$3 AND source=$4 AND source_result_id=$5', [userId, betId, delivery.environment, delivery.source, delivery.sourceResultId])).rows[0];
      return matchSettlementReceipt(row, delivery);
    },
    async settleBetTransaction({ bet, settlement, ledgerEntry, auditEvent, delivery }) {
      requireUserId(bet.userId);
      return withTransaction(async (client) => {
        const currentResult = await client.query('SELECT status, stake_minor FROM bets WHERE id = $1 AND user_id = $2 FOR UPDATE', [bet.id, bet.userId]);
        if (!currentResult.rows[0]) throw new Error('Bet not found.');
        if (delivery) {
          const previous = (await client.query('SELECT fingerprint, receipt, environment, source, source_result_id FROM original_settlement_receipts WHERE bet_id=$1 AND user_id=$2', [bet.id, bet.userId])).rows[0];
          if (previous) {
            if (previous.environment !== delivery.environment || previous.source !== delivery.source || previous.source_result_id !== delivery.sourceResultId) throw settlementConflict();
            return matchSettlementReceipt(previous, delivery);
          }
        }
        const alreadySettled = await client.query(`SELECT 1 FROM settlements WHERE bet_id = $1 AND result <> 'corrected' LIMIT 1`, [bet.id]);
        if (alreadySettled.rows[0]) throw settlementConflict();
        const wallet = await client.query('SELECT id FROM wallets WHERE user_id = $1', [bet.userId]);
        const walletId = wallet.rows[0]?.id;
        if (!walletId) throw Object.assign(new Error('Wallet not found.'), { statusCode: 404 });
        const stakeMinor = Number(currentResult.rows[0].stake_minor);
        await client.query('UPDATE bets SET status = $1, updated_at = $2, settled_at = $3, settlement_reason = $4 WHERE id = $5', [bet.status, bet.updatedAt, bet.settledAt, bet.settlementReason || '', bet.id]);
        await client.query('INSERT INTO settlements (id,bet_id,result,credit_minor,reason,created_at) VALUES ($1,$2,$3,$4,$5,$6)', [settlement.id, bet.id, settlement.result, settlement.creditMinor, settlement.reason, settlement.createdAt]);
        // 1) the stake leaves held for the house (a correction never touches it: it was already released)
        if (settlement.result !== 'corrected') {
          const stake = await client.query(`SELECT id, state, amount_minor FROM financial_transactions WHERE bet_id = $1 AND kind = 'bet_stake' ORDER BY created_at`, [bet.id]);
          if (delivery && (stake.rows.length !== 1 || stake.rows[0].state !== TX_STATE.HELD || Number(stake.rows[0].amount_minor) !== stakeMinor)) {
            throw Object.assign(new Error('The original stake obligation does not match this ticket. Settlement needs review.'), { statusCode: 409, code: 'stake_hold_conflict' });
          }
          if (stake.rows[0]?.state === TX_STATE.HELD) {
            await transition(client, stake.rows[0].id, TX_STATE.SUCCEEDED, {
              reason: `Bet ${settlement.result}`, createdAt: settlement.createdAt,
              legs: [{ account: 'user_held', amountMinor: -stakeMinor, type: 'bet_release', description: 'Stake released at settlement', betId: bet.id }, { account: 'house', amountMinor: stakeMinor, type: 'bet_release', description: 'Stake taken by the book', betId: bet.id }],
            });
          }
        }
        // 2) whatever the book pays back (winnings, stake on a void, cash-out value, or a correction delta)
        let postedEntry = null;
        if (settlement.creditMinor !== 0) {
          const credit = settlement.creditMinor;
          const posted = await postImmediate(client, { id: `ftx-set-${settlement.id}`, userId: bet.userId, walletId, kind: settlement.result === 'cashed_out' ? TX_KIND.CASH_OUT : TX_KIND.BET_SETTLEMENT, amountMinor: Math.abs(credit), betId: bet.id, createdAt: settlement.createdAt }, {
            reason: settlement.reason,
            legs: [{ account: 'house', amountMinor: -credit, type: ledgerEntry?.type || 'settlement', description: settlement.reason, betId: bet.id }, { id: ledgerEntry?.id, account: 'user_available', amountMinor: credit, type: ledgerEntry?.type || 'settlement_adjustment', description: ledgerEntry?.description || settlement.reason, betId: bet.id, insufficientMessage: 'Settlement would make the wallet negative.' }],
          });
          postedEntry = posted.entries.find((candidate) => candidate.accountKind === 'user_available') || null;
        }
        const { id, action, entityId, createdAt, metadata, ...details } = auditEvent;
        await client.query('INSERT INTO audit_events (id, action, entity_id, created_at, metadata) VALUES ($1,$2,$3,$4,$5::jsonb)', [id, action, entityId, createdAt, JSON.stringify({ schemaVersion: 1, ...details, ...(metadata || {}) })]);
        const wallets = await readWallet(client, bet.userId);
        const receipt = { bet, settlement, ledgerEntry: ledgerEntry && postedEntry ? { ...ledgerEntry, balanceAfterMinor: postedEntry.balanceAfterMinor } : null, balanceMinor: wallets.availableMinor };
        if (delivery) {
          receipt.delivery = { sourceResultId: delivery.sourceResultId, resultVersion: delivery.version, source: delivery.source, environment: delivery.environment };
          await client.query('INSERT INTO original_settlement_receipts (user_id,bet_id,environment,source,source_result_id,result_version,fingerprint_version,fingerprint,settlement_id,receipt,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)', [bet.userId, bet.id, delivery.environment, delivery.source, delivery.sourceResultId, delivery.version, delivery.fingerprintVersion, delivery.fingerprint, settlement.id, JSON.stringify(receipt), settlement.createdAt]);
        }
        return { ...receipt, duplicate: false };
      });
    },
    async listSquads(userId) {
      userId = requireUserId(userId);
      const result = await query(
        `SELECT ${SQUAD_COLUMNS}, COUNT(m2.user_id) AS "memberCount", MAX(CASE WHEN m2.user_id = $1 THEN m2.role END) AS "viewerRole"
         FROM squads s
         LEFT JOIN squad_members m2 ON m2.squad_id = s.id
         WHERE s.visibility = 'public' OR EXISTS (SELECT 1 FROM squad_members m1 WHERE m1.squad_id = s.id AND m1.user_id = $1)
         GROUP BY s.id
         ORDER BY s.created_at DESC`,
        [userId],
      );
      return result.rows.map(mapSquad);
    },
    async squad(id) { const result = await query(`SELECT ${SQUAD_COLUMNS} FROM squads s WHERE s.id = $1`, [id]); return mapSquad(result.rows[0]); },
    async squadMembership(squadId, userId) { userId = requireUserId(userId); const result = await query('SELECT squad_id AS "squadId", user_id AS "userId", role, created_at AS "createdAt" FROM squad_members WHERE squad_id = $1 AND user_id = $2', [squadId, userId]); return result.rows[0] || null; },
    async createSquad({ id, ownerId, name, description, visibility, avatarUrl, positionSharingMode, createdAt }) {
      ownerId = requireUserId(ownerId);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query(`INSERT INTO squads (id, owner_id, name, description, visibility, avatar_url, position_sharing_mode, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)`, [id, ownerId, name, description || '', visibility, avatarUrl || null, positionSharingMode || 'all', createdAt]);
        await client.query(`INSERT INTO squad_members (squad_id, user_id, role, created_at) VALUES ($1,$2,'owner',$3)`, [id, ownerId, createdAt]);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
      return this.squad(id);
    },
    async updateSquad(id, patch) {
      const fields = { name: patch.name, description: patch.description, visibility: patch.visibility, avatar_url: patch.avatarUrl, position_sharing_mode: patch.positionSharingMode };
      const keys = Object.keys(fields).filter((key) => fields[key] !== undefined);
      if (!keys.length) return this.squad(id);
      const setClause = keys.map((key, index) => `${key} = $${index + 2}`).join(', ');
      await query(`UPDATE squads SET ${setClause}, updated_at = now() WHERE id = $1`, [id, ...keys.map((key) => fields[key])]);
      return this.squad(id);
    },
    async deleteSquad(id) {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM squad_moderation_actions WHERE report_id IN (SELECT id FROM squad_post_reports WHERE squad_id = $1)', [id]);
        await client.query('DELETE FROM squad_post_reports WHERE squad_id = $1', [id]);
        await client.query('DELETE FROM squad_user_controls WHERE squad_id = $1', [id]);
        await client.query('DELETE FROM squad_invites WHERE squad_id = $1', [id]);
        await client.query('DELETE FROM squad_posts WHERE squad_id = $1', [id]);
        await client.query('DELETE FROM squad_members WHERE squad_id = $1', [id]);
        await client.query('DELETE FROM squads WHERE id = $1', [id]);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    },
    async squadMembers(squadId) {
      const result = await query(`SELECT m.squad_id AS "squadId", m.user_id AS "userId", m.role, m.created_at AS "createdAt", u.name, u.email FROM squad_members m JOIN users u ON u.id = m.user_id WHERE m.squad_id = $1 ORDER BY m.created_at ASC`, [squadId]);
      return result.rows;
    },
    async addSquadMember(squadId, userId, role = 'member') {
      userId = requireUserId(userId);
      await query(`INSERT INTO squad_members (squad_id, user_id, role, created_at) VALUES ($1,$2,$3, now()) ON CONFLICT (squad_id, user_id) DO NOTHING`, [squadId, userId, role]);
      return this.squadMembership(squadId, userId);
    },
    async updateSquadMemberRole(squadId, userId, role) {
      userId = requireUserId(userId);
      await query('UPDATE squad_members SET role = $3 WHERE squad_id = $1 AND user_id = $2', [squadId, userId, role]);
      return this.squadMembership(squadId, userId);
    },
    async removeSquadMember(squadId, userId) { userId = requireUserId(userId); await query('DELETE FROM squad_members WHERE squad_id = $1 AND user_id = $2', [squadId, userId]); },
    async listMatchChat(eventId, { after = 0, limit = 30 } = {}) {
      const columns = `m.seq::int AS seq, m.id, m.event_id AS "eventId", m.user_id AS "userId", COALESCE(m.author_name, u.name) AS name, m.body, m.kind, m.bet_id AS "betId", m.translations, m.created_at AS "createdAt", u.is_synthetic AS synthetic`;
      const result = after > 0
        ? await query(`SELECT ${columns} FROM match_chat_messages m JOIN users u ON u.id = m.user_id WHERE m.event_id = $1 AND m.seq > $2 ORDER BY m.seq ASC LIMIT $3`, [eventId, after, limit])
        : await query(`SELECT * FROM (SELECT ${columns} FROM match_chat_messages m JOIN users u ON u.id = m.user_id WHERE m.event_id = $1 ORDER BY m.seq DESC LIMIT $2) latest ORDER BY seq ASC`, [eventId, limit]);
      return result.rows.map((row) => ({ ...row, createdAt: new Date(row.createdAt).toISOString() }));
    },
    async createMatchChatMessage({ id, eventId, userId, authorName = null, body, kind = 'user', betId = null, translations = null, createdAt }) {
      userId = requireUserId(userId);
      const result = await query(`WITH inserted AS (
          INSERT INTO match_chat_messages (id, event_id, user_id, author_name, body, kind, bet_id, translations, created_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *)
        SELECT i.seq::int AS seq, i.id, i.event_id AS "eventId", i.user_id AS "userId", COALESCE(i.author_name, u.name) AS name, i.body, i.kind, i.bet_id AS "betId", i.translations, i.created_at AS "createdAt", u.is_synthetic AS synthetic
        FROM inserted i JOIN users u ON u.id = i.user_id`, [id, eventId, userId, authorName, body, kind, betId, translations ? JSON.stringify(translations) : null, createdAt]);
      return { ...result.rows[0], createdAt: new Date(result.rows[0].createdAt).toISOString() };
    },
    async matchChatActiveCount(eventId, sinceIso) {
      const result = await query('SELECT COUNT(DISTINCT user_id)::int AS count FROM match_chat_messages WHERE event_id = $1 AND created_at >= $2', [eventId, sinceIso]);
      return result.rows[0].count;
    },
    async recentEventBets(eventId, sinceIso, limit = 40) {
      const result = await query(`SELECT id, outcome, stake_minor, accepted_at FROM (SELECT id, outcome, stake_minor, accepted_at FROM bets WHERE event_id = $1 AND COALESCE(market_type, 'MATCH_RESULT') = 'MATCH_RESULT' AND outcome IN ('home','draw','away') AND accepted_at > $2 ORDER BY accepted_at DESC LIMIT $3) recent ORDER BY accepted_at ASC`, [eventId, sinceIso, limit]);
      return result.rows.map((row) => ({ id: row.id, outcome: row.outcome, stakeMinor: Number(row.stake_minor), at: new Date(row.accepted_at).toISOString() }));
    },
    async creditSyntheticWallet(userId, amountMinor, { id, createdAt = new Date().toISOString() } = {}) {
      userId = requireUserId(userId);
      if (!(amountMinor > 0)) return null;
      return withTransaction(async (client) => {
        const wallet = (await client.query('SELECT w.id FROM wallets w JOIN users u ON u.id = w.user_id WHERE w.user_id = $1 AND u.is_synthetic', [userId])).rows[0];
        if (!wallet) return null;
        const key = id || `credit-${userId}-${Date.now()}`;
        await devFund(client, { userId, walletId: wallet.id, amountMinor, idempotencyKey: key, entryId: id || undefined, type: 'adjustment_credit', description: 'Simulation top-up', createdAt });
        return (await readWallet(client, userId)).availableMinor;
      });
    },
    async ensureSyntheticUser({ id, name, persona = null }) {
      await query('INSERT INTO users (id, name, created_at, is_synthetic, persona) VALUES ($1,$2,now(),true,$3) ON CONFLICT (id) DO NOTHING', [id, name, persona ? JSON.stringify(persona) : null]);
      await this.ensureWallet(id);
    },
    async purgeSyntheticUsers() {
      // Simulated users are fake by definition, so everything they own (bets, ledger, settlements, chat) goes with them.
      // The ledger is append-only; this one transaction is allowed to delete, and only rows belonging to synthetic users.
      return withTransaction(async (client) => {
        await client.query(`SELECT set_config('rovva.allow_ledger_purge', 'on', true)`);
        const synthetic = `SELECT id FROM users WHERE is_synthetic`;
        const syntheticTx = `SELECT id FROM financial_transactions WHERE user_id IN (${synthetic})`;
        const messages = (await client.query(`DELETE FROM match_chat_messages WHERE user_id IN (${synthetic})`)).rowCount;
        await client.query(`DELETE FROM squad_posts WHERE user_id IN (${synthetic})`);
        await client.query(`DELETE FROM squad_members WHERE user_id IN (${synthetic})`);
        await client.query(`DELETE FROM settlements WHERE bet_id IN (SELECT id FROM bets WHERE user_id IN (${synthetic}))`);
        await client.query(`DELETE FROM reconciliation_items WHERE transaction_id IN (${syntheticTx})`);
        await client.query(`DELETE FROM webhook_inbox WHERE transaction_id IN (${syntheticTx})`);
        await client.query(`DELETE FROM ledger_entries WHERE transaction_id IN (${syntheticTx}) OR account_id IN (SELECT id FROM ledger_accounts WHERE user_id IN (${synthetic}))`);
        await client.query(`DELETE FROM financial_transaction_events WHERE transaction_id IN (${syntheticTx})`);
        await client.query(`DELETE FROM chapa_payment_intents WHERE user_id IN (${synthetic})`);
        await client.query(`DELETE FROM financial_transactions WHERE user_id IN (${synthetic})`);
        await client.query(`DELETE FROM bet_operations WHERE user_id IN (${synthetic})`);
        const bets = (await client.query(`DELETE FROM bets WHERE user_id IN (${synthetic})`)).rowCount;
        await client.query(`DELETE FROM ledger_accounts WHERE user_id IN (${synthetic})`);
        await client.query(`DELETE FROM wallets WHERE user_id IN (${synthetic})`);
        const users = (await client.query('DELETE FROM users WHERE is_synthetic')).rowCount;
        return { users, messages, bets };
      });
    },
    async listSquadPosts(squadId, { after = 0, limit = 50 } = {}) {
      const columns = `p.seq::int AS seq, p.id, p.squad_id AS "squadId", p.user_id AS "userId", u.name, p.bet_id AS "betId", p.body, p.translations, p.hidden_at AS "hiddenAt", p.created_at AS "createdAt"`;
      const result = after > 0
        ? await query(`SELECT ${columns} FROM squad_posts p JOIN users u ON u.id = p.user_id WHERE p.squad_id = $1 AND p.seq > $2 ORDER BY p.seq ASC LIMIT $3`, [squadId, after, limit])
        : await query(`SELECT * FROM (SELECT ${columns} FROM squad_posts p JOIN users u ON u.id = p.user_id WHERE p.squad_id = $1 ORDER BY p.seq DESC LIMIT $2) latest ORDER BY seq ASC`, [squadId, limit]);
      return result.rows;
    },
    async squadPost(squadId, postId) {
      return (await query('SELECT id, squad_id AS "squadId", user_id AS "userId", body, hidden_at AS "hiddenAt" FROM squad_posts WHERE squad_id = $1 AND id = $2', [squadId, postId])).rows[0] || null;
    },
    async recentSquadPostCount(squadId, userId, since) {
      return Number((await query('SELECT COUNT(*)::int AS count FROM squad_posts WHERE squad_id = $1 AND user_id = $2 AND created_at >= $3', [squadId, userId, since])).rows[0].count);
    },
    async squadControls(squadId, actorId) {
      return (await query('SELECT squad_id AS "squadId", actor_user_id AS "actorUserId", target_user_id AS "targetUserId", kind, created_at AS "createdAt" FROM squad_user_controls WHERE squad_id = $1 AND actor_user_id = $2', [squadId, actorId])).rows;
    },
    async setSquadControl(squadId, actorId, targetId, kind, enabled) {
      if (enabled) await query('INSERT INTO squad_user_controls (squad_id, actor_user_id, target_user_id, kind) VALUES ($1,$2,$3,$4) ON CONFLICT (squad_id, actor_user_id, target_user_id, kind) DO NOTHING', [squadId, actorId, targetId, kind]);
      else await query('DELETE FROM squad_user_controls WHERE squad_id = $1 AND actor_user_id = $2 AND target_user_id = $3 AND kind = $4', [squadId, actorId, targetId, kind]);
      return { enabled };
    },
    async reportSquadPost({ id, squadId, postId, reporterId, reason, createdAt }) {
      return (await query(`INSERT INTO squad_post_reports (id, squad_id, post_id, reporter_id, reason, created_at) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (post_id, reporter_id) DO UPDATE SET reason = squad_post_reports.reason
        RETURNING id, squad_id AS "squadId", post_id AS "postId", reporter_id AS "reporterId", reason, status, created_at AS "createdAt"`, [id, squadId, postId, reporterId, reason, createdAt])).rows[0];
    },
    async squadReports(status = 'open') {
      return (await query(`SELECT r.id, r.squad_id AS "squadId", r.post_id AS "postId", r.reporter_id AS "reporterId", r.reason, r.status, r.created_at AS "createdAt", r.reviewed_at AS "reviewedAt", r.reviewed_by AS "reviewedBy", p.body AS "postBody", p.user_id AS "postAuthorId"
        FROM squad_post_reports r JOIN squad_posts p ON p.id = r.post_id WHERE r.status = $1 ORDER BY r.created_at ASC LIMIT 100`, [status])).rows;
    },
    async reviewSquadReport(id, actorId, decision, at) {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const result = await client.query('SELECT id, post_id AS "postId", status FROM squad_post_reports WHERE id = $1 FOR UPDATE', [id]);
        const report = result.rows[0];
        if (!report) { await client.query('ROLLBACK'); return null; }
        if (report.status !== 'open') { await client.query('ROLLBACK'); return report; }
        if (decision === 'hide') await client.query('UPDATE squad_posts SET hidden_at = $2 WHERE id = $1', [report.postId, at]);
        await client.query('UPDATE squad_post_reports SET status = $2, reviewed_by = $3, reviewed_at = $4 WHERE id = $1', [id, decision === 'hide' ? 'reviewed' : 'dismissed', actorId, at]);
        await client.query('INSERT INTO squad_moderation_actions (report_id, actor_id, decision, created_at) VALUES ($1,$2,$3,$4)', [id, actorId, decision, at]);
        await client.query('COMMIT');
        return { ...report, status: decision === 'hide' ? 'reviewed' : 'dismissed', reviewedBy: actorId, reviewedAt: at };
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    },
    async createSquadPost({ id, squadId, userId, betId = null, body, translations = null, createdAt }) {
      userId = requireUserId(userId);
      const result = await query(`INSERT INTO squad_posts (id, squad_id, user_id, bet_id, body, translations, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        RETURNING seq::int AS seq, id, squad_id AS "squadId", user_id AS "userId", bet_id AS "betId", body, translations, created_at AS "createdAt"`, [id, squadId, userId, betId, body, translations ? JSON.stringify(translations) : null, createdAt]);
      const user = await this.user(userId);
      return { ...result.rows[0], name: user?.name || 'Rovva player' };
    },
    async squadPositions(squadId) {
      const result = await query(`SELECT b.id, b.user_id AS "userId", u.name AS "user", b.event_id AS "eventId", b.outcome, b.odds,
          b.stake_minor AS "stakeMinor", b.potential_return_minor AS "potentialReturnMinor", b.status,
          b.accepted_at AS "acceptedAt", b.updated_at AS "updatedAt", b.settled_at AS "settledAt", b.settlement_reason AS "settlementReason",
          e.home_team AS home, e.away_team AS away
        FROM bets b
        JOIN users u ON u.id = b.user_id
        JOIN events e ON e.id = b.event_id
        JOIN squads sq ON sq.id = $1
        WHERE EXISTS (SELECT 1 FROM squad_members sm WHERE sm.squad_id = $1 AND sm.user_id = b.user_id)
          AND (sq.position_sharing_mode = 'all' OR EXISTS (SELECT 1 FROM squad_posts sp WHERE sp.squad_id = $1 AND sp.bet_id = b.id))
        ORDER BY b.accepted_at DESC`, [squadId]);
      return result.rows.map((row) => ({ ...row, odds: Number(row.odds), stakeMinor: Number(row.stakeMinor), potentialReturnMinor: Number(row.potentialReturnMinor) }));
    },
    async createSquadInvite({ id, squadId, code, createdBy, createdAt, expiresAt }) {
      const expiry = expiresAt || new Date(new Date(createdAt).getTime() + 7 * 86400000).toISOString();
      const result = await query(`INSERT INTO squad_invites (id, squad_id, code, created_by, status, created_at, expires_at) VALUES ($1,$2,$3,$4,'pending',$5,$6) RETURNING id, squad_id AS "squadId", code, created_by AS "createdBy", status, created_at AS "createdAt", expires_at AS "expiresAt", revoked_at AS "revokedAt"`, [id, squadId, code, createdBy, createdAt, expiry]);
      return result.rows[0];
    },
    async listSquadInvites(squadId) {
      const result = await query(`SELECT id, squad_id AS "squadId", code, created_by AS "createdBy", status, created_at AS "createdAt", expires_at AS "expiresAt", revoked_at AS "revokedAt", accepted_by AS "acceptedBy", accepted_at AS "acceptedAt" FROM squad_invites WHERE squad_id = $1 ORDER BY created_at DESC`, [squadId]);
      return result.rows;
    },
    async squadInviteByCode(code) {
      const result = await query(`SELECT id, squad_id AS "squadId", code, created_by AS "createdBy", status, created_at AS "createdAt", expires_at AS "expiresAt", revoked_at AS "revokedAt", accepted_by AS "acceptedBy", accepted_at AS "acceptedAt" FROM squad_invites WHERE code = $1`, [code]);
      return result.rows[0] || null;
    },
    async revokeSquadInvite(squadId, inviteId) {
      const result = await query(`UPDATE squad_invites SET status = CASE WHEN status = 'pending' THEN 'revoked' ELSE status END, revoked_at = CASE WHEN status = 'pending' THEN now() ELSE revoked_at END WHERE id = $1 AND squad_id = $2 RETURNING id, squad_id AS "squadId", code, status, created_at AS "createdAt", expires_at AS "expiresAt", revoked_at AS "revokedAt"`, [inviteId, squadId]);
      return result.rows[0] || null;
    },
    async acceptSquadInvite(code, userId) {
      userId = requireUserId(userId);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const inviteResult = await client.query(`SELECT id, squad_id AS "squadId", status, accepted_by AS "acceptedBy", expires_at AS "expiresAt" FROM squad_invites WHERE code = $1 FOR UPDATE`, [code]);
        const invite = inviteResult.rows[0];
        if (!invite) throw Object.assign(new Error('Invite not found.'), { statusCode: 404 });
        if (invite.status === 'accepted' && invite.acceptedBy === userId) {
          const existingMembership = await client.query('SELECT 1 FROM squad_members WHERE squad_id = $1 AND user_id = $2', [invite.squadId, userId]);
          if (existingMembership.rowCount) { await client.query('COMMIT'); return invite.squadId; }
        }
        if (invite.status !== 'pending') throw Object.assign(new Error('Invite is no longer valid.'), { statusCode: 409 });
        if (invite.expiresAt && new Date(invite.expiresAt).getTime() <= Date.now()) {
          await client.query(`UPDATE squad_invites SET status = 'revoked', revoked_at = now() WHERE id = $1`, [invite.id]);
          throw Object.assign(new Error('Invite has expired.'), { statusCode: 409 });
        }
        await client.query(`UPDATE squad_invites SET status = 'accepted', accepted_by = $1, accepted_at = now() WHERE id = $2`, [userId, invite.id]);
        await client.query(`INSERT INTO squad_members (squad_id, user_id, role, created_at) VALUES ($1,$2,'member', now()) ON CONFLICT (squad_id, user_id) DO NOTHING`, [invite.squadId, userId]);
        await client.query('COMMIT');
        return invite.squadId;
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    },
  };
}

export function createStoreFromEnvironment() {
  if (process.env.ROVVA_DB_MODE === 'json') return null;
  return createPostgresStore();
}
