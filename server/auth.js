function bearerToken(request) {
  const value = request.headers.authorization || '';
  return value.startsWith('Bearer ') ? value.slice(7).trim() : '';
}

export function createSupabaseAuthenticator({
  supabaseUrl = process.env.SUPABASE_URL,
  anonKey = process.env.SUPABASE_ANON_KEY,
  fetchImpl = fetch,
} = {}) {
  return async function authenticate(request) {
    const token = bearerToken(request);
    if (!token) return null;
    if (!supabaseUrl || !anonKey) throw new Error('Supabase authentication is not configured.');
    const response = await fetchImpl(`${supabaseUrl.replace(/\/$/, '')}/auth/v1/user`, {
      headers: { apikey: anonKey, Authorization: `Bearer ${token}` },
    });
    if (!response.ok) return null;
    const user = await response.json();
    return user?.id ? user : null;
  };
}

export function requireAuthenticatedUser(user) {
  if (!user) {
    const error = new Error('Authentication required.');
    error.statusCode = 401;
    throw error;
  }
  return user;
}
