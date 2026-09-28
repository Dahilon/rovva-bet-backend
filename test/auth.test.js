import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupabaseAuthenticator, requireAuthenticatedUser } from '../server/auth.js';

test('Supabase authenticator validates a bearer token through the Auth API', async () => {
  const authenticate = createSupabaseAuthenticator({
    supabaseUrl: 'https://example.supabase.co',
    anonKey: 'public-key',
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://example.supabase.co/auth/v1/user');
      assert.equal(options.headers.Authorization, 'Bearer token');
      return { ok: true, async json() { return { id: 'user-1', email: 'user@example.com' }; } };
    },
  });
  assert.deepEqual(await authenticate({ headers: { authorization: 'Bearer token' } }), { id: 'user-1', email: 'user@example.com' });
  assert.equal(await authenticate({ headers: {} }), null);
});

test('authentication requirement returns a clear 401 error', () => {
  assert.throws(() => requireAuthenticatedUser(null), (error) => error.statusCode === 401);
});
