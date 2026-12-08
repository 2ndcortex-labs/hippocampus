/**
 * Stateless StreamableHTTP MCP Server (/mcp) for Hippocampus.
 *
 * Allows any MCP-capable agent (Gemini, Claude, Codex, Roadwork Crew, custom agents)
 * to post and retrieve Work Orders, Progress, Ideas, and Context/News Entries using
 * the exact same scoped Bearer token auth as the REST API.
 */
import {
  claimNextWorkOrder,
  createWorkOrder,
  listProgressUpdates,
  listWorkOrders,
  recordProgressUpdate,
  updateWorkOrder,
} from './orders.mjs';
import { createIdea, listIdeas, routeIdeaToWorkOrder } from './ideas.mjs';
import { createOrUpsertEntry, getEntry, searchEntries } from './entries.mjs';

const MCP_PROTOCOL_VERSION = '2025-03-26';

const TOOLS = [
  {
    name: 'post_entry',
    scopes: ['admin', 'agent', 'ingest'],
    description: 'Post or upsert a context item, news item, note, signal, or reference into Hippocampus (supports external_ref deduplication, tags, namespace, and optional TTL).',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: 'Entry kind, e.g. news, context, note, signal, reference, brief (default: context).' },
        title: { type: 'string', description: 'Short headline or title.' },
        body: { type: 'string', description: 'Markdown or plain text body/summary.' },
        url: { type: 'string', description: 'Optional source URL (http:// or https://).' },
        source: { type: 'string', description: 'Producer or agent identifier.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
        namespace: { type: 'string', description: 'Optional namespace (default: default).' },
        external_ref: { type: 'string', description: 'Optional idempotency key for deduplication or upsert.' },
        upsert: { type: 'boolean', description: 'If true and external_ref matches, update the existing entry.' },
        ttl_hours: { type: 'number', description: 'Optional expiration in hours.' },
        ttl_days: { type: 'number', description: 'Optional expiration in days.' },
        metadata: { type: 'object', description: 'Optional structured JSON metadata.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'search_entries',
    scopes: ['admin', 'agent', 'read'],
    description: 'Search and retrieve context, news, notes, or signals from Hippocampus using full-text search (FTS5) and filters (kind, namespace, tag, source, since).',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Full-text search query (supports keywords, quoted phrases, AND/OR).' },
        kind: { type: 'string', description: 'Filter by kind (or comma-separated kinds, e.g. news,context).' },
        namespace: { type: 'string', description: 'Filter by namespace (omit or * for all).' },
        tag: { type: 'string', description: 'Filter by tag.' },
        source: { type: 'string', description: 'Filter by source.' },
        since: { type: 'string', description: 'ISO-8601 timestamp lower bound.' },
        status: { type: 'string', description: 'active, pinned, archived, or all (default: active,pinned).' },
        limit: { type: 'number', description: 'Max entries to return (1-200, default 25).' },
      },
    },
  },
  {
    name: 'get_entry',
    scopes: ['admin', 'agent', 'read'],
    description: 'Retrieve a single entry by its ID (ent_...).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Entry ID (ent_...).' },
      },
      required: ['id'],
    },
  },
  {
    name: 'post_idea',
    scopes: ['admin', 'agent', 'ingest'],
    description: 'Submit an idea into the Hippocampus Ideas Inbox (idempotent when external_ref is provided).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Idea headline.' },
        notes: { type: 'string', description: 'Optional extra notes or details.' },
        source: { type: 'string', description: 'Origin or author label.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
        namespace: { type: 'string', description: 'Optional namespace.' },
        external_ref: { type: 'string', description: 'Optional deduplication key.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'list_ideas',
    scopes: ['admin', 'agent', 'read'],
    description: 'List ideas from the Hippocampus Ideas Inbox (filterable by status and namespace).',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'inbox, routed, archived, or all (default: inbox).' },
        namespace: { type: 'string', description: 'Optional namespace filter.' },
        limit: { type: 'number', description: 'Max ideas to return (default 50).' },
      },
    },
  },
  {
    name: 'route_idea_to_order',
    scopes: ['admin', 'agent'],
    description: 'Route an inbox idea directly into a worker work order.',
    inputSchema: {
      type: 'object',
      properties: {
        idea_id: { type: 'string', description: 'Idea ID (idea_...).' },
        worker_slug: { type: 'string', description: 'Target worker/crew slug.' },
        priority: { type: 'number', description: 'Priority 0 (critical) to 3 (background), default 2.' },
        title: { type: 'string', description: 'Optional title override.' },
        notes: { type: 'string', description: 'Optional notes override.' },
      },
      required: ['idea_id', 'worker_slug'],
    },
  },
  {
    name: 'post_work_order',
    scopes: ['admin', 'agent', 'ingest'],
    description: 'Create a queued work order for a target worker/crew slug (idempotent when external_ref is provided).',
    inputSchema: {
      type: 'object',
      properties: {
        worker_slug: { type: 'string', description: 'Target worker/crew slug (lowercase kebab-case).' },
        title: { type: 'string', description: 'Work order title.' },
        priority: { type: 'number', description: 'Priority 0 (P0) to 3 (P3), default 2.' },
        payload: { type: 'object', description: 'Optional JSON task payload.' },
        namespace: { type: 'string', description: 'Optional namespace.' },
        external_ref: { type: 'string', description: 'Optional idempotency key.' },
      },
      required: ['worker_slug', 'title'],
    },
  },
  {
    name: 'list_work_orders',
    scopes: ['admin', 'agent', 'read'],
    description: 'List work orders filtered by worker_slug, status, or namespace.',
    inputSchema: {
      type: 'object',
      properties: {
        worker_slug: { type: 'string', description: 'Optional worker/crew slug filter.' },
        status: { type: 'string', description: 'queued, claimed, in_progress, waiting_operator, completed, failed, cancelled, or all.' },
        namespace: { type: 'string', description: 'Optional namespace filter.' },
        limit: { type: 'number', description: 'Max orders to return (default 50).' },
      },
    },
  },
  {
    name: 'claim_work_order',
    scopes: ['admin', 'agent'],
    description: 'Atomically claim the highest-priority queued work order for a worker_slug.',
    inputSchema: {
      type: 'object',
      properties: {
        worker_slug: { type: 'string', description: 'Target worker/crew slug.' },
        claimed_by: { type: 'string', description: 'Agent/actor identifier claiming the work.' },
        namespace: { type: 'string', description: 'Optional namespace (default: default).' },
      },
      required: ['worker_slug'],
    },
  },
  {
    name: 'update_work_order',
    scopes: ['admin', 'agent'],
    description: 'Update an existing work order status, priority, title, payload, or result summary.',
    inputSchema: {
      type: 'object',
      properties: {
        worker_slug: { type: 'string', description: 'Worker/crew slug.' },
        order_id: { type: 'string', description: 'Work order ID (ord_...).' },
        status: { type: 'string', description: 'New status (queued, claimed, in_progress, waiting_operator, completed, failed, cancelled).' },
        priority: { type: 'number', description: 'Optional new priority (0-3).' },
        result_summary: { type: 'string', description: 'Optional completion/failure summary.' },
        result: { type: 'object', description: 'Optional structured result JSON.' },
        author: { type: 'string', description: 'Actor label.' },
      },
      required: ['worker_slug', 'order_id'],
    },
  },
  {
    name: 'post_progress',
    scopes: ['admin', 'agent'],
    description: 'Post a progress update for a worker_slug (and optional order_id).',
    inputSchema: {
      type: 'object',
      properties: {
        worker_slug: { type: 'string', description: 'Worker/crew slug.' },
        order_id: { type: 'string', description: 'Optional order ID (ord_...).' },
        phase: { type: 'string', description: 'Stage name (planning, building, verifying, blocked, done, heartbeat).' },
        percent: { type: 'number', description: 'Optional 0-100 completion estimate.' },
        summary: { type: 'string', description: 'Concise progress summary.' },
        details: { type: 'object', description: 'Optional details JSON.' },
        author: { type: 'string', description: 'Actor label.' },
        namespace: { type: 'string', description: 'Optional namespace.' },
      },
      required: ['worker_slug', 'summary'],
    },
  },
  {
    name: 'list_progress',
    scopes: ['admin', 'agent', 'read'],
    description: 'Query recent progress updates filtered by worker_slug, order_id, phase, or since timestamp.',
    inputSchema: {
      type: 'object',
      properties: {
        worker_slug: { type: 'string' },
        order_id: { type: 'string' },
        phase: { type: 'string' },
        since: { type: 'string' },
        namespace: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
];

function jsonRpcOk(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function jsonRpcErr(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function toolResult(data, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function handleMcpJsonRpc(db, auth, payload = {}) {
  const id = payload.id ?? null;
  const method = String(payload.method || '').trim();
  const params = payload.params && typeof payload.params === 'object' ? payload.params : {};

  if (method === 'initialize') {
    return {
      status: 200,
      body: jsonRpcOk(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'hippocampus', version: '1.0.0' },
      }),
    };
  }

  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return { status: 202, body: null };
  }

  if (method === 'ping') {
    return { status: 200, body: jsonRpcOk(id, {}) };
  }

  if (method === 'tools/list') {
    const visible = TOOLS
      .filter((t) => t.scopes.includes(auth.scope))
      .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    return { status: 200, body: jsonRpcOk(id, { tools: visible }) };
  }

  if (method === 'tools/call') {
    const toolName = String(params.name || '').trim();
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    const tool = TOOLS.find((t) => t.name === toolName);
    if (!tool) {
      return { status: 200, body: jsonRpcErr(id, -32602, `Unknown tool: ${toolName}`) };
    }
    if (!tool.scopes.includes(auth.scope)) {
      return {
        status: 200,
        body: jsonRpcOk(id, toolResult({ ok: false, error: `Forbidden: scope "${auth.scope}" cannot invoke ${toolName}` }, true)),
      };
    }

    try {
      let out;
      switch (toolName) {
        case 'post_entry':
          out = { ok: true, ...createOrUpsertEntry(db, { ...args, source: args.source || auth.actor }) };
          break;
        case 'search_entries':
          out = { ok: true, entries: searchEntries(db, { ...args, limit: args.limit ?? 25 }) };
          out.count = out.entries.length;
          break;
        case 'get_entry': {
          const entry = getEntry(db, args.id);
          out = entry ? { ok: true, entry } : { ok: false, error: 'Entry not found' };
          return { status: 200, body: jsonRpcOk(id, toolResult(out, !entry)) };
        }
        case 'post_idea':
          out = { ok: true, ...createIdea(db, { ...args, source: args.source || auth.actor }) };
          break;
        case 'list_ideas':
          out = { ok: true, ...listIdeas(db, { status: args.status || 'inbox', namespace: args.namespace || '', limit: args.limit ?? 50 }) };
          break;
        case 'route_idea_to_order': {
          const routed = routeIdeaToWorkOrder(db, args.idea_id, {
            workerSlug: args.worker_slug,
            priority: args.priority,
            title: args.title,
            notes: args.notes,
            author: auth.actor,
          });
          out = routed ? { ok: true, ...routed } : { ok: false, error: 'Idea not found' };
          return { status: 200, body: jsonRpcOk(id, toolResult(out, !routed)) };
        }
        case 'post_work_order':
          out = { ok: true, ...createWorkOrder(db, args) };
          break;
        case 'list_work_orders': {
          const orders = listWorkOrders(db, {
            workerSlug: args.worker_slug || '',
            status: args.status || '',
            namespace: args.namespace || '',
            limit: args.limit ?? 50,
          });
          out = { ok: true, count: orders.length, orders };
          break;
        }
        case 'claim_work_order': {
          const order = claimNextWorkOrder(db, args.worker_slug, args.claimed_by || auth.actor, {
            namespace: args.namespace || 'default',
          });
          out = { ok: true, order };
          break;
        }
        case 'update_work_order': {
          const order = updateWorkOrder(db, args.worker_slug, args.order_id, {
            ...args,
            author: args.author || auth.actor,
          });
          out = order ? { ok: true, order } : { ok: false, error: 'Work order not found' };
          return { status: 200, body: jsonRpcOk(id, toolResult(out, !order)) };
        }
        case 'post_progress':
          out = { ok: true, progress: recordProgressUpdate(db, args.worker_slug, { ...args, author: args.author || auth.actor }) };
          break;
        case 'list_progress': {
          const progress = listProgressUpdates(db, {
            workerSlug: args.worker_slug || '',
            orderId: args.order_id || '',
            phase: args.phase || '',
            since: args.since || '',
            namespace: args.namespace || '',
            limit: args.limit ?? 50,
          });
          out = { ok: true, count: progress.length, progress };
          break;
        }
        default:
          return { status: 200, body: jsonRpcErr(id, -32601, `Unhandled tool: ${toolName}`) };
      }
      return { status: 200, body: jsonRpcOk(id, toolResult(out, false)) };
    } catch (err) {
      return {
        status: 200,
        body: jsonRpcOk(id, toolResult({ ok: false, error: err instanceof Error ? err.message : String(err) }, true)),
      };
    }
  }

  return { status: 200, body: jsonRpcErr(id, -32601, `Method not found: ${method}`) };
}
