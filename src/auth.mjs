/**
 * Scoped Bearer Token & Optional Cloudflare Access UI Authentication for Hippocampus.
 *
 * Scopes:
 *   - admin  : full read/write/delete/routing/summary/UI (used by CC Dispatch Works & Operator)
 *   - agent  : read/search/claim/update orders, post progress, post & search ideas/entries, /mcp
 *   - ingest : write-only POST to /api/orders/ingest, /api/ideas/ingest, /api/entries/ingest
 *   - read   : read-only GET across orders, progress, ideas, entries, summary
 */
import crypto from 'node:crypto';

export function timingSafeEqualStr(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  const ba = Buffer.from(sa, 'utf8');
  const bb = Buffer.from(sb, 'utf8');
  if (ba.length !== bb.length) {
    // Compare against dummy buffer of equal length to avoid short-circuit timing leaks
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

export function extractBearerToken(req) {
  const hdr = String(req.headers?.authorization || req.headers?.Authorization || '').trim();
  const m = hdr.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

function getHeader(req, name) {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(req.headers || {})) {
    if (k.toLowerCase() === lower) return String(v || '').trim();
  }
  return '';
}

export function hasConfiguredTokens(config = {}) {
  return Boolean(
    String(config.adminToken || '').trim()
    || String(config.agentToken || '').trim()
    || String(config.ingestToken || '').trim()
    || String(config.readToken || '').trim()
  );
}

/**
 * Resolves the caller's authentication scope from Bearer token (or optional CF Access session for UI).
 * Public ingest endpoints MUST pass `{ allowCfAccess: false }` so they strictly enforce Bearer tokens.
 */
export function authenticateRequest(req, config = {}, { allowCfAccess = false } = {}) {
  const token = extractBearerToken(req);
  const adminTok = String(config.adminToken || '').trim();
  const agentTok = String(config.agentToken || '').trim();
  const ingestTok = String(config.ingestToken || '').trim();
  const readTok = String(config.readToken || '').trim();

  if (token) {
    if (adminTok && timingSafeEqualStr(token, adminTok)) {
      return { ok: true, scope: 'admin', actor: 'admin', via: 'bearer' };
    }
    if (agentTok && timingSafeEqualStr(token, agentTok)) {
      return { ok: true, scope: 'agent', actor: 'agent', via: 'bearer' };
    }
    if (ingestTok && timingSafeEqualStr(token, ingestTok)) {
      return { ok: true, scope: 'ingest', actor: 'webhook', via: 'bearer' };
    }
    if (readTok && timingSafeEqualStr(token, readTok)) {
      return { ok: true, scope: 'read', actor: 'reader', via: 'bearer' };
    }
    return { ok: false, status: 403, error: 'Forbidden: Invalid Bearer token.' };
  }

  if (allowCfAccess && config.trustCfAccess) {
    const cfJwt = getHeader(req, 'cf-access-jwt-assertion');
    const cfEmail = getHeader(req, 'cf-access-authenticated-user-email');
    if (cfJwt || cfEmail) {
      return {
        ok: true,
        scope: 'admin',
        actor: cfEmail || 'cf-access-user',
        via: 'cf-access',
      };
    }
  }

  if (!hasConfiguredTokens(config)) {
    return { ok: false, status: 503, error: 'Service unavailable: No Hippocampus auth tokens are configured.' };
  }

  return { ok: false, status: 401, error: 'Unauthorized: Bearer token required.' };
}

export function requireScopes(req, config, allowedScopes = ['admin'], { allowCfAccess = false } = {}) {
  const allowed = new Set(allowedScopes);
  const configuredForAllowed =
    (allowed.has('admin') && String(config.adminToken || '').trim())
    || (allowed.has('agent') && String(config.agentToken || '').trim())
    || (allowed.has('ingest') && String(config.ingestToken || '').trim())
    || (allowed.has('read') && String(config.readToken || '').trim())
    || (allowCfAccess && config.trustCfAccess);

  if (!configuredForAllowed) {
    return {
      ok: false,
      status: 503,
      error: `Service unavailable: No token configured for required scope (${allowedScopes.join(' | ')}).`,
    };
  }

  const auth = authenticateRequest(req, config, { allowCfAccess });
  if (!auth.ok) return auth;
  if (!allowed.has(auth.scope)) {
    return {
      ok: false,
      status: 403,
      error: `Forbidden: Token scope "${auth.scope}" is not permitted for this operation (requires ${allowedScopes.join(' or ')}).`,
    };
  }
  return auth;
}
