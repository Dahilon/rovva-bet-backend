const is = (method, expected) => method === expected;
const match = (path, pattern) => pattern.test(path);

const accountRoutes = [
  (method, path) => is(method, 'GET') && path === '/api/operator/reconciliation/queue',
  (method, path) => is(method, 'POST') && /^\/api\/operator\/reconciliation\/[^/]+\/(?:notes|assignment)$/.test(path),
  (method, path) => is(method, 'GET') && path === '/api/operator/payments/investigation',
  (method, path) => is(method, 'GET') && (path === '/api/operator/support/queue' || /^\/api\/operator\/support\/requests\/[^/]+$/.test(path)),
  (method, path) => is(method, 'POST') && /^\/api\/operator\/support\/requests\/[^/]+\/(?:notes|assignment|status)$/.test(path),
  (method, path) => is(method, 'POST') && /^\/api\/operator\/support\/requests\/[^/]+\/reply$/.test(path),
  (method, path) => is(method, 'GET') && path === '/api/operator/squads/reports',
  (method, path) => is(method, 'POST') && /^\/api\/operator\/squads\/reports\/[^/]+\/review$/.test(path),
  (method, path) => is(method, 'GET') && /^\/api\/bet-operations\/[^/]+$/.test(path),
  (method, path) => is(method, 'POST') && /^\/api\/bet-operations\/[^/]+\/cancel$/.test(path),
  (method, path) => ['GET', 'POST'].includes(method) && /^\/api\/wallet\/simulation\/payments(?:\/[^/]+(?:\/resolve)?)?$/.test(path),
  (method, path) => is(method, 'GET') && path === '/api/auth/me',
  (method, path) => is(method, 'PATCH') && path === '/api/auth/profile',
  (method, path) => is(method, 'GET') && (path === '/api/support/requests' || /^\/api\/support\/requests\/[^/]+$/.test(path)),
  (method, path) => is(method, 'POST') && path === '/api/support/requests',
  (method, path) => is(method, 'POST') && /^\/api\/support\/requests\/[^/]+\/messages$/.test(path),
  (method, path) => is(method, 'GET') && path === '/api/notifications',
  (method, path) => is(method, 'POST') && /^\/api\/notifications\/[^/]+\/read$/.test(path),
  (method, path) => is(method, 'POST') && path === '/api/quotes',
  (method, path) => ['GET', 'POST'].includes(method) && path === '/api/bets',
  (method, path) => match(path, /^\/api\/bets\/[^/]+(?:\/cashout(?:\/quote)?|\/settle)?$/) && ['GET', 'POST'].includes(method),
  (method, path) => ['GET', 'POST'].includes(method) && path === '/api/wallet',
  (method, path) => ['GET', 'POST'].includes(method) && path === '/api/wallet/ledger',
  (method, path) => ['GET', 'POST'].includes(method) && match(path, /^\/api\/wallet\/chapa\/(?:banks|deposits|deposits\/[^/]+|withdrawals|withdrawals\/[^/]+)$/),
  (method, path) => path === '/api/squads' && ['GET', 'POST'].includes(method),
  (method, path) => match(path, /^\/api\/squads\/join$/) && is(method, 'POST'),
  (method, path) => is(method, 'GET') && match(path, /^\/api\/squads\/[^/]+\/invites$/),
  (method, path) => is(method, 'GET') && match(path, /^\/api\/squads\/[^/]+\/controls$/),
  (method, path) => ['POST', 'DELETE'].includes(method) && match(path, /^\/api\/squads\/[^/]+\/controls\/[^/]+\/(?:block|mute)$/),
  (method, path) => is(method, 'POST') && match(path, /^\/api\/squads\/[^/]+\/chat\/[^/]+\/reports$/),
  (method, path) => match(path, /^\/api\/squads\/[^/]+(?:\/members(?:\/[^/]+)?|\/invites(?:\/[^/]+)?|\/(?:chat|positions)(?:\/[^/]+)?)?$/) && ['POST', 'PATCH', 'DELETE'].includes(method),
  (method, path) => match(path, /^\/api\/events\/[^/]+\/chat(?:\/typing)?$/) && is(method, 'POST'),
  // Operator tools still need a principal; the handler additionally requires the id to be on ROVVA_OPERATOR_IDS.
  (method, path) => is(method, 'GET') && path === '/api/operator/reconciliation',
  (method, path) => is(method, 'POST') && match(path, /^\/api\/operator\/reconciliation\/[^/]+\/resolve$/),
];

const publicRoutes = [
  (method, path) => is(method, 'GET') && (path === '/health' || path === '/api/replay' || path === '/api/market-data/providers' || path === '/api/market-data/markets' || path === '/api/sportsbook-feed/coverage' || path === '/api/sportsbook-feed/sports' || path === '/api/sportsbook-feed/events' || path === '/api/sportsbook-feed/snapshots' || path === '/api/events'),
  (method, path) => is(method, 'GET') && match(path, /^\/api\/(?:team-assets\/[^/]+|sportsbook-feed\/events\/[^/]+|events\/[^/]+(?:\/markets|\/chat)|events\/[^/]+\/bets\/recent|market-data\/(?:kalshi|polymarket)\/markets\/[^/]+\/history|chat\/previews)$/),
  (method, path) => is(method, 'GET') && match(path, /^\/api\/squads\/[^/]+(?:\/members|\/(?:chat|positions))?$/),
];

const developmentRoutes = [
  (method, path) => is(method, 'POST') && path === '/api/replay/control',
  (method, path) => is(method, 'GET') && match(path, /^\/api\/dev\/sportsdataio(?:\/.*)?$/),
];

const providerRoutes = [
  (method, path) => is(method, 'GET') && path === '/api/payments/chapa/callback',
  (method, path) => is(method, 'POST') && path === '/api/payments/chapa/webhook',
];

export function classifyRoute(method, pathname, { simulationInternal = false } = {}) {
  if (providerRoutes.some((route) => route(method, pathname))) return 'provider-webhook';
  if (developmentRoutes.some((route) => route(method, pathname))) return 'development-only';
  if (accountRoutes.some((route) => route(method, pathname))) return simulationInternal ? 'simulation-internal' : 'account';
  if (publicRoutes.some((route) => route(method, pathname))) return 'public';
  return null;
}
