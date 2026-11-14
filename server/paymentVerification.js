import { createHash } from 'node:crypto';

const channels = new Set(['deposit_callback', 'deposit_status', 'payment_webhook', 'payout_webhook', 'withdrawal_submission', 'withdrawal_status', 'payout_creation']);
const ref = value => typeof value === 'string' && !/^CHAPA_/i.test(value) && /^[A-Za-z0-9:_./-]{1,180}$/.test(value) ? value : null;

// Explicit allowlist. Never persist the original response, credentials, customer details or error message.
export function paymentVerificationEvidence({ intent, verified = {}, channel, source = 'fixture', unavailable = false }) {
  if (!channels.has(channel)) throw new TypeError('Unknown payment verification channel.');
  const amount = verified.amount;
  const scaled = typeof amount === 'number' && Number.isFinite(amount) ? amount * 100 : NaN;
  const amountMinor = Number.isSafeInteger(Math.round(scaled)) && scaled >= 0 && Math.abs(scaled - Math.round(scaled)) < 0.000001 ? Math.round(scaled) : null;
  const currency = typeof verified.currency === 'string' && /^[A-Z]{3}$/.test(verified.currency) ? verified.currency : null;
  const status = unavailable ? 'unavailable' : ['success', 'failed', 'pending'].includes(verified.status) ? verified.status : 'unknown';
  const mode = ['test', 'live'].includes(verified.mode) ? verified.mode : 'unknown';
  const merchantReference = ref(verified.merchantReference);
  const issues = [];
  if (status === 'success' && channel !== 'payout_creation') {
    if (amountMinor === null) issues.push('amount_missing_or_invalid');
    else if (amountMinor !== intent.amountMinor) issues.push('amount_mismatch');
    if (currency !== 'ETB') issues.push('currency_mismatch');
    if (verified.merchantReference && merchantReference !== intent.txRef) issues.push('reference_mismatch');
    if (verified.mode && mode !== 'test') issues.push('mode_mismatch');
  }
  const snapshot = { schemaVersion: 1, adapterVersion: 'chapa-v2-normalized-1', provider: 'chapa', environment: 'test', source: source === 'chapa_test_api' ? source : 'fixture', observationType: channel === 'payout_creation' ? 'submission_response' : 'verification_response', channel, status, amountMinor, currency, mode, merchantReference, providerReference: ref(verified.providerReference), issues };
  const digest = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  return { snapshot, digest };
}

export async function recordPaymentVerification(db, { txRef, userId, evidence }) {
  const result = await db.query(`INSERT INTO payment_verifications (transaction_id,intent_id,evidence_hash,snapshot)
    SELECT transaction_id,id,$3,$4::jsonb FROM chapa_payment_intents WHERE tx_ref=$1 AND user_id=$2 AND transaction_id IS NOT NULL
    ON CONFLICT (transaction_id,evidence_hash) DO NOTHING
    RETURNING id::text,evidence_hash AS digest`, [txRef, userId, evidence.digest, JSON.stringify(evidence.snapshot)]);
  if (result.rows[0]) return result.rows[0];
  const existing = await db.query(`SELECT v.id::text,v.evidence_hash AS digest FROM payment_verifications v JOIN chapa_payment_intents i ON i.id=v.intent_id WHERE i.tx_ref=$1 AND i.user_id=$2 AND v.evidence_hash=$3`, [txRef, userId, evidence.digest]);
  if (!existing.rows[0]) throw Object.assign(new Error('Payment verification requires an owned financial transaction.'), { statusCode: 404 });
  return existing.rows[0];
}
