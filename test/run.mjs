/**
 * Comprehensive End-to-End Test Suite for Hippocampus.
 * Covers: REST API (orders, progress, ideas, entries, summary, prune),
 * 4 Bearer auth scopes + fail-closed checks, FTS5 search, bulk ingest,
 * TTL expiry, external_ref deduplication/upsert, atomic claim, MCP (/mcp), and Web UI.
 */
import assert from 'node:assert/strict';
import { createHippocampusApp } from '../src/server.mjs';
import { pruneExpiredOrders } from '../src/orders.mjs';
import { pruneExpiredEntries } from '../src/entries.mjs';

const TOKENS = {
  adminToken: 'hippo_admin_test_secret_0001',
  agentToken: 'hippo_agent_test_secret_0002',
  ingestToken: 'hippo_ingest_test_secret_0003',
  readToken: 'hippo_read_test_secret_0004',
};

const app = createHippocampusApp({
  dbPath: ':memory:',
  trustCfAccess: true,
  ...TOKENS,
});

await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
const { port } = app.server.address();
const base = `http://127.0.0.1:${port}`;

const authHdr = (tok) => ({ Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' });

try {
  // 1. Public health + standalone Web UI HTML check
  const rHealth = await fetch(`${base}/health`);
  assert.equal(rHealth.status, 200);
  assert.equal((await rHealth.json()).service, 'hippocampus');

  const rUi = await fetch(`${base}/`);
  assert.equal(rUi.status, 200);
  const uiHtml = await rUi.text();
  assert.ok(uiHtml.includes('Hippocampus'));
  assert.ok(uiHtml.includes('/api/entries'));

  // 2. Auth scope isolation checks
  assert.equal((await fetch(`${base}/api/summary`)).status, 401);
  assert.equal((await fetch(`${base}/api/summary`, { headers: authHdr('wrong') })).status, 403);
  // Ingest token CANNOT read summary, orders, ideas, or entries
  assert.equal((await fetch(`${base}/api/summary`, { headers: authHdr(TOKENS.ingestToken) })).status, 403);
  assert.equal((await fetch(`${base}/api/entries`, { headers: authHdr(TOKENS.ingestToken) })).status, 403);
  // Read token CANNOT write
  assert.equal((await fetch(`${base}/api/orders`, {
    method: 'POST',
    headers: authHdr(TOKENS.readToken),
    body: JSON.stringify({ worker_slug: 'api-core', title: 'Should fail' }),
  })).status, 403);
  // Public ingest endpoints MUST reject spoofed CF Access headers (strictly Bearer-only!)
  assert.equal((await fetch(`${base}/api/ideas/ingest`, {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'spoofed.jwt', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Spoof attempt' }),
  })).status, 401);

  // 3. Work Orders: ingest, idempotency, atomic priority claim, progress, update, & summary
  const rOrd1 = await fetch(`${base}/api/orders/ingest`, {
    method: 'POST',
    headers: authHdr(TOKENS.ingestToken),
    body: JSON.stringify({ worker_slug: 'api-core', title: 'Normal task', priority: 2, external_ref: 'ext-1', payload: { a: 1 } }),
  });
  assert.equal(rOrd1.status, 201);
  const ord1 = (await rOrd1.json()).order;

  const rOrd1Dup = await fetch(`${base}/api/orders/ingest`, {
    method: 'POST',
    headers: authHdr(TOKENS.ingestToken),
    body: JSON.stringify({ worker_slug: 'api-core', title: 'Normal task', priority: 2, external_ref: 'ext-1' }),
  });
  assert.equal(rOrd1Dup.status, 200);
  assert.equal((await rOrd1Dup.json()).deduplicated, true);

  const rOrd2 = await fetch(`${base}/api/orders`, {
    method: 'POST',
    headers: authHdr(TOKENS.adminToken),
    body: JSON.stringify({ worker_slug: 'api-core', title: 'Critical P0 task', priority: 0 }),
  });
  assert.equal(rOrd2.status, 201);
  const ord2 = (await rOrd2.json()).order;

  // Claim should pick P0 first
  const rClaim = await fetch(`${base}/api/workers/api-core/orders/claim`, {
    method: 'POST',
    headers: authHdr(TOKENS.agentToken),
    body: JSON.stringify({ claimed_by: 'super-1' }),
  });
  assert.equal(rClaim.status, 200);
  const claimed = (await rClaim.json()).order;
  assert.equal(claimed.id, ord2.id);
  assert.equal(claimed.status, 'claimed');

  // Progress post transitions claimed -> in_progress
  const rProg = await fetch(`${base}/api/workers/api-core/progress`, {
    method: 'POST',
    headers: authHdr(TOKENS.agentToken),
    body: JSON.stringify({ order_id: ord2.id, phase: 'building', percent: 50, summary: 'Halfway done' }),
  });
  assert.equal(rProg.status, 201);

  const rOrdCheck = await fetch(`${base}/api/orders/${ord2.id}`, { headers: authHdr(TOKENS.readToken) });
  assert.equal((await rOrdCheck.json()).order.status, 'in_progress');

  // Complete order
  const rDone = await fetch(`${base}/api/workers/api-core/orders/${ord2.id}`, {
    method: 'PATCH',
    headers: authHdr(TOKENS.agentToken),
    body: JSON.stringify({ status: 'completed', result_summary: 'Shipped cleanly', result: { pr: 42 } }),
  });
  assert.equal(rDone.status, 200);
  assert.equal((await rDone.json()).order.status, 'completed');

  // 4. Ideas: ingest, dedupe, list, route to work order, route to project, incorporate
  const rIdea1 = await fetch(`${base}/api/ideas/ingest`, {
    method: 'POST',
    headers: authHdr(TOKENS.ingestToken),
    body: JSON.stringify({ title: 'Build metrics dashboard', notes: 'Track latency p95', tags: ['ops', 'metrics'], external_ref: 'idea-ref-1' }),
  });
  assert.equal(rIdea1.status, 201);
  const idea1 = (await rIdea1.json()).idea;

  const rIdea1Dup = await fetch(`${base}/api/ideas/ingest`, {
    method: 'POST',
    headers: authHdr(TOKENS.ingestToken),
    body: JSON.stringify({ title: 'Dup', external_ref: 'idea-ref-1' }),
  });
  assert.equal(rIdea1Dup.status, 200);
  assert.equal((await rIdea1Dup.json()).deduplicated, true);

  const rRoute = await fetch(`${base}/api/ideas/${idea1.id}/route`, {
    method: 'POST',
    headers: authHdr(TOKENS.adminToken),
    body: JSON.stringify({ worker_slug: 'web-ui', priority: 1 }),
  });
  assert.equal(rRoute.status, 201);
  const routed = await rRoute.json();
  assert.equal(routed.idea.status, 'routed');
  assert.equal(routed.order.worker_slug, 'web-ui');

  const rIdea2 = await fetch(`${base}/api/ideas`, {
    method: 'POST',
    headers: authHdr(TOKENS.adminToken),
    body: JSON.stringify({ title: 'New billing plane' }),
  });
  const idea2 = (await rIdea2.json()).idea;
  const rRouteProj = await fetch(`${base}/api/ideas/${idea2.id}/route-project`, {
    method: 'POST',
    headers: authHdr(TOKENS.adminToken),
    body: JSON.stringify({ project_slug: 'billing-v2', ref_id: 'standup' }),
  });
  assert.equal(rRouteProj.status, 200);
  const rIncorp = await fetch(`${base}/api/ideas/incorporate`, {
    method: 'POST',
    headers: authHdr(TOKENS.adminToken),
    body: JSON.stringify({ project_slug: 'billing-v2', ref_id: 'abc1234' }),
  });
  assert.equal(rIncorp.status, 200);
  assert.equal((await rIncorp.json()).updated, 1);

  // 5. Generalized Context & News Entries (bulk ingest, upsert, FTS5 search, TTL expiry)
  const rBulk = await fetch(`${base}/api/entries/ingest`, {
    method: 'POST',
    headers: authHdr(TOKENS.ingestToken),
    body: JSON.stringify({
      kind: 'news',
      source: 'rss-bot',
      items: [
        {
          title: 'Cloudflare releases D1 read replicas',
          body: 'Global read replication cuts SQLite edge latency significantly.',
          url: 'https://blog.cloudflare.com/d1-replicas',
          tags: ['cloudflare', 'database'],
          external_ref: 'cf-news-1',
        },
        {
          title: 'Node 22 ships built-in SQLite',
          body: 'Zero-dependency SQLite with FTS5 support directly in node:sqlite.',
          tags: ['nodejs', 'sqlite'],
          external_ref: 'node-news-2',
        },
        {
          title: 'Ephemeral alert',
          body: 'Already expired item.',
          expires_at: '2020-01-01T00:00:00.000Z',
          external_ref: 'expired-3',
        },
      ],
    }),
  });
  assert.equal(rBulk.status, 201);
  const bulkJson = await rBulk.json();
  assert.equal(bulkJson.created, 3);

  // Upsert existing entry by external_ref
  const rUpsert = await fetch(`${base}/api/entries/ingest`, {
    method: 'POST',
    headers: authHdr(TOKENS.ingestToken),
    body: JSON.stringify({
      kind: 'news',
      external_ref: 'cf-news-1',
      upsert: true,
      title: 'Cloudflare launches D1 global read replicas',
      body: 'Updated summary covering Workers integration and replication lag.',
      tags: ['cloudflare', 'd1'],
    }),
  });
  assert.equal(rUpsert.status, 200);
  assert.equal((await rUpsert.json()).updated, true);

  // FTS5 search excludes expired entries and matches updated body
  const rSearch = await fetch(`${base}/api/entries?kind=news&q=replication`, { headers: authHdr(TOKENS.readToken) });
  assert.equal(rSearch.status, 200);
  const searchJson = await rSearch.json();
  assert.equal(searchJson.count, 1);
  assert.equal(searchJson.entries[0].external_ref, 'cf-news-1');

  // Tag filter
  const rTag = await fetch(`${base}/api/entries?tag=sqlite`, { headers: authHdr(TOKENS.readToken) });
  const tagJson = await rTag.json();
  assert.equal(tagJson.count, 1);
  assert.equal(tagJson.entries[0].external_ref, 'node-news-2');

  // 6. Fast /api/summary endpoint (1-hop for CC Dispatch Works)
  const rSum = await fetch(`${base}/api/summary`, { headers: authHdr(TOKENS.adminToken) });
  assert.equal(rSum.status, 200);
  const sumJson = await rSum.json();
  assert.equal(sumJson.orderbook.totalQueued, 2); // ord1 on api-core + routed idea1 on web-ui
  assert.equal(sumJson.ideas.inboxCount, 0);
  assert.equal(sumJson.entries.total, 2);
  assert.equal(sumJson.entries.byKind.news, 2);

  // 7. StreamableHTTP MCP (/mcp) — scope-filtered tools/list & tools/call
  const rMcpInit = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: authHdr(TOKENS.agentToken),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(rMcpInit.status, 200);
  assert.equal((await rMcpInit.json()).result.serverInfo.name, 'hippocampus');

  const rMcpIngestTools = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: authHdr(TOKENS.ingestToken),
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  });
  const ingestTools = (await rMcpIngestTools.json()).result.tools.map((t) => t.name);
  assert.deepEqual(ingestTools.sort(), ['post_entry', 'post_idea', 'post_work_order']);

  const rMcpPostCtx = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: authHdr(TOKENS.agentToken),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'post_entry',
        arguments: { kind: 'context', title: 'Q4 Launch Freeze', body: 'Production deploy freeze starts Dec 20.', tags: ['ops'] },
      },
    }),
  });
  assert.equal(rMcpPostCtx.status, 200);
  const mcpPostRes = JSON.parse((await rMcpPostCtx.json()).result.content[0].text);
  assert.equal(mcpPostRes.ok, true);
  assert.equal(mcpPostRes.created, true);

  const rMcpSearch = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: authHdr(TOKENS.readToken),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'search_entries', arguments: { q: 'freeze' } },
    }),
  });
  const mcpSearchRes = JSON.parse((await rMcpSearch.json()).result.content[0].text);
  assert.equal(mcpSearchRes.count, 1);
  assert.equal(mcpSearchRes.entries[0].title, 'Q4 Launch Freeze');

  // 8. Retention pruning
  const prunedEntries = pruneExpiredEntries(app.db);
  assert.equal(prunedEntries.deletedEntries, 1);
  const prunedOrders = pruneExpiredOrders(app.db, 0, Date.now() + 10000);
  assert.equal(prunedOrders.deletedOrders, 1); // completed ord2 pruned; queued orders untouched!

  console.log('All Hippocampus tests passed!');
} finally {
  await app.close();
}
