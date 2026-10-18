import { verifyLedger } from './invariants.js';
import { isProduction } from './accounts.js';

/**
 * Start-up guard. Production refuses to run when fake money ever entered the books or when the books do not add up.
 * Development only reports problems, so a broken fake wallet never blocks working on the UI.
 */
export async function ledgerSelfCheck(queryable, { env = process.env, log = console } = {}) {
  const report = await verifyLedger(queryable);
  const fake = await queryable.query(
    `SELECT COUNT(*)::int AS n FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id WHERE a.kind = 'system_fake_funding'`);
  const fakeEntries = fake.rows[0].n;
  if (isProduction(env)) {
    if (fakeEntries > 0) throw new Error(`Refusing to start in production: ${fakeEntries} ledger entries were funded from the fake-money account. Use a database created without development data.`);
    if (!report.ok) throw new Error(`Refusing to start in production: ledger verification failed (${JSON.stringify(summarise(report))}).`);
  } else if (!report.ok) {
    log.warn?.(`[ledger] verification found problems: ${JSON.stringify(summarise(report))}`);
  }
  return { ...report, fakeEntries };
}

const summarise = (report) => Object.fromEntries(Object.entries(report).filter(([, value]) => Array.isArray(value) && value.length).map(([key, value]) => [key, value.length]));
