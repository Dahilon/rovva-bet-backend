-- Exact staff lookup and bounded evidence joins. No balance or history changes.
CREATE INDEX IF NOT EXISTS chapa_intents_provider_reference_idx ON chapa_payment_intents (provider_reference) WHERE provider_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS chapa_intents_transaction_idx ON chapa_payment_intents (transaction_id) WHERE transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS webhook_inbox_transaction_received_idx ON webhook_inbox (transaction_id, received_at, id) WHERE transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS reconciliation_items_transaction_opened_idx ON reconciliation_items (transaction_id, opened_at, id) WHERE transaction_id IS NOT NULL;
