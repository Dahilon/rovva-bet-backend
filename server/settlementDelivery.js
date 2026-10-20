import { createHash } from 'node:crypto';

export const settlementConflict = () => Object.assign(new Error('Settlement evidence conflicts with an existing original result. Use the reviewed correction process.'), { statusCode: 409, code: 'settlement_conflict' });

// This is a local original-result contract, NOT a supplier API or grading engine.
export function normalizeSettlementDelivery(body, bet, { environment = 'local', source = 'rovva_internal_result' } = {}) {
  if (body.finality != null && !['final', 'confirmed'].includes(body.finality)) throw Object.assign(new Error('Result is not final; ticket remains awaiting settlement.'), { statusCode: 409, code: 'settlement_not_final' });
  if (!['won', 'lost', 'void', 'cancelled'].includes(body.result)) throw Object.assign(new Error('Unsupported original settlement result.'), { statusCode: 422, code: 'unsupported_settlement' });
  const sourceResultId = body.sourceResultId ?? `legacy:${bet.id}`;
  if (typeof sourceResultId !== 'string' || !/^[A-Za-z0-9:_-]{1,160}$/.test(sourceResultId)) throw Object.assign(new Error('Invalid source result ID.'), { statusCode: 400 });
  const version = body.resultVersion ?? 1;
  if (version !== 1) throw Object.assign(new Error('Original results require version 1. Later results require the correction process.'), { statusCode: 409, code: 'settlement_version_unsupported' });
  const reason = body.reason ?? 'Official demo result recorded.';
  if (typeof reason !== 'string' || reason.length > 2000) throw Object.assign(new Error('Invalid settlement reason.'), { statusCode: 400 });
  // Do not silently interpret partial grading fields as a full payout.
  if (['voidFactor', 'void_factor', 'deadHeatFactor', 'creditMinor', 'payoutMinor'].some(key => body[key] != null)) throw Object.assign(new Error('Partial or caller-calculated settlement is not supported.'), { statusCode: 422, code: 'unsupported_settlement' });
  const fingerprint = createHash('sha256').update(JSON.stringify({ version, betId: bet.id, result: body.result, reason })).digest('hex');
  return { environment, source, sourceResultId, version, fingerprintVersion: 1, fingerprint, reason };
}

export function matchSettlementReceipt(row, delivery) {
  if (!row) return null;
  if (row.fingerprint !== delivery.fingerprint) throw settlementConflict();
  return { ...structuredClone(row.receipt), duplicate: true };
}
