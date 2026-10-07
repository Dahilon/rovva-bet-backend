// Calls the real request handler in-process, so simulated users go through exactly the routes a customer does
// (quote, bet, idempotency, wallet debit, ledger, audit) without opening network sockets.
import { Readable } from 'node:stream';
import { SIM_INTERNAL } from './trust.js';

export function createInvoker(handler) {
  return async function invoke(method, url, { body, userId, headers = {} } = {}) {
    const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
    Object.assign(req, { method, url, headers: { 'content-type': 'application/json', ...headers, ...(userId ? { 'x-rovva-sim-user': userId } : {}) } });
    req[SIM_INTERNAL] = true;
    let status = 0; let text = '';
    await handler(req, { writeHead(code) { status = code; }, end(value = '') { text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value); } });
    let parsed = null;
    try { parsed = JSON.parse(text || '{}'); } catch { /* non-JSON responses are not expected here */ }
    return { status, body: parsed };
  };
}
