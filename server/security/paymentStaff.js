const roles = new Set(['support', 'finance', 'auditor']);

// Membership comes from server configuration, never customer metadata or headers.
export function paymentStaffRole(principal, env = process.env) {
  if (!principal || principal.kind === 'simulation' || (env.NODE_ENV === 'production' && principal.kind !== 'authenticated')) return null;
  let members;
  try { members = JSON.parse(env.ROVVA_PAYMENT_STAFF_ROLES || '{}'); } catch { return null; }
  if (!members || typeof members !== 'object' || Array.isArray(members)) return null;
  const role = Object.hasOwn(members, principal.userId) ? members[principal.userId] : null;
  return roles.has(role) ? role : null;
}

export function paymentStaffPermissions(role, userId, env = process.env) {
  const resolvers = new Set(String(env.ROVVA_CASE_RESOLVER_IDS || '').split(',').map(id => id.trim()).filter(Boolean));
  return { view: roles.has(role), comment: ['support', 'finance'].includes(role), assign: role === 'finance', resolve: role === 'finance' && resolvers.has(userId) };
}

export function paymentCaseAssignees(env = process.env) {
  try {
    const members = JSON.parse(env.ROVVA_PAYMENT_STAFF_ROLES || '{}');
    if (!members || typeof members !== 'object' || Array.isArray(members)) return [];
    return Object.entries(members).filter(([id, role]) => id.length <= 200 && ['support', 'finance'].includes(role) && !id.startsWith('sim:') && !(env.NODE_ENV === 'production' && id.startsWith('dev:'))).map(([id, role]) => ({ id, role }));
  } catch { return []; }
}
