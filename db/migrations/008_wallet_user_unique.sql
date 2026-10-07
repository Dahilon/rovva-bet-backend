-- upsertUser creates a wallet with ON CONFLICT (user_id), which needs a unique index on a freshly migrated database.
CREATE UNIQUE INDEX IF NOT EXISTS wallets_user_id_key ON wallets (user_id);
