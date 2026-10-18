import { LedgerError } from './errors.js';

export const USER_AVAILABLE = 'user_available';
export const USER_HELD = 'user_held';

// System accounts have fixed ids so the migration, the service and tests all agree.
const SYSTEM = Object.freeze({
  house: { id: 'acct-system-house', kind: 'system_house', provider: null },
  legacy: { id: 'acct-system-legacy', kind: 'system_legacy', provider: null },
  fake_funding: { id: 'acct-system-fake-funding', kind: 'system_fake_funding', provider: null },
  'provider_clearing:chapa': { id: 'acct-system-clearing-chapa', kind: 'system_provider_clearing', provider: 'chapa' },
});

export const userAccountId = (walletId, kind) => `${kind === USER_HELD ? 'acct-held-' : 'acct-avail-'}${walletId}`;
export const isProduction = (env = process.env) => env.NODE_ENV === 'production';

export async function ensureWalletAccounts(client, { walletId, userId }) {
  await client.query(`INSERT INTO ledger_accounts (id, kind, wallet_id, user_id) VALUES ($1,'user_available',$3,$4),($2,'user_held',$3,$4) ON CONFLICT (id) DO NOTHING`,
    [userAccountId(walletId, USER_AVAILABLE), userAccountId(walletId, USER_HELD), walletId, userId]);
}

export async function systemAccountId(client, name, env = process.env) {
  const account = SYSTEM[name];
  if (!account) throw new LedgerError(`Unknown system account ${name}.`, { statusCode: 500, code: 'unknown_account' });
  if (account.kind === 'system_fake_funding' && isProduction(env)) {
    throw new LedgerError('Fake-money funding is disabled in production.', { statusCode: 403, code: 'fake_funding_disabled' });
  }
  await client.query(`INSERT INTO ledger_accounts (id, kind, provider) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING`, [account.id, account.kind, account.provider]);
  return account.id;
}
