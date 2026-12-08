export const ADMIN_COOKIE_NAME = 'pf_admin_session';

export function extractApiKey(req) {
  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) {
    return headerKey.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  return '';
}

export function requireApiKey(store, requiredScope) {
  return async function apiKeyGuard(req, reply) {
    const secret = extractApiKey(req);
    const keyRecord = store.findApiKeyBySecret(secret);
    if (!keyRecord) {
      return reply.code(401).send({ error: 'Invalid or missing API key' });
    }
    if (requiredScope && !keyRecord.scopes.includes(requiredScope)) {
      return reply.code(403).send({ error: `API key missing required scope: ${requiredScope}` });
    }
    req.apiKey = keyRecord;
  };
}

export function requireAdminSession(store) {
  return async function adminSessionGuard(req, reply) {
    const token = req.cookies?.[ADMIN_COOKIE_NAME];
    const session = store.getAdminSession(token);
    if (!session) {
      return reply.code(401).send({ error: 'Admin authentication required' });
    }
    req.adminSession = session;
  };
}
