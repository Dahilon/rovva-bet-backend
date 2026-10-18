-- Phase 2: production-shaped ledger and wallet state machine.
-- See RovvaBetApp/docs/PHASE2_LEDGER_WALLET_STATE_MACHINE.md.
--
-- Existing wallets/ledger rows (fake money) are converted in place:
--   * every wallet gets a user_available and a user_held account,
--   * every legacy ledger entry becomes a balanced two-leg transaction,
--   * open-bet stakes and in-flight withdrawals are re-classed from "spent" into the held bucket.

-- ---------------------------------------------------------------------------
-- Accounts
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ledger_accounts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('user_available', 'user_held', 'system_provider_clearing', 'system_house', 'system_fake_funding', 'system_legacy')),
  wallet_id TEXT REFERENCES wallets(id),
  user_id TEXT REFERENCES users(id),
  provider TEXT,
  currency TEXT NOT NULL DEFAULT 'ETB' CHECK (currency = 'ETB'),
  -- Cached balance and last sequence, maintained only by server/ledger. Only user accounts are sequenced and locked;
  -- system accounts are derived by SUM(amount) so settlements never queue behind one hot row.
  balance_minor BIGINT NOT NULL DEFAULT 0,
  last_seq BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (kind NOT IN ('user_available', 'user_held') OR (balance_minor >= 0 AND wallet_id IS NOT NULL)),
  CHECK (kind NOT LIKE 'system_%' OR wallet_id IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_accounts_user_kind_idx ON ledger_accounts (wallet_id, kind) WHERE wallet_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ledger_accounts_system_kind_idx ON ledger_accounts (kind, COALESCE(provider, '')) WHERE wallet_id IS NULL;

ALTER TABLE wallets ADD COLUMN IF NOT EXISTS held_minor BIGINT NOT NULL DEFAULT 0 CHECK (held_minor >= 0);

-- ---------------------------------------------------------------------------
-- Transactions, their state history, and the allowed state graph
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS financial_transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id),
  wallet_id TEXT REFERENCES wallets(id),
  kind TEXT NOT NULL CHECK (kind IN ('deposit', 'withdrawal', 'bet_stake', 'bet_settlement', 'cash_out', 'fee', 'adjustment', 'dev_funding', 'legacy')),
  state TEXT NOT NULL CHECK (state IN ('created', 'pending', 'submitted', 'held', 'succeeded', 'failed', 'cancelled', 'expired', 'reversed', 'refunded', 'reconciliation_required')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'ETB' CHECK (currency = 'ETB'),
  idempotency_key TEXT,
  provider TEXT,
  provider_ref TEXT,
  bet_id TEXT REFERENCES bets(id),
  intent_id TEXT,
  reverses_transaction_id TEXT REFERENCES financial_transactions(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  state_changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS financial_transactions_idempotency_idx ON financial_transactions (user_id, kind, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS financial_transactions_provider_ref_idx ON financial_transactions (provider, provider_ref) WHERE provider_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS financial_transactions_user_idx ON financial_transactions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS financial_transactions_open_idx ON financial_transactions (kind, state) WHERE state IN ('pending', 'submitted', 'held', 'reconciliation_required');

CREATE TABLE IF NOT EXISTS financial_transition_rules (
  kind TEXT NOT NULL,
  from_state TEXT NOT NULL,
  to_state TEXT NOT NULL,
  PRIMARY KEY (kind, from_state, to_state)
);

CREATE TABLE IF NOT EXISTS financial_transaction_events (
  id BIGSERIAL PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES financial_transactions(id),
  from_state TEXT,
  to_state TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL CHECK (actor IN ('user', 'system', 'provider', 'operator')),
  provider_event_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS financial_transaction_events_tx_idx ON financial_transaction_events (transaction_id, id);

-- The graph, as data. Anything not listed is rejected by the trigger below.
INSERT INTO financial_transition_rules (kind, from_state, to_state) VALUES
  ('deposit', 'created', 'pending'), ('deposit', 'created', 'failed'), ('deposit', 'created', 'cancelled'),
  ('deposit', 'pending', 'succeeded'), ('deposit', 'pending', 'failed'), ('deposit', 'pending', 'cancelled'), ('deposit', 'pending', 'expired'),
  ('deposit', 'succeeded', 'reversed'), ('deposit', 'succeeded', 'refunded'),
  ('deposit', 'created', 'reconciliation_required'), ('deposit', 'pending', 'reconciliation_required'), ('deposit', 'succeeded', 'reconciliation_required'),
  ('deposit', 'reconciliation_required', 'succeeded'), ('deposit', 'reconciliation_required', 'failed'),
  ('withdrawal', 'created', 'held'), ('withdrawal', 'created', 'failed'), ('withdrawal', 'created', 'cancelled'),
  ('withdrawal', 'held', 'submitted'), ('withdrawal', 'held', 'succeeded'), ('withdrawal', 'held', 'failed'), ('withdrawal', 'held', 'cancelled'),
  ('withdrawal', 'submitted', 'succeeded'), ('withdrawal', 'submitted', 'failed'),
  ('withdrawal', 'succeeded', 'reversed'),
  ('withdrawal', 'held', 'reconciliation_required'), ('withdrawal', 'submitted', 'reconciliation_required'), ('withdrawal', 'succeeded', 'reconciliation_required'),
  ('withdrawal', 'reconciliation_required', 'succeeded'), ('withdrawal', 'reconciliation_required', 'failed'),
  ('bet_stake', 'created', 'held'), ('bet_stake', 'held', 'succeeded'), ('bet_stake', 'held', 'cancelled'),
  ('bet_settlement', 'created', 'succeeded'), ('bet_settlement', 'succeeded', 'reversed'),
  ('cash_out', 'created', 'succeeded'),
  ('fee', 'created', 'succeeded'),
  ('adjustment', 'created', 'succeeded'),
  ('dev_funding', 'created', 'succeeded'),
  ('legacy', 'created', 'succeeded')
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION rovva_enforce_transition() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'created' THEN
      RAISE EXCEPTION 'financial transaction % must start in state created, not %', NEW.id, NEW.state USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT EXISTS (SELECT 1 FROM financial_transition_rules WHERE kind = OLD.kind AND from_state = OLD.state AND to_state = NEW.state) THEN
      RAISE EXCEPTION 'illegal % transition % -> % for transaction %', OLD.kind, OLD.state, NEW.state, OLD.id USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor THEN
    RAISE EXCEPTION 'kind, owner and amount of financial transaction % are immutable', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS financial_transactions_transition ON financial_transactions;
CREATE TRIGGER financial_transactions_transition BEFORE INSERT OR UPDATE ON financial_transactions
  FOR EACH ROW EXECUTE FUNCTION rovva_enforce_transition();

-- ---------------------------------------------------------------------------
-- Ledger entries become the legs of a transaction
-- ---------------------------------------------------------------------------
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS account_id TEXT REFERENCES ledger_accounts(id);
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS transaction_id TEXT REFERENCES financial_transactions(id);
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS seq BIGINT;
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS reverses_entry_id TEXT REFERENCES ledger_entries(id);
ALTER TABLE ledger_entries ALTER COLUMN wallet_id DROP NOT NULL;
ALTER TABLE ledger_entries ALTER COLUMN balance_after_minor DROP NOT NULL;

-- 1) accounts for every existing wallet, and the system accounts the backfill needs
INSERT INTO ledger_accounts (id, kind, wallet_id, user_id)
  SELECT 'acct-avail-' || w.id, 'user_available', w.id, w.user_id FROM wallets w
  ON CONFLICT (id) DO NOTHING;
INSERT INTO ledger_accounts (id, kind, wallet_id, user_id)
  SELECT 'acct-held-' || w.id, 'user_held', w.id, w.user_id FROM wallets w
  ON CONFLICT (id) DO NOTHING;
INSERT INTO ledger_accounts (id, kind) VALUES ('acct-system-legacy', 'system_legacy') ON CONFLICT (id) DO NOTHING;
INSERT INTO ledger_accounts (id, kind) VALUES ('acct-system-house', 'system_house') ON CONFLICT (id) DO NOTHING;
INSERT INTO ledger_accounts (id, kind, provider) VALUES ('acct-system-clearing-chapa', 'system_provider_clearing', 'chapa') ON CONFLICT (id) DO NOTHING;
-- Fake-money source. Production start-up refuses to run if this account has ever funded anything (see server/ledger/selfCheck).
INSERT INTO ledger_accounts (id, kind) VALUES ('acct-system-fake-funding', 'system_fake_funding') ON CONFLICT (id) DO NOTHING;

-- 2) legacy entries: one balanced transaction each, user leg + legacy counter-leg
INSERT INTO financial_transactions (id, user_id, wallet_id, kind, state, amount_minor, bet_id, created_at, updated_at, state_changed_at)
  SELECT 'ftx-legacy-' || l.id, w.user_id, w.id, 'legacy', 'created', abs(l.amount_minor), l.bet_id, l.created_at, l.created_at, l.created_at
  FROM ledger_entries l JOIN wallets w ON w.id = l.wallet_id
  WHERE l.transaction_id IS NULL
  ON CONFLICT (id) DO NOTHING;

-- 3) opening balance: whatever the wallet held before its first recorded entry, funded from the fake-money source
INSERT INTO financial_transactions (id, user_id, wallet_id, kind, state, amount_minor, idempotency_key, created_at, updated_at, state_changed_at)
  SELECT 'ftx-opening-' || w.id, w.user_id, w.id, 'dev_funding', 'created',
         abs(w.balance_minor - COALESCE((SELECT SUM(amount_minor) FROM ledger_entries e WHERE e.wallet_id = w.id AND e.transaction_id IS NULL), 0)),
         'opening:' || w.id, '1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z'
  FROM wallets w
  WHERE NOT EXISTS (SELECT 1 FROM financial_transactions t WHERE t.id = 'ftx-opening-' || w.id)
  ON CONFLICT (id) DO NOTHING;

-- Sequence numbers: opening entry is seq 1, then legacy entries by time.
WITH opening AS (
  SELECT w.id AS wallet_id,
         w.balance_minor - COALESCE((SELECT SUM(amount_minor) FROM ledger_entries e WHERE e.wallet_id = w.id AND e.transaction_id IS NULL), 0) AS amount_minor
  FROM wallets w
)
INSERT INTO ledger_entries (id, wallet_id, bet_id, type, amount_minor, balance_after_minor, created_at, description, account_id, transaction_id, seq)
  SELECT 'opening-' || o.wallet_id || '-a', o.wallet_id, NULL, 'opening_balance', o.amount_minor, o.amount_minor, '1970-01-01T00:00:00Z', 'Opening balance (fake money)',
         'acct-avail-' || o.wallet_id, 'ftx-opening-' || o.wallet_id, 1
  FROM opening o WHERE o.amount_minor <> 0
  ON CONFLICT (id) DO NOTHING;
WITH opening AS (
  SELECT w.id AS wallet_id,
         w.balance_minor - COALESCE((SELECT SUM(amount_minor) FROM ledger_entries e WHERE e.wallet_id = w.id AND e.transaction_id IS NULL), 0) AS amount_minor
  FROM wallets w
)
INSERT INTO ledger_entries (id, wallet_id, bet_id, type, amount_minor, balance_after_minor, created_at, description, account_id, transaction_id, seq)
  SELECT 'opening-' || o.wallet_id || '-cp', NULL, NULL, 'opening_balance', -o.amount_minor, NULL, '1970-01-01T00:00:00Z', 'Opening balance counter-leg',
         'acct-system-fake-funding', 'ftx-opening-' || o.wallet_id, NULL
  FROM opening o WHERE o.amount_minor <> 0
  ON CONFLICT (id) DO NOTHING;

-- Counter-legs for legacy entries (written before the user legs are re-pointed, keyed off the still-null transaction_id).
INSERT INTO ledger_entries (id, wallet_id, bet_id, type, amount_minor, balance_after_minor, created_at, description, account_id, transaction_id, seq)
  SELECT l.id || '-cp', NULL, l.bet_id, l.type, -l.amount_minor, NULL, l.created_at, 'Legacy counter-leg', 'acct-system-legacy', 'ftx-legacy-' || l.id, NULL
  FROM ledger_entries l
  WHERE l.transaction_id IS NULL AND l.wallet_id IS NOT NULL
  ON CONFLICT (id) DO NOTHING;

-- Re-point the legacy user legs and give every user leg a per-account sequence (after the opening entry).
WITH numbered AS (
  SELECT l.id, w.id AS wallet_id,
         ROW_NUMBER() OVER (PARTITION BY l.wallet_id ORDER BY l.created_at, l.id)
           + (CASE WHEN EXISTS (SELECT 1 FROM ledger_entries o WHERE o.id = 'opening-' || w.id || '-a') THEN 1 ELSE 0 END) AS seq
  FROM ledger_entries l JOIN wallets w ON w.id = l.wallet_id
  WHERE l.transaction_id IS NULL
)
UPDATE ledger_entries l SET account_id = 'acct-avail-' || n.wallet_id, transaction_id = 'ftx-legacy-' || l.id, seq = n.seq
  FROM numbered n WHERE l.id = n.id;

-- 4) re-class money that is committed but unfinished into the held bucket
--    Open bets: their stake was debited from available and sits on the legacy counterparty; move it to held.
INSERT INTO financial_transactions (id, user_id, wallet_id, kind, state, amount_minor, bet_id, idempotency_key, created_at, updated_at, state_changed_at)
  SELECT 'ftx-hold-bet-' || b.id, b.user_id, w.id, 'bet_stake', 'created', b.stake_minor, b.id, 'legacy-hold:' || b.id, b.accepted_at, b.accepted_at, b.accepted_at
  FROM bets b JOIN wallets w ON w.user_id = b.user_id
  WHERE b.status IN ('pending', 'accepted', 'live', 'under_review')
  ON CONFLICT (id) DO NOTHING;
INSERT INTO ledger_entries (id, wallet_id, bet_id, type, amount_minor, balance_after_minor, created_at, description, account_id, transaction_id, seq)
  SELECT 'hold-bet-' || b.id || '-h', w.id, b.id, 'bet_hold', b.stake_minor, NULL, b.accepted_at, 'Open bet stake moved to held', 'acct-held-' || w.id, 'ftx-hold-bet-' || b.id, NULL
  FROM bets b JOIN wallets w ON w.user_id = b.user_id WHERE b.status IN ('pending', 'accepted', 'live', 'under_review')
  ON CONFLICT (id) DO NOTHING;
INSERT INTO ledger_entries (id, wallet_id, bet_id, type, amount_minor, balance_after_minor, created_at, description, account_id, transaction_id, seq)
  SELECT 'hold-bet-' || b.id || '-cp', NULL, b.id, 'bet_hold', -b.stake_minor, NULL, b.accepted_at, 'Open bet stake leaves legacy counterparty', 'acct-system-legacy', 'ftx-hold-bet-' || b.id, NULL
  FROM bets b WHERE b.status IN ('pending', 'accepted', 'live', 'under_review')
  ON CONFLICT (id) DO NOTHING;
UPDATE financial_transactions SET state = 'held' WHERE id LIKE 'ftx-hold-bet-%' AND state = 'created';

--    In-flight withdrawals (funds_reserved): same idea.
INSERT INTO financial_transactions (id, user_id, wallet_id, kind, state, amount_minor, idempotency_key, provider, provider_ref, intent_id, created_at, updated_at, state_changed_at)
  SELECT 'ftx-' || i.id, i.user_id, w.id, 'withdrawal', 'created', i.amount_minor, i.idempotency_key, 'chapa', i.tx_ref, i.id, i.created_at, i.updated_at, i.updated_at
  FROM chapa_payment_intents i JOIN wallets w ON w.user_id = i.user_id
  WHERE i.direction = 'withdrawal'
  ON CONFLICT (id) DO NOTHING;
INSERT INTO financial_transactions (id, user_id, wallet_id, kind, state, amount_minor, idempotency_key, provider, provider_ref, intent_id, created_at, updated_at, state_changed_at)
  SELECT 'ftx-' || i.id, i.user_id, w.id, 'deposit', 'created', i.amount_minor, i.idempotency_key, 'chapa', i.tx_ref, i.id, i.created_at, i.updated_at, i.updated_at
  FROM chapa_payment_intents i JOIN wallets w ON w.user_id = i.user_id
  WHERE i.direction = 'deposit'
  ON CONFLICT (id) DO NOTHING;
INSERT INTO ledger_entries (id, wallet_id, bet_id, type, amount_minor, balance_after_minor, created_at, description, account_id, transaction_id, seq)
  SELECT 'hold-wd-' || i.id || '-h', w.id, NULL, 'withdrawal_hold', i.amount_minor, NULL, i.updated_at, 'In-flight withdrawal moved to held', 'acct-held-' || w.id, 'ftx-' || i.id, NULL
  FROM chapa_payment_intents i JOIN wallets w ON w.user_id = i.user_id WHERE i.direction = 'withdrawal' AND i.funds_reserved AND i.status NOT IN ('success', 'failed')
  ON CONFLICT (id) DO NOTHING;
INSERT INTO ledger_entries (id, wallet_id, bet_id, type, amount_minor, balance_after_minor, created_at, description, account_id, transaction_id, seq)
  SELECT 'hold-wd-' || i.id || '-cp', NULL, NULL, 'withdrawal_hold', -i.amount_minor, NULL, i.updated_at, 'In-flight withdrawal leaves legacy counterparty', 'acct-system-legacy', 'ftx-' || i.id, NULL
  FROM chapa_payment_intents i WHERE i.direction = 'withdrawal' AND i.funds_reserved AND i.status NOT IN ('success', 'failed')
  ON CONFLICT (id) DO NOTHING;

-- Held-bucket legs are sequenced too (they are user-account legs).
UPDATE ledger_entries l SET seq = n.seq
  FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY account_id ORDER BY created_at, id) AS seq FROM ledger_entries WHERE account_id LIKE 'acct-held-%' AND seq IS NULL) n
  WHERE l.id = n.id;

UPDATE ledger_entries l SET balance_after_minor = r.running
  FROM (SELECT id, SUM(amount_minor) OVER (PARTITION BY account_id ORDER BY seq) AS running FROM ledger_entries WHERE account_id LIKE 'acct-held-%') r
  WHERE l.id = r.id;

-- Intent transactions advance to the state matching the intent. Rules apply, so go through the legal edges.
UPDATE financial_transactions t SET state = 'pending' FROM chapa_payment_intents i
  WHERE t.intent_id = i.id AND t.kind = 'deposit' AND t.state = 'created' AND i.status IN ('pending', 'success');
UPDATE financial_transactions t SET state = 'succeeded' FROM chapa_payment_intents i
  WHERE t.intent_id = i.id AND t.kind = 'deposit' AND t.state = 'pending' AND i.status = 'success';
UPDATE financial_transactions t SET state = 'failed' FROM chapa_payment_intents i
  WHERE t.intent_id = i.id AND t.kind = 'deposit' AND t.state IN ('created', 'pending') AND i.status = 'failed';
UPDATE financial_transactions t SET state = 'held' FROM chapa_payment_intents i
  WHERE t.intent_id = i.id AND t.kind = 'withdrawal' AND t.state = 'created' AND i.funds_reserved AND i.status <> 'failed';
UPDATE financial_transactions t SET state = 'succeeded' FROM chapa_payment_intents i
  WHERE t.intent_id = i.id AND t.kind = 'withdrawal' AND t.state = 'held' AND i.status = 'success';
UPDATE financial_transactions t SET state = 'failed' FROM chapa_payment_intents i
  WHERE t.intent_id = i.id AND t.kind = 'withdrawal' AND t.state = 'created' AND i.status = 'failed';

-- Legacy and fully-formed transactions are finished.
UPDATE financial_transactions SET state = 'succeeded' WHERE kind IN ('legacy', 'dev_funding') AND state = 'created';

ALTER TABLE chapa_payment_intents ADD COLUMN IF NOT EXISTS transaction_id TEXT REFERENCES financial_transactions(id);
UPDATE chapa_payment_intents SET transaction_id = 'ftx-' || id WHERE transaction_id IS NULL;

-- 5) caches: account balances/sequences, wallet held bucket
UPDATE ledger_accounts a SET balance_minor = COALESCE((SELECT SUM(amount_minor) FROM ledger_entries e WHERE e.account_id = a.id), 0),
                              last_seq = COALESCE((SELECT MAX(seq) FROM ledger_entries e WHERE e.account_id = a.id), 0)
  WHERE a.kind IN ('user_available', 'user_held');
UPDATE wallets w SET held_minor = a.balance_minor FROM ledger_accounts a WHERE a.id = 'acct-held-' || w.id;

-- Every transaction needs a state event so history starts somewhere.
INSERT INTO financial_transaction_events (transaction_id, from_state, to_state, reason, actor, created_at)
  SELECT t.id, NULL, t.state, 'Backfilled by migration 013', 'system', t.created_at FROM financial_transactions t
  WHERE NOT EXISTS (SELECT 1 FROM financial_transaction_events e WHERE e.transaction_id = t.id);

-- ---------------------------------------------------------------------------
-- Constraints that only hold after the backfill
-- ---------------------------------------------------------------------------
ALTER TABLE ledger_entries ALTER COLUMN account_id SET NOT NULL;
ALTER TABLE ledger_entries ALTER COLUMN transaction_id SET NOT NULL;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_nonzero CHECK (amount_minor <> 0);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_entries_account_seq_idx ON ledger_entries (account_id, seq) WHERE seq IS NOT NULL;
CREATE INDEX IF NOT EXISTS ledger_entries_transaction_idx ON ledger_entries (transaction_id);
CREATE INDEX IF NOT EXISTS ledger_entries_account_idx ON ledger_entries (account_id, created_at DESC);

-- Legs of one transaction must sum to zero, checked once at commit.
CREATE OR REPLACE FUNCTION rovva_check_balanced() RETURNS trigger AS $$
DECLARE total BIGINT;
BEGIN
  SELECT COALESCE(SUM(amount_minor), 0) INTO total FROM ledger_entries WHERE transaction_id = NEW.transaction_id;
  IF total <> 0 THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced by %', NEW.transaction_id, total USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS ledger_entries_balanced ON ledger_entries;
CREATE CONSTRAINT TRIGGER ledger_entries_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION rovva_check_balanced();

-- Append-only. Only the simulation purge may delete (it sets rovva.allow_ledger_purge for its own transaction).
CREATE OR REPLACE FUNCTION rovva_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('rovva.allow_ledger_purge', true) = 'on' THEN RETURN OLD; END IF;
  RAISE EXCEPTION '% is append-only (% rejected)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'check_violation';
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS ledger_entries_append_only ON ledger_entries;
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION rovva_append_only();
DROP TRIGGER IF EXISTS financial_transaction_events_append_only ON financial_transaction_events;
CREATE TRIGGER financial_transaction_events_append_only BEFORE UPDATE OR DELETE ON financial_transaction_events
  FOR EACH ROW EXECUTE FUNCTION rovva_append_only();

-- ---------------------------------------------------------------------------
-- Webhook inbox and reconciliation queue
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS webhook_inbox (
  id BIGSERIAL PRIMARY KEY,
  provider TEXT NOT NULL,
  event_hash TEXT NOT NULL,
  signature_valid BOOLEAN NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ,
  result TEXT,
  transaction_id TEXT REFERENCES financial_transactions(id),
  UNIQUE (provider, event_hash)
);

CREATE TABLE IF NOT EXISTS reconciliation_items (
  id TEXT PRIMARY KEY,
  transaction_id TEXT REFERENCES financial_transactions(id),
  provider TEXT,
  provider_ref TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('reversal', 'refund', 'amount_mismatch', 'currency_mismatch', 'unknown_reference', 'shortfall', 'manual_review')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  resolved_by TEXT
);
CREATE INDEX IF NOT EXISTS reconciliation_items_open_idx ON reconciliation_items (status, opened_at) WHERE status = 'open';
