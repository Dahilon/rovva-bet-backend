import { createHash, randomUUID } from 'node:crypto';

const cap = 200;
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });
const page = rows => ({ rows: rows.slice(0, cap), truncated: rows.length > cap });

// Consistent read of existing evidence; only the access audit is written.
export async function readPaymentInvestigation(db, reference, { actorId, role }) {
  if (!actorId || !['support', 'finance', 'auditor'].includes(role)) throw fail('Payment investigation requires staff access.', 403);
  if (typeof reference !== 'string' || !reference.trim() || reference.length > 180 || /[\x00-\x1f\x7f]/.test(reference)) throw fail('Enter an exact payment reference of up to 180 characters.', 400);
  reference = reference.trim();
  const client = await db.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await client.query("SET LOCAL statement_timeout = '5000ms'");
    const found = await client.query(`SELECT i.id,i.user_id,i.tx_ref,i.direction,i.amount_minor,i.status,
      i.provider_reference,i.transaction_id,i.funds_reserved,i.created_at,f.state AS financial_state,f.currency
      FROM chapa_payment_intents i LEFT JOIN financial_transactions f ON f.id=i.transaction_id
      WHERE i.tx_ref=$1 OR i.provider_reference=$1 OR i.id=$1 OR i.transaction_id=$1 ORDER BY i.id LIMIT 2`, [reference]);
    const outcome = !found.rows.length ? 'not_found' : found.rows.length > 1 ? 'ambiguous' : 'found';
    const p = found.rows[0];
    const accessId = `AUDIT-${randomUUID()}`;
    await client.query('INSERT INTO audit_events (id,action,entity_id,created_at,metadata) VALUES ($1,$2,$3,now(),$4::jsonb)',
      [accessId, 'payment.investigation_viewed', outcome === 'found' ? p.id : 'payment-search', JSON.stringify({ schemaVersion: 1, actorId, role, outcome, referenceDigest: hash(reference) })]);
    if (outcome !== 'found') {
      await client.query('COMMIT');
      throw fail(outcome === 'ambiguous' ? 'Reference matches multiple payments. Use the Rovva reference.' : 'Payment not found.', outcome === 'ambiguous' ? 409 : 404);
    }
    const tx = p.transaction_id;
    const states = page((await client.query('SELECT id::text,from_state,to_state,actor,provider_event_hash,created_at FROM financial_transaction_events WHERE transaction_id=$1 ORDER BY id LIMIT $2', [tx, cap + 1])).rows);
    const legs = page((await client.query('SELECT e.id,e.amount_minor,e.seq::text,e.created_at,a.kind AS account_kind FROM ledger_entries e JOIN ledger_accounts a ON a.id=e.account_id WHERE e.transaction_id=$1 ORDER BY e.created_at,e.id LIMIT $2', [tx, cap + 1])).rows);
    const hooks = page((await client.query('SELECT id::text,event_hash,signature_valid,received_at,processed_at FROM webhook_inbox WHERE transaction_id=$1 ORDER BY received_at,id LIMIT $2', [tx, cap + 1])).rows);
    const cases = page((await client.query('SELECT id,kind,status,assigned_to,case_version,opened_at,resolved_at FROM reconciliation_items WHERE transaction_id=$1 ORDER BY opened_at,id LIMIT $2', [tx, cap + 1])).rows);
    const actions = page((await client.query(`SELECT a.id,a.case_id,a.actor_id,a.kind,a.body,a.assignee_id,a.corrects_action_id,a.case_version,a.created_at,c.resolution,c.evidence_references FROM reconciliation_case_actions a JOIN reconciliation_items r ON r.id=a.case_id LEFT JOIN reconciliation_case_resolutions c ON c.action_id=a.id WHERE r.transaction_id=$1 ORDER BY a.created_at,a.case_version,a.id LIMIT $2`, [tx, cap + 1])).rows);
    const verifications = page((await client.query('SELECT id::text,evidence_hash,snapshot,observed_at FROM payment_verifications WHERE transaction_id=$1 ORDER BY observed_at,id LIMIT $2', [tx, cap + 1])).rows);
    const events = [{ id: `intent:${p.id}`, kind: 'request', source: 'rovva_intent', at: p.created_at, label: `${p.direction} requested` }];
    for (const r of states.rows) events.push({ id: `state:${r.id}`, kind: 'state', source: 'financial_transaction_events', at: r.created_at, label: `${r.from_state || 'new'} → ${r.to_state}`, actor: r.actor, evidenceDigest: r.provider_event_hash });
    for (const r of verifications.rows) {
      const s = r.snapshot;
      events.push({ id: `verification:${r.id}`, kind: 'verification', source: s.source === 'chapa_test_api' ? 'chapa_test_api' : 'fixture', at: r.observed_at,
        label: s.observationType === 'submission_response' ? 'Payout submission response recorded' : 'Verification response recorded',
        status: s.status, amountMinor: s.amountMinor, currency: s.currency, mode: s.mode, channel: s.channel,
        merchantReference: s.merchantReference, providerReference: s.providerReference, issues: s.issues, evidenceDigest: r.evidence_hash });
    }
    for (const r of legs.rows) events.push({ id: `ledger:${r.id}`, kind: 'ledger', source: 'ledger_entries', at: r.created_at, label: r.account_kind, amountMinor: Number(r.amount_minor), sequence: r.seq });
    for (const r of hooks.rows) {
      events.push({ id: `webhook:${r.id}`, kind: 'webhook', source: 'webhook_inbox', at: r.received_at, label: 'Webhook received', signatureValid: r.signature_valid, digest: r.event_hash });
      if (r.processed_at) events.push({ id: `webhook-processed:${r.id}`, kind: 'webhook', source: 'webhook_inbox', at: r.processed_at, label: 'Webhook processing recorded' });
    }
    for (const r of cases.rows) {
      events.push({ id: `case:${r.id}`, kind: 'review', source: 'reconciliation_items', at: r.opened_at, label: `Review opened: ${r.kind}` });
      if (r.resolved_at) events.push({ id: `case-closed:${r.id}`, kind: 'review', source: 'reconciliation_items', at: r.resolved_at, label: `Review ${r.status}` });
    }
    for (const r of actions.rows) events.push({ id: `case-action:${r.id}`, kind: 'review', source: 'reconciliation_case_actions', at: r.created_at, label: r.kind === 'note' ? (r.corrects_action_id ? 'Investigation correction added' : 'Investigation note added') : r.kind === 'resolution' ? 'Case resolution recorded' : 'Case assignment recorded', actor: r.actor_id });
    events.sort((a, b) => new Date(a.at) - new Date(b.at) || a.id.localeCompare(b.id, 'en', { numeric: true }));
    const truncated = { states: states.truncated, ledger: legs.truncated, webhooks: hooks.truncated, reviews: cases.truncated, verifications: verifications.truncated, caseActions: actions.truncated };
    const warnings = ['Independent bank statements are unavailable here. Internal postings and verification responses do not prove bank settlement.'];
    if (!verifications.rows.length) warnings.push('No retained verification response exists for this payment. Earlier responses have not been reconstructed.');
    if (verifications.rows.some(r => r.snapshot.source === 'fixture')) warnings.push('Some verification observations come from test fixtures, not Chapa API delivery.');
    if (!tx) warnings.push('Financial transaction link is missing.');
    if (!hooks.rows.length) warnings.push('No linked webhook recorded. A callback or status check may have processed this payment.');
    if (!states.rows.length) warnings.push('Financial state history is missing.');
    if (Object.values(truncated).some(Boolean)) warnings.push('Evidence exceeds the display limit. This timeline is incomplete.');
    await client.query('COMMIT');
    return {
      schemaVersion: 1, accessId, role, capturedAt: new Date().toISOString(), environment: 'test', realMoneyEnabled: false,
      payment: { id: p.id, accountReference: role === 'support' ? `account-${hash(p.user_id).slice(0, 16)}` : p.user_id, reference: p.tx_ref, providerReference: p.provider_reference, provider: 'chapa', direction: p.direction, amountMinor: Number(p.amount_minor), currency: p.currency || 'ETB', intentStatus: p.status, financialState: p.financial_state || 'unavailable', transactionId: tx, fundsReserved: p.funds_reserved },
      movements: legs.rows.map(r => ({ id: r.id, accountKind: r.account_kind, amountMinor: Number(r.amount_minor), sequence: r.seq })),
      reviews: cases.rows.map(r => ({ id: r.id, kind: r.kind, status: r.status, assignedTo: r.assigned_to, version: r.case_version, actions: actions.rows.filter(a => a.case_id === r.id).map(a => ({ id: a.id, actorId: a.actor_id, kind: a.kind, body: a.body, resolution: a.resolution, evidenceReferences: a.evidence_references, assigneeId: a.assignee_id, correctsActionId: a.corrects_action_id, version: a.case_version, createdAt: a.created_at })) })), timeline: events, warnings, truncated,
    };
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
