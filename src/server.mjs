/**
 * Hippocampus Standalone HTTP Server (REST API + StreamableHTTP MCP + Web Console).
 */
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { RETENTION_DAYS, openDatabase } from './db.mjs';
import { requireScopes } from './auth.mjs';
import {
  claimNextWorkOrder,
  createWorkOrder,
  getOrderbookSummary,
  getWorkOrder,
  listProgressUpdates,
  listWorkOrders,
  pruneExpiredOrders,
  recordProgressUpdate,
  updateWorkOrder,
} from './orders.mjs';
import {
  createIdea,
  getIdea,
  getIdeasInboxCount,
  listIdeas,
  markIdeasIncorporatedForProject,
  routeIdeaToNewProject,
  routeIdeaToWorkOrder,
  updateIdea,
} from './ideas.mjs';
import {
  bulkIngestEntries,
  createOrUpsertEntry,
  deleteEntry,
  getEntriesSummary,
  getEntry,
  pruneExpiredEntries,
  searchEntries,
  updateEntry,
} from './entries.mjs';
import { handleMcpJsonRpc } from './mcp.mjs';
import { renderConsoleHtml } from './ui.mjs';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function sendJson(res, data, status = 200, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function sendAuthFail(res, auth) {
  const extra = auth.status === 401 || auth.status === 403
    ? { 'WWW-Authenticate': 'Bearer realm="hippocampus"' }
    : {};
  sendJson(res, { ok: false, error: auth.error }, auth.status, extra);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error(`Request body exceeds ${MAX_BODY_BYTES} byte limit`);
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON request body');
    err.status = 400;
    throw err;
  }
}

export function loadConfigFromEnv(env = process.env) {
  const port = Number.parseInt(String(env.PORT || env.HIPPO_PORT || '8787'), 10) || 8787;
  const host = String(env.HOST || env.HIPPO_HOST || '0.0.0.0').trim() || '0.0.0.0';
  const dbPath = String(env.HIPPO_DB_PATH || '/data/hippocampus.db').trim() || '/data/hippocampus.db';
  const retentionDays = Math.max(1, Number.parseInt(String(env.HIPPO_RETENTION_DAYS || RETENTION_DAYS), 10) || RETENTION_DAYS);
  const name = String(env.HIPPO_NAME || 'Hippocampus').trim() || 'Hippocampus';
  const trustCfAccess = /^(1|true|yes)$/i.test(String(env.HIPPO_TRUST_CF_ACCESS || ''));
  return {
    port,
    host,
    dbPath,
    retentionDays,
    name,
    trustCfAccess,
    adminToken: String(env.HIPPO_ADMIN_TOKEN || '').trim(),
    agentToken: String(env.HIPPO_AGENT_TOKEN || '').trim(),
    ingestToken: String(env.HIPPO_INGEST_TOKEN || '').trim(),
    readToken: String(env.HIPPO_READ_TOKEN || '').trim(),
  };
}

export function createHippocampusApp(configOverrides = {}) {
  const config = { ...loadConfigFromEnv(process.env), ...configOverrides };
  const db = openDatabase(config.dbPath);

  async function handleRequest(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const nsQuery = url.searchParams.get('namespace') || '';

    try {
      // 1. Public health check (non-sensitive)
      if (method === 'GET' && pathname === '/health') {
        const probe = db.get('SELECT 1 AS ok');
        return sendJson(res, {
          ok: Boolean(probe?.ok === 1),
          service: 'hippocampus',
          name: config.name,
          retentionDays: config.retentionDays,
        });
      }

      // 2. Standalone Web Console (HTML shell; API calls inside enforce Bearer or trusted CF Access)
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          ...SECURITY_HEADERS,
        });
        return res.end(renderConsoleHtml({ name: config.name, trustCfAccess: config.trustCfAccess }));
      }

      // 3. StreamableHTTP MCP Server (/mcp) — Bearer token only (never trusts CF Access headers)
      if (pathname === '/mcp' || pathname === '/mcp/') {
        if (method === 'OPTIONS') {
          res.writeHead(204, SECURITY_HEADERS);
          return res.end();
        }
        if (method !== 'POST') {
          return sendJson(res, { ok: false, error: 'Use POST /mcp with JSON-RPC 2.0 and Authorization: Bearer <token>.' }, 405);
        }
        const auth = requireScopes(req, config, ['admin', 'agent', 'ingest', 'read'], { allowCfAccess: false });
        if (!auth.ok) return sendAuthFail(res, auth);
        const payload = await readJsonBody(req);
        const result = handleMcpJsonRpc(db, auth, payload);
        if (result.status === 202 || result.body === null) {
          res.writeHead(202, SECURITY_HEADERS);
          return res.end();
        }
        return sendJson(res, result.body, result.status);
      }

      // 4. Write-only public ingest endpoints (strictly Bearer-only; never trust CF Access headers)
      if (method === 'POST' && pathname === '/api/orders/ingest') {
        const auth = requireScopes(req, config, ['ingest', 'admin'], { allowCfAccess: false });
        if (!auth.ok) return sendAuthFail(res, auth);
        const body = await readJsonBody(req);
        const out = createWorkOrder(db, body);
        return sendJson(res, { ok: true, ...out }, out.created ? 201 : 200);
      }

      if (method === 'POST' && pathname === '/api/ideas/ingest') {
        const auth = requireScopes(req, config, ['ingest', 'admin'], { allowCfAccess: false });
        if (!auth.ok) return sendAuthFail(res, auth);
        const body = await readJsonBody(req);
        const out = createIdea(db, { ...body, source: body.source || auth.actor });
        return sendJson(res, { ok: true, ...out }, out.created ? 201 : 200);
      }

      if (method === 'POST' && pathname === '/api/entries/ingest') {
        const auth = requireScopes(req, config, ['ingest', 'admin', 'agent'], { allowCfAccess: false });
        if (!auth.ok) return sendAuthFail(res, auth);
        const body = await readJsonBody(req);
        if (Array.isArray(body.items) || Array.isArray(body.entries)) {
          const items = body.items || body.entries;
          const out = bulkIngestEntries(db, items, {
            namespace: body.namespace || undefined,
            kind: body.kind || undefined,
            source: body.source || auth.actor,
            upsert: body.upsert,
          });
          return sendJson(res, { ok: true, ...out }, 201);
        }
        const out = createOrUpsertEntry(db, { ...body, source: body.source || auth.actor });
        return sendJson(res, { ok: true, ...out }, out.created ? 201 : 200);
      }

      // 5. Fast Summary Endpoint (used by CC Dispatch Works /api/fleet polling & standalone UI)
      if (method === 'GET' && pathname === '/api/summary') {
        const auth = requireScopes(req, config, ['admin', 'agent', 'read'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const orderbook = getOrderbookSummary(db, { namespace: nsQuery });
        const inboxCount = getIdeasInboxCount(db, { namespace: nsQuery });
        const entries = getEntriesSummary(db, { namespace: nsQuery });
        return sendJson(res, {
          ok: true,
          retentionDays: config.retentionDays,
          orderbook,
          ideas: { inboxCount },
          entries,
        });
      }

      // 6. Work Orders & Progress API
      if (pathname === '/api/orders' && method === 'GET') {
        const auth = requireScopes(req, config, ['admin', 'agent', 'read'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const orders = listWorkOrders(db, {
          namespace: nsQuery,
          workerSlug: url.searchParams.get('worker_slug') || '',
          status: url.searchParams.get('status') || '',
          limit: url.searchParams.get('limit') || '50',
        });
        return sendJson(res, { ok: true, count: orders.length, orders });
      }

      if (pathname === '/api/orders' && method === 'POST') {
        const auth = requireScopes(req, config, ['admin', 'agent'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const body = await readJsonBody(req);
        const out = createWorkOrder(db, body);
        return sendJson(res, { ok: true, ...out }, out.created ? 201 : 200);
      }

      const orderByIdMatch = pathname.match(/^\/api\/orders\/([a-zA-Z0-9_-]{4,64})$/);
      if (orderByIdMatch && method === 'GET') {
        const auth = requireScopes(req, config, ['admin', 'agent', 'read'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const order = getWorkOrder(db, orderByIdMatch[1], { namespace: nsQuery });
        if (!order) return sendJson(res, { ok: false, error: 'Work order not found' }, 404);
        return sendJson(res, { ok: true, order });
      }

      const workerOrdersMatch = pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/orders$/);
      if (workerOrdersMatch && method === 'GET') {
        const auth = requireScopes(req, config, ['admin', 'agent', 'read'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const slug = workerOrdersMatch[1];
        const orders = listWorkOrders(db, {
          namespace: nsQuery,
          workerSlug: slug,
          status: url.searchParams.get('status') || '',
          limit: url.searchParams.get('limit') || '50',
        });
        return sendJson(res, { ok: true, worker_slug: slug, count: orders.length, orders });
      }

      if (workerOrdersMatch && method === 'POST') {
        const auth = requireScopes(req, config, ['admin', 'agent'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const slug = workerOrdersMatch[1];
        const body = await readJsonBody(req);
        const out = createWorkOrder(db, { ...body, worker_slug: slug });
        return sendJson(res, { ok: true, ...out }, out.created ? 201 : 200);
      }

      const workerClaimMatch = pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/orders\/claim$/);
      if (workerClaimMatch && method === 'POST') {
        const auth = requireScopes(req, config, ['admin', 'agent'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const slug = workerClaimMatch[1];
        const body = await readJsonBody(req);
        const order = claimNextWorkOrder(db, slug, body.claimed_by || body.claimedBy || auth.actor, {
          namespace: body.namespace || nsQuery || 'default',
        });
        return sendJson(res, { ok: true, worker_slug: slug, order });
      }

      const workerOrderItemMatch = pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/orders\/([a-zA-Z0-9_-]{4,64})$/);
      if (workerOrderItemMatch && method === 'PATCH') {
        const auth = requireScopes(req, config, ['admin', 'agent'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const [, slug, orderId] = workerOrderItemMatch;
        const body = await readJsonBody(req);
        const order = updateWorkOrder(db, slug, orderId, { ...body, author: body.author || auth.actor }, { namespace: nsQuery });
        if (!order) return sendJson(res, { ok: false, error: 'Work order not found for this worker' }, 404);
        return sendJson(res, { ok: true, order });
      }

      if (pathname === '/api/progress' && method === 'GET') {
        const auth = requireScopes(req, config, ['admin', 'agent', 'read'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const progress = listProgressUpdates(db, {
          namespace: nsQuery,
          workerSlug: url.searchParams.get('worker_slug') || '',
          orderId: url.searchParams.get('order_id') || '',
          phase: url.searchParams.get('phase') || '',
          since: url.searchParams.get('since') || '',
          limit: url.searchParams.get('limit') || '50',
        });
        return sendJson(res, { ok: true, count: progress.length, retentionDays: config.retentionDays, progress });
      }

      const workerProgressMatch = pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/progress$/);
      if (workerProgressMatch && method === 'GET') {
        const auth = requireScopes(req, config, ['admin', 'agent', 'read'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const slug = workerProgressMatch[1];
        const progress = listProgressUpdates(db, {
          namespace: nsQuery,
          workerSlug: slug,
          orderId: url.searchParams.get('order_id') || '',
          phase: url.searchParams.get('phase') || '',
          since: url.searchParams.get('since') || '',
          limit: url.searchParams.get('limit') || '50',
        });
        return sendJson(res, { ok: true, worker_slug: slug, count: progress.length, retentionDays: config.retentionDays, progress });
      }

      if (workerProgressMatch && method === 'POST') {
        const auth = requireScopes(req, config, ['admin', 'agent'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const slug = workerProgressMatch[1];
        const body = await readJsonBody(req);
        const entry = recordProgressUpdate(db, slug, { ...body, author: body.author || auth.actor });
        return sendJson(res, { ok: true, progress: entry }, 201);
      }

      // 7. Ideas API
      if (pathname === '/api/ideas' && method === 'GET') {
        const auth = requireScopes(req, config, ['admin', 'agent', 'read'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const out = listIdeas(db, {
          namespace: nsQuery,
          status: url.searchParams.get('status') || 'inbox',
          limit: url.searchParams.get('limit') || '100',
        });
        return sendJson(res, { ok: true, ...out });
      }

      if (pathname === '/api/ideas' && method === 'POST') {
        const auth = requireScopes(req, config, ['admin', 'agent'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const body = await readJsonBody(req);
        const out = createIdea(db, { ...body, source: body.source || auth.actor });
        return sendJson(res, { ok: true, ...out }, out.created ? 201 : 200);
      }

      if (pathname === '/api/ideas/incorporate' && method === 'POST') {
        const auth = requireScopes(req, config, ['admin'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const body = await readJsonBody(req);
        const updated = markIdeasIncorporatedForProject(
          db,
          body.project_slug || body.projectSlug || '',
          body.ref_id || body.refId || '',
          { namespace: body.namespace || nsQuery }
        );
        return sendJson(res, { ok: true, updated });
      }

      const ideaRouteMatch = pathname.match(/^\/api\/ideas\/([a-zA-Z0-9_-]{4,64})\/route$/);
      if (ideaRouteMatch && method === 'POST') {
        const auth = requireScopes(req, config, ['admin', 'agent'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const body = await readJsonBody(req);
        const out = routeIdeaToWorkOrder(db, ideaRouteMatch[1], {
          workerSlug: body.worker_slug || body.workerSlug || '',
          priority: body.priority,
          title: body.title,
          notes: body.notes,
          author: body.author || auth.actor,
          namespace: body.namespace || nsQuery,
        });
        if (!out) return sendJson(res, { ok: false, error: 'Idea not found' }, 404);
        return sendJson(res, { ok: true, ...out }, 201);
      }

      const ideaRouteProjMatch = pathname.match(/^\/api\/ideas\/([a-zA-Z0-9_-]{4,64})\/route-project$/);
      if (ideaRouteProjMatch && method === 'POST') {
        const auth = requireScopes(req, config, ['admin'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const body = await readJsonBody(req);
        const idea = routeIdeaToNewProject(db, ideaRouteProjMatch[1], {
          projectSlug: body.project_slug || body.projectSlug || '',
          title: body.title,
          notes: body.notes,
          refId: body.ref_id || body.refId || '',
          namespace: body.namespace || nsQuery,
        });
        if (!idea) return sendJson(res, { ok: false, error: 'Idea not found' }, 404);
        return sendJson(res, { ok: true, idea });
      }

      const ideaItemMatch = pathname.match(/^\/api\/ideas\/([a-zA-Z0-9_-]{4,64})$/);
      if (ideaItemMatch && method === 'GET') {
        const auth = requireScopes(req, config, ['admin', 'agent', 'read'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const idea = getIdea(db, ideaItemMatch[1], { namespace: nsQuery });
        if (!idea) return sendJson(res, { ok: false, error: 'Idea not found' }, 404);
        return sendJson(res, { ok: true, idea });
      }

      if (ideaItemMatch && method === 'PATCH') {
        const auth = requireScopes(req, config, ['admin', 'agent'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const body = await readJsonBody(req);
        const idea = updateIdea(db, ideaItemMatch[1], body, { namespace: nsQuery });
        if (!idea) return sendJson(res, { ok: false, error: 'Idea not found' }, 404);
        return sendJson(res, { ok: true, idea });
      }

      // 8. Generalized Context / News / Info Entries API (FTS5 search)
      if (pathname === '/api/entries' && method === 'GET') {
        const auth = requireScopes(req, config, ['admin', 'agent', 'read'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const entries = searchEntries(db, {
          namespace: nsQuery,
          kind: url.searchParams.get('kind') || '',
          tag: url.searchParams.get('tag') || '',
          source: url.searchParams.get('source') || '',
          status: url.searchParams.get('status') || 'active,pinned',
          since: url.searchParams.get('since') || '',
          q: url.searchParams.get('q') || url.searchParams.get('query') || '',
          includeExpired: url.searchParams.get('include_expired') === '1',
          limit: url.searchParams.get('limit') || '50',
        });
        return sendJson(res, { ok: true, count: entries.length, entries });
      }

      if (pathname === '/api/entries' && method === 'POST') {
        const auth = requireScopes(req, config, ['admin', 'agent'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const body = await readJsonBody(req);
        if (Array.isArray(body.items) || Array.isArray(body.entries)) {
          const out = bulkIngestEntries(db, body.items || body.entries, {
            namespace: body.namespace || undefined,
            kind: body.kind || undefined,
            source: body.source || auth.actor,
            upsert: body.upsert,
          });
          return sendJson(res, { ok: true, ...out }, 201);
        }
        const out = createOrUpsertEntry(db, { ...body, source: body.source || auth.actor });
        return sendJson(res, { ok: true, ...out }, out.created ? 201 : 200);
      }

      const entryItemMatch = pathname.match(/^\/api\/entries\/([a-zA-Z0-9_-]{4,64})$/);
      if (entryItemMatch && method === 'GET') {
        const auth = requireScopes(req, config, ['admin', 'agent', 'read'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const entry = getEntry(db, entryItemMatch[1], { namespace: nsQuery });
        if (!entry) return sendJson(res, { ok: false, error: 'Entry not found' }, 404);
        return sendJson(res, { ok: true, entry });
      }

      if (entryItemMatch && method === 'PATCH') {
        const auth = requireScopes(req, config, ['admin', 'agent'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const body = await readJsonBody(req);
        const entry = updateEntry(db, entryItemMatch[1], body, { namespace: nsQuery });
        if (!entry) return sendJson(res, { ok: false, error: 'Entry not found' }, 404);
        return sendJson(res, { ok: true, entry });
      }

      if (entryItemMatch && method === 'DELETE') {
        const auth = requireScopes(req, config, ['admin'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const deleted = deleteEntry(db, entryItemMatch[1], { namespace: nsQuery });
        if (!deleted) return sendJson(res, { ok: false, error: 'Entry not found' }, 404);
        return sendJson(res, { ok: true, deleted: true });
      }

      // 9. Admin Pruning
      if (pathname === '/api/admin/prune' && method === 'POST') {
        const auth = requireScopes(req, config, ['admin'], { allowCfAccess: true });
        if (!auth.ok) return sendAuthFail(res, auth);
        const body = await readJsonBody(req);
        const days = Number.parseInt(String(body.retention_days || config.retentionDays), 10) || config.retentionDays;
        const ordersPruned = pruneExpiredOrders(db, days);
        const entriesPruned = pruneExpiredEntries(db);
        return sendJson(res, { ok: true, ...ordersPruned, ...entriesPruned });
      }

      return sendJson(res, { ok: false, error: `Not found: ${method} ${pathname}` }, 404);
    } catch (err) {
      const status = err && typeof err.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 400;
      return sendJson(res, { ok: false, error: err instanceof Error ? err.message : String(err) }, status);
    }
  }

  const server = http.createServer(handleRequest);
  const pruneTimer = setInterval(() => {
    try {
      pruneExpiredOrders(db, config.retentionDays);
      pruneExpiredEntries(db);
    } catch {}
  }, 6 * 60 * 60 * 1000);
  pruneTimer.unref?.();

  return {
    config,
    db,
    server,
    close() {
      clearInterval(pruneTimer);
      return new Promise((resolve) => {
        server.close(() => {
          try { db.close(); } catch {}
          resolve();
        });
      });
    },
  };
}

// Run directly when executed as main module
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const app = createHippocampusApp();
  app.server.listen(app.config.port, app.config.host, () => {
    console.log(`[hippocampus] Listening on http://${app.config.host}:${app.config.port} (db: ${app.config.dbPath})`);
  });
  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
