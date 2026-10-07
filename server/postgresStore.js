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
    marketId: row.marketId || row.market_id || null,
    selectionId: row.selectionId || row.selection_id || null,
    marketType: row.marketType || row.market_type || 'MATCH_RESULT',
    period: row.period || 'FULL_MATCH',
    line: row.line == null ? null : Number(row.line),
    selectionLabel: row.selectionLabel || row.selection_label || row.outcome,
  };
}

function mapLedger(row) {
  if (!row) return null;
  return { ...row, amountMinor: Number(row.amount_minor), balanceAfterMinor: Number(row.balance_after_minor), createdAt: row.created_at };
}

const SQUAD_COLUMNS = `s.id, s.owner_id AS "ownerId", s.name, s.description, s.visibility, s.avatar_url AS "avatarUrl", s.position_sharing_mode AS "positionSharingMode", s.created_at AS "createdAt", s.updated_at AS "updatedAt"`;

function mapSquad(row) {
  if (!row) return null;
  return { ...row, memberCount: row.memberCount != null ? Number(row.memberCount) : undefined };
}

export function createPostgresStore({ connectionString = process.env.DATABASE_URL, pool, max = 10 } = {}) {
  if (!pool && !connectionString) throw new Error('DATABASE_URL is required for the PostgreSQL repository.');
  const db = pool || new Pool({ connectionString, max, application_name: 'rovva-bet-demo' });
  const query = (text, values) => db.query(text, values);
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
    async user(userId = 'demo-user') { const result = await query('SELECT id, name, email, phone, auth_provider AS "authProvider", auth_subject AS "authSubject", created_at AS "createdAt" FROM users WHERE id = $1', [userId]); return result.rows[0] || null; },
    async upsertUser(user) {
      const result = await query(`INSERT INTO users (id, name, email, phone, auth_provider, auth_subject, created_at) VALUES ($1,$2,$3,$4,$5,$6,now()) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, email = EXCLUDED.email, phone = EXCLUDED.phone, auth_provider = EXCLUDED.auth_provider, auth_subject = EXCLUDED.auth_subject RETURNING id, name, email, phone, auth_provider AS "authProvider", auth_subject AS "authSubject", created_at AS "createdAt"`, [user.id, user.name || user.email || 'Rovva player', user.email || null, user.phone || null, user.authProvider || null, user.authSubject || null]);
      await query(`INSERT INTO wallets (id, user_id, currency, balance_minor, opening_balance_minor) VALUES ($1,$2,'ETB',100000,100000) ON CONFLICT (user_id) DO NOTHING`, [`wallet-${user.id}`, user.id]);
      return result.rows[0];
    },
    async wallet(userId = 'demo-user') { const result = await query('SELECT id, user_id AS "userId", currency, balance_minor AS "balanceMinor", opening_balance_minor AS "openingBalanceMinor" FROM wallets WHERE user_id = $1', [userId]); const row = result.rows[0]; return row ? { ...row, balanceMinor: Number(row.balanceMinor), openingBalanceMinor: Number(row.openingBalanceMinor) } : null; },
    async serializeWallet(userId = 'demo-user') { const row = await this.wallet(userId); return { ...row, balance: fromMinorUnits(row.balanceMinor) }; },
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
    async quote(id) { const result = await query(`SELECT q.id, q.version, q.odds, q.quoted_at AS "quotedAt", q.expires_at AS "expiresAt", m.event_id AS "eventId", m.id AS "marketId", m.type AS "marketType", m.period, m.line, s.id AS "selectionId", s.outcome, s.label AS "selectionLabel" FROM quotes q JOIN selections s ON s.id = q.selection_id JOIN markets m ON m.id = s.market_id WHERE q.id = $1`, [id]); const row = result.rows[0]; return row ? { ...row, odds: Number(row.odds), line: row.line == null ? null : Number(row.line) } : null; },
    async bets(userId = 'demo-user') { const result = await query('SELECT id, user_id AS "userId", event_id AS "eventId", quote_id AS "quoteId", provider_bet_id AS "providerBetId", idempotency_key AS "idempotencyKey", outcome, market_id AS "marketId", selection_id AS "selectionId", market_type AS "marketType", period, line, selection_label AS "selectionLabel", odds, stake_minor, potential_return_minor, status, accepted_at, updated_at, settled_at, settlement_reason FROM bets WHERE user_id = $1 ORDER BY accepted_at DESC', [userId]); return result.rows.map(mapBet); },
    async bet(id, userId = 'demo-user') { const result = await query('SELECT id, user_id AS "userId", event_id AS "eventId", quote_id AS "quoteId", provider_bet_id AS "providerBetId", idempotency_key AS "idempotencyKey", outcome, market_id AS "marketId", selection_id AS "selectionId", market_type AS "marketType", period, line, selection_label AS "selectionLabel", odds, stake_minor, potential_return_minor, status, accepted_at, updated_at, settled_at, settlement_reason FROM bets WHERE id = $1 AND user_id = $2', [id, userId]); return mapBet(result.rows[0]); },
    async ledger(userId = 'demo-user') { const result = await query('SELECT l.id, l.wallet_id AS "walletId", l.bet_id AS "betId", l.type, l.amount_minor, l.balance_after_minor, l.created_at, l.description FROM ledger_entries l JOIN wallets w ON w.id = l.wallet_id WHERE w.user_id = $1 ORDER BY l.created_at DESC', [userId]); return result.rows.map(mapLedger); },
    async acceptBetTransaction({ bet, ledgerEntry, auditEvent }) {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        // Requests carrying the same idempotency key run one at a time, so a double tap gets the original bet back, not an error.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`bet-key:${bet.idempotencyKey}`]);
        const existing = await client.query('SELECT id, user_id AS "userId", event_id AS "eventId", quote_id AS "quoteId", provider_bet_id AS "providerBetId", idempotency_key AS "idempotencyKey", outcome, market_id AS "marketId", selection_id AS "selectionId", market_type AS "marketType", period, line, selection_label AS "selectionLabel", odds, stake_minor, potential_return_minor, status, accepted_at, updated_at, settled_at, settlement_reason FROM bets WHERE idempotency_key = $1 AND user_id = $2 FOR UPDATE', [bet.idempotencyKey, bet.userId]);
        if (existing.rows[0]) {
          // Read the balance on this transaction's own connection: asking the pool for another one while the pool is full of waiters would deadlock.
          const current = await client.query('SELECT balance_minor FROM wallets WHERE user_id = $1', [bet.userId]);
          await client.query('COMMIT');
          return { duplicate: true, bet: mapBet(existing.rows[0]), ledgerEntry: null, balanceMinor: Number(current.rows[0]?.balance_minor) };
        }
        const walletResult = await client.query('SELECT id, balance_minor FROM wallets WHERE user_id = $1 FOR UPDATE', [bet.userId]);
        const walletId = walletResult.rows[0]?.id;
        const balanceMinor = Number(walletResult.rows[0]?.balance_minor);
        if (balanceMinor < bet.stakeMinor) throw new Error('Insufficient demo balance.');
        const balanceAfterMinor = balanceMinor - bet.stakeMinor;
        const acceptedAt = bet.acceptedAt;
        await client.query(`INSERT INTO bets (id,user_id,event_id,quote_id,provider_bet_id,idempotency_key,outcome,market_id,selection_id,market_type,period,line,selection_label,odds,stake_minor,potential_return_minor,status,accepted_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`, [bet.id, bet.userId, bet.eventId, bet.quoteId, bet.providerBetId, bet.idempotencyKey, bet.outcome, bet.marketId, bet.selectionId, bet.marketType, bet.period, bet.line, bet.selectionLabel, bet.odds, bet.stakeMinor, bet.potentialReturnMinor, bet.status, acceptedAt, acceptedAt]);
        await client.query(`INSERT INTO ledger_entries (id,wallet_id,bet_id,type,amount_minor,balance_after_minor,created_at,description) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [ledgerEntry.id, walletId, bet.id, ledgerEntry.type, ledgerEntry.amountMinor, balanceAfterMinor, ledgerEntry.createdAt, ledgerEntry.description]);
        await client.query('UPDATE wallets SET balance_minor = $1 WHERE id = $2', [balanceAfterMinor, walletId]);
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
        const walletResult = await client.query('SELECT id, balance_minor FROM wallets WHERE user_id = $1 FOR UPDATE', [bet.userId]);
        const walletId = walletResult.rows[0]?.id;
        const balanceMinor = Number(walletResult.rows[0].balance_minor);
        const balanceAfterMinor = balanceMinor + settlement.creditMinor;
        if (balanceAfterMinor < 0) throw new Error('Settlement would make the wallet negative.');
        await client.query('UPDATE bets SET status = $1, updated_at = $2, settled_at = $3, settlement_reason = $4 WHERE id = $5', [bet.status, bet.updatedAt, bet.settledAt, bet.settlementReason || '', bet.id]);
        await client.query('INSERT INTO settlements (id,bet_id,result,credit_minor,reason,created_at) VALUES ($1,$2,$3,$4,$5,$6)', [settlement.id, bet.id, settlement.result, settlement.creditMinor, settlement.reason, settlement.createdAt]);
        if (ledgerEntry) await client.query(`INSERT INTO ledger_entries (id,wallet_id,bet_id,type,amount_minor,balance_after_minor,created_at,description) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [ledgerEntry.id, walletId, bet.id, ledgerEntry.type, ledgerEntry.amountMinor, balanceAfterMinor, ledgerEntry.createdAt, ledgerEntry.description]);
        await client.query('UPDATE wallets SET balance_minor = $1 WHERE id = $2', [balanceAfterMinor, walletId]);
        await client.query('INSERT INTO audit_events (id, action, entity_id, created_at) VALUES ($1,$2,$3,$4)', [auditEvent.id, auditEvent.action, auditEvent.entityId, auditEvent.createdAt]);
        await client.query('COMMIT');
        return { bet, settlement, ledgerEntry: ledgerEntry ? { ...ledgerEntry, balanceAfterMinor } : null, balanceMinor: balanceAfterMinor };
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    },
    async listSquads(userId = 'demo-user') {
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
    async squadMembership(squadId, userId) { const result = await query('SELECT squad_id AS "squadId", user_id AS "userId", role, created_at AS "createdAt" FROM squad_members WHERE squad_id = $1 AND user_id = $2', [squadId, userId]); return result.rows[0] || null; },
    async createSquad({ id, ownerId, name, description, visibility, avatarUrl, positionSharingMode, createdAt }) {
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
      await query(`INSERT INTO squad_members (squad_id, user_id, role, created_at) VALUES ($1,$2,$3, now()) ON CONFLICT (squad_id, user_id) DO NOTHING`, [squadId, userId, role]);
      return this.squadMembership(squadId, userId);
    },
    async updateSquadMemberRole(squadId, userId, role) {
      await query('UPDATE squad_members SET role = $3 WHERE squad_id = $1 AND user_id = $2', [squadId, userId, role]);
      return this.squadMembership(squadId, userId);
    },
    async removeSquadMember(squadId, userId) { await query('DELETE FROM squad_members WHERE squad_id = $1 AND user_id = $2', [squadId, userId]); },
    async listMatchChat(eventId, { after = 0, limit = 30 } = {}) {
      const columns = `m.seq::int AS seq, m.id, m.event_id AS "eventId", m.user_id AS "userId", COALESCE(m.author_name, u.name) AS name, m.body, m.kind, m.bet_id AS "betId", m.translations, m.created_at AS "createdAt", u.is_synthetic AS synthetic`;
      const result = after > 0
        ? await query(`SELECT ${columns} FROM match_chat_messages m JOIN users u ON u.id = m.user_id WHERE m.event_id = $1 AND m.seq > $2 ORDER BY m.seq ASC LIMIT $3`, [eventId, after, limit])
        : await query(`SELECT * FROM (SELECT ${columns} FROM match_chat_messages m JOIN users u ON u.id = m.user_id WHERE m.event_id = $1 ORDER BY m.seq DESC LIMIT $2) latest ORDER BY seq ASC`, [eventId, limit]);
      return result.rows.map((row) => ({ ...row, createdAt: new Date(row.createdAt).toISOString() }));
    },
    async createMatchChatMessage({ id, eventId, userId, authorName = null, body, kind = 'user', betId = null, translations = null, createdAt }) {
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
      if (!(amountMinor > 0)) return null;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const wallet = (await client.query('SELECT w.id FROM wallets w JOIN users u ON u.id = w.user_id WHERE w.user_id = $1 AND u.is_synthetic FOR UPDATE OF w', [userId])).rows[0];
        if (!wallet) { await client.query('ROLLBACK'); return null; }
        const balance = Number((await client.query('UPDATE wallets SET balance_minor = balance_minor + $1 WHERE id = $2 RETURNING balance_minor', [amountMinor, wallet.id])).rows[0].balance_minor);
        await client.query(`INSERT INTO ledger_entries (id,wallet_id,bet_id,type,amount_minor,balance_after_minor,created_at,description) VALUES ($1,$2,NULL,'adjustment_credit',$3,$4,$5,'Simulation top-up')`, [id || `credit-${userId}-${Date.now()}`, wallet.id, amountMinor, balance, createdAt]);
        await client.query('COMMIT');
        return balance;
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    },
    async ensureSyntheticUser({ id, name, persona = null }) {
      await query('INSERT INTO users (id, name, created_at, is_synthetic, persona) VALUES ($1,$2,now(),true,$3) ON CONFLICT (id) DO NOTHING', [id, name, persona ? JSON.stringify(persona) : null]);
      await query(`INSERT INTO wallets (id, user_id, currency, balance_minor, opening_balance_minor) VALUES ($1,$2,'ETB',100000,100000) ON CONFLICT DO NOTHING`, [`wallet-${id}`, id]);
    },
    async purgeSyntheticUsers() {
      // Simulated users are fake by definition, so everything they own (bets, ledger, settlements, chat) goes with them.
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const synthetic = `SELECT id FROM users WHERE is_synthetic`;
        const messages = (await client.query(`DELETE FROM match_chat_messages WHERE user_id IN (${synthetic})`)).rowCount;
        await client.query(`DELETE FROM squad_posts WHERE user_id IN (${synthetic})`);
        await client.query(`DELETE FROM squad_members WHERE user_id IN (${synthetic})`);
        await client.query(`DELETE FROM settlements WHERE bet_id IN (SELECT id FROM bets WHERE user_id IN (${synthetic}))`);
        await client.query(`DELETE FROM ledger_entries WHERE wallet_id IN (SELECT id FROM wallets WHERE user_id IN (${synthetic}))`);
        const bets = (await client.query(`DELETE FROM bets WHERE user_id IN (${synthetic})`)).rowCount;
        await client.query(`DELETE FROM wallets WHERE user_id IN (${synthetic})`);
        const users = (await client.query('DELETE FROM users WHERE is_synthetic')).rowCount;
        await client.query('COMMIT');
        return { users, messages, bets };
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    },
    async listSquadPosts(squadId, { after = 0, limit = 50 } = {}) {
      const columns = `p.seq::int AS seq, p.id, p.squad_id AS "squadId", p.user_id AS "userId", u.name, p.bet_id AS "betId", p.body, p.translations, p.created_at AS "createdAt"`;
      const result = after > 0
        ? await query(`SELECT ${columns} FROM squad_posts p JOIN users u ON u.id = p.user_id WHERE p.squad_id = $1 AND p.seq > $2 ORDER BY p.seq ASC LIMIT $3`, [squadId, after, limit])
        : await query(`SELECT * FROM (SELECT ${columns} FROM squad_posts p JOIN users u ON u.id = p.user_id WHERE p.squad_id = $1 ORDER BY p.seq DESC LIMIT $2) latest ORDER BY seq ASC`, [squadId, limit]);
      return result.rows;
    },
    async createSquadPost({ id, squadId, userId, betId = null, body, translations = null, createdAt }) {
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
    async createSquadInvite({ id, squadId, code, createdBy, createdAt }) {
      const result = await query(`INSERT INTO squad_invites (id, squad_id, code, created_by, status, created_at) VALUES ($1,$2,$3,$4,'pending',$5) RETURNING id, squad_id AS "squadId", code, created_by AS "createdBy", status, created_at AS "createdAt"`, [id, squadId, code, createdBy, createdAt]);
      return result.rows[0];
    },
    async squadInviteByCode(code) {
      const result = await query(`SELECT id, squad_id AS "squadId", code, created_by AS "createdBy", status, created_at AS "createdAt", accepted_by AS "acceptedBy", accepted_at AS "acceptedAt" FROM squad_invites WHERE code = $1`, [code]);
      return result.rows[0] || null;
    },
    async acceptSquadInvite(code, userId) {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const inviteResult = await client.query(`SELECT id, squad_id AS "squadId", status FROM squad_invites WHERE code = $1 FOR UPDATE`, [code]);
        const invite = inviteResult.rows[0];
        if (!invite) throw Object.assign(new Error('Invite not found.'), { statusCode: 404 });
        if (invite.status !== 'pending') throw Object.assign(new Error('Invite is no longer valid.'), { statusCode: 409 });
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
