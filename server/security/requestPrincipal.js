import { SIM_INTERNAL, simulatedUserFrom } from '../sim/trust.js';

const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const DEV_ID = /^dev:[0-9a-f-]{36}$/;

function unauthorized() {
  return Object.assign(new Error('Authentication required.'), { statusCode: 401 });
}

function isLocalOrigin(req) {
  const origin = req?.headers?.origin;
  return typeof origin === 'string' && LOCAL_ORIGIN.test(origin);
}

export function resolveRequestPrincipal(req) {
  const env = process.env;
  if (req?.[SIM_INTERNAL] === true) {
    const userId = simulatedUserFrom(req, env);
    if (userId) return { userId, kind: 'simulation' };
    throw unauthorized();
  }

  if (req?.authUser?.id && typeof req.authUser.id === 'string') {
    return { userId: req.authUser.id, kind: 'authenticated' };
  }

  const developmentId = req?.headers?.['x-rovva-dev-user'];
  if (env.NODE_ENV !== 'production' && env.ROVVA_DEV_AUTH === '1' && isLocalOrigin(req) &&
      typeof developmentId === 'string' && DEV_ID.test(developmentId)) {
    return { userId: developmentId, kind: 'development' };
  }

  const simulatedId = simulatedUserFrom(req, env);
  if (simulatedId) return { userId: simulatedId, kind: 'simulation' };
  throw unauthorized();
}

export function optionalRequestPrincipal(req) {
  try { return resolveRequestPrincipal(req); } catch (error) {
    if (error?.statusCode === 401) return null;
    throw error;
  }
}
