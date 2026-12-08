/**
 * Work Orders & Progress Feed store for Hippocampus.
 * Compatible with CC Dispatch Works orderbook contracts, with optional namespace partitioning.
 */
import crypto from 'node:crypto';
import {
  RETENTION_DAYS,
  VALID_SLUG_RE,
  normalizeNamespace,
  redactText,
  safeParseJson,
  serializeJsonField,
} from './db.mjs';

export const VALID_ORDER_STATUSES = new Set([
  'queued',
  'claimed',
  'in_progress',
  'waiting_operator',
  'completed',
  'failed',
  'cancelled',
]);

const ACTIVE_ORDER_STATUSES = ['claimed', 'in_progress', 'waiting_operator'];
const TERMINAL_ORDER_STATUSES = new Set(['completed', 'failed', 'cancelled']);

function generateOrderId() {
  return `ord_${crypto.randomBytes(6).toString('hex')}`;
}

export function formatOrderRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    namespace: row.namespace || 'default',
    worker_slug: row.worker_slug,
    title: row.title,
    payload: safeParseJson(row.payload_json, {}),
    priority: Number(row.priority ?? 2),
    status: row.status,
    external_ref: row.external_ref || '',
    claimed_by: row.claimed_by || '',
    claimed_at: row.claimed_at || '',
    started_at: row.started_at || '',
    completed_at: row.completed_at || '',
    result_summary: row.result_summary || '',
    result: safeParseJson(row.result_json, {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function formatProgressRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    namespace: row.namespace || 'default',
    worker_slug: row.worker_slug,
    order_id: row.order_id || '',
    phase: row.phase || 'progress',
    percent: row.percent === null || row.percent === undefined ? null : Number(row.percent),
    summary: row.summary || '',
    details: safeParseJson(row.details_json, {}),
    author: row.author || 'orchestrator',
    created_at: row.created_at,
  };
}

export function createWorkOrder(db, input = {}) {
  const namespace = normalizeNamespace(input.namespace);
  const workerSlug = String(input.worker_slug || input.workerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(workerSlug)) {
    throw new Error('Invalid worker_slug (must be lowercase alphanumeric with hyphens)');
  }
  const title = redactText(input.title || '', 240);
  if (!title) {
    throw new Error('title is required');
  }
  const rawPrio = input.priority === undefined || input.priority === null || input.priority === ''
    ? 2
    : Number.parseInt(String(input.priority).replace(/^P/i, ''), 10);
  const priority = Number.isFinite(rawPrio) ? Math.max(0, Math.min(3, rawPrio)) : 2;
  const payloadJson = serializeJsonField(input.payload ?? input.payload_json ?? {});
  const externalRef = String(input.external_ref || input.externalRef || '').trim().slice(0, 160);
  const now = new Date().toISOString();

  if (externalRef) {
    const existing = db.get(
      'SELECT * FROM work_orders WHERE namespace = ? AND worker_slug = ? AND external_ref = ? LIMIT 1',
      namespace, workerSlug, externalRef
    );
    if (existing) {
      return { created: false, deduplicated: true, order: formatOrderRow(existing) };
    }
  }

  const id = generateOrderId();
  db.run(
    `INSERT INTO work_orders (
      id, namespace, worker_slug, title, payload_json, priority, status, external_ref, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
    id, namespace, workerSlug, title, payloadJson, priority, externalRef || null, now, now
  );

  const created = db.get('SELECT * FROM work_orders WHERE id = ?', id);
  return { created: true, deduplicated: false, order: formatOrderRow(created) };
}

export function listWorkOrders(db, { namespace = '', workerSlug = '', status = '', limit = 50 } = {}) {
  const cap = Math.max(1, Math.min(Number.parseInt(String(limit || '50'), 10) || 50, 200));
  const where = [];
  const params = [];

  if (namespace && namespace !== '*') {
    where.push('namespace = ?');
    params.push(normalizeNamespace(namespace));
  }
  if (workerSlug) {
    where.push('worker_slug = ?');
    params.push(String(workerSlug).trim().toLowerCase());
  }
  if (status && status !== 'all') {
    const parts = String(status).split(',').map((s) => s.trim()).filter((s) => VALID_ORDER_STATUSES.has(s));
    if (parts.length === 1) {
      where.push('status = ?');
      params.push(parts[0]);
    } else if (parts.length > 1) {
      where.push(`status IN (${parts.map(() => '?').join(',')})`);
      params.push(...parts);
    }
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `
    SELECT * FROM work_orders
    ${whereSql}
    ORDER BY
      CASE status
        WHEN 'waiting_operator' THEN 0
        WHEN 'in_progress' THEN 1
        WHEN 'claimed' THEN 2
        WHEN 'queued' THEN 3
        ELSE 4
      END ASC,
      priority ASC,
      created_at DESC
    LIMIT ?
  `;
  params.push(cap);
  return db.all(sql, ...params).map(formatOrderRow);
}

export function getWorkOrder(db, orderId, { namespace = '' } = {}) {
  const id = String(orderId || '').trim();
  if (!id) return null;
  const row = namespace && namespace !== '*'
    ? db.get('SELECT * FROM work_orders WHERE id = ? AND namespace = ? LIMIT 1', id, normalizeNamespace(namespace))
    : db.get('SELECT * FROM work_orders WHERE id = ? LIMIT 1', id);
  return formatOrderRow(row);
}

export function claimNextWorkOrder(db, workerSlug, claimedBy = 'orchestrator', { namespace = 'default' } = {}) {
  const slug = String(workerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(slug)) {
    throw new Error('Invalid worker_slug');
  }
  const ns = normalizeNamespace(namespace);
  const now = new Date().toISOString();
  const actor = redactText(claimedBy || 'orchestrator', 120) || 'orchestrator';

  return db.transaction(() => {
    const row = db.get(
      `UPDATE work_orders
       SET status = 'claimed', claimed_by = ?, claimed_at = ?, updated_at = ?
       WHERE id = (
         SELECT id FROM work_orders
         WHERE namespace = ? AND worker_slug = ? AND status = 'queued'
         ORDER BY priority ASC, created_at ASC
         LIMIT 1
       )
       RETURNING *`,
      actor, now, now, ns, slug
    );
    if (!row) return null;

    recordProgressUpdate(db, slug, {
      namespace: ns,
      order_id: row.id,
      phase: 'claimed',
      percent: 0,
      summary: `Claimed work order: ${row.title}`,
      author: actor,
    });
    return formatOrderRow(row);
  });
}

export function updateWorkOrder(db, workerSlug, orderId, updates = {}, { namespace = '' } = {}) {
  const slug = String(workerSlug || '').trim().toLowerCase();
  const id = String(orderId || '').trim();
  const existing = namespace && namespace !== '*'
    ? db.get('SELECT * FROM work_orders WHERE id = ? AND worker_slug = ? AND namespace = ? LIMIT 1', id, slug, normalizeNamespace(namespace))
    : db.get('SELECT * FROM work_orders WHERE id = ? AND worker_slug = ? LIMIT 1', id, slug);
  if (!existing) return null;

  const ns = existing.namespace || 'default';
  const now = new Date().toISOString();
  let nextTitle = existing.title;
  if (updates.title !== undefined) {
    const t = redactText(String(updates.title || '').trim(), 300);
    if (!t) throw new Error('Order title cannot be empty');
    nextTitle = t;
  }

  const nextPayloadJson = updates.payload !== undefined || updates.payload_json !== undefined
    ? serializeJsonField(updates.payload ?? updates.payload_json)
    : existing.payload_json;

  let nextExternalRef = existing.external_ref ?? null;
  if (updates.external_ref !== undefined || updates.externalRef !== undefined) {
    const rawRef = updates.external_ref !== undefined ? updates.external_ref : updates.externalRef;
    const cleanedRef = redactText(String(rawRef || '').trim(), 200);
    nextExternalRef = cleanedRef || null;
  }

  let nextStatus = existing.status;
  if (typeof updates.status === 'string' && updates.status.trim()) {
    const s = updates.status.trim();
    if (!VALID_ORDER_STATUSES.has(s)) {
      throw new Error(`Invalid status '${s}'`);
    }
    nextStatus = s;
  }

  let nextPriority = existing.priority;
  if (updates.priority !== undefined && updates.priority !== null && updates.priority !== '') {
    const p = Number.parseInt(String(updates.priority).replace(/^P/i, ''), 10);
    if (Number.isFinite(p)) nextPriority = Math.max(0, Math.min(3, p));
  }

  const nextSummary = updates.result_summary !== undefined
    ? redactText(updates.result_summary, 2000)
    : existing.result_summary;
  const nextResultJson = updates.result !== undefined || updates.result_json !== undefined
    ? serializeJsonField(updates.result ?? updates.result_json)
    : existing.result_json;

  let startedAt = existing.started_at || '';
  let completedAt = existing.completed_at || '';
  let claimedBy = existing.claimed_by || '';
  let claimedAt = existing.claimed_at || '';

  if (nextStatus === 'in_progress' && !startedAt) startedAt = now;
  if (TERMINAL_ORDER_STATUSES.has(nextStatus)) completedAt = now;
  if (nextStatus === 'queued') {
    claimedBy = '';
    claimedAt = '';
    startedAt = '';
    completedAt = '';
  }

  db.run(
    `UPDATE work_orders
     SET title = ?, payload_json = ?, external_ref = ?, status = ?, priority = ?,
         claimed_by = ?, claimed_at = ?, started_at = ?, completed_at = ?,
         result_summary = ?, result_json = ?, updated_at = ?
     WHERE id = ? AND worker_slug = ?`,
    nextTitle, nextPayloadJson, nextExternalRef, nextStatus, nextPriority,
    claimedBy, claimedAt, startedAt, completedAt, nextSummary, nextResultJson, now,
    id, slug
  );

  const contentEdited =
    nextTitle !== existing.title
    || nextPriority !== existing.priority
    || nextPayloadJson !== existing.payload_json
    || (nextExternalRef || '') !== (existing.external_ref || '');

  if (nextStatus !== existing.status || updates.result_summary) {
    const phaseMap = {
      queued: 'requeued',
      claimed: 'claimed',
      in_progress: 'building',
      waiting_operator: 'blocked',
      completed: 'done',
      failed: 'failed',
      cancelled: 'cancelled',
    };
    const pct = nextStatus === 'completed' ? 100 : null;
    const msg = nextSummary || `Order status changed: ${existing.status} → ${nextStatus}`;
    recordProgressUpdate(db, slug, {
      namespace: ns,
      order_id: id,
      phase: phaseMap[nextStatus] || nextStatus,
      percent: pct,
      summary: msg,
      author: updates.author || existing.claimed_by || 'orchestrator',
    });
  } else if (contentEdited) {
    recordProgressUpdate(db, slug, {
      namespace: ns,
      order_id: id,
      phase: 'updated',
      summary: `Order updated: ${nextTitle} (P${nextPriority})`,
      author: updates.author || 'operator',
    });
  }

  return formatOrderRow(db.get('SELECT * FROM work_orders WHERE id = ?', id));
}

export function recordProgressUpdate(db, workerSlug, input = {}) {
  const slug = String(workerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(slug)) {
    throw new Error('Invalid worker_slug');
  }
  const ns = normalizeNamespace(input.namespace);
  const summary = redactText(input.summary || input.message || '', 1000);
  if (!summary) {
    throw new Error('summary is required');
  }
  const orderId = String(input.order_id || input.orderId || '').trim().slice(0, 64);
  const phase = String(input.phase || 'progress').trim().toLowerCase().slice(0, 40) || 'progress';
  let percent = null;
  if (input.percent !== undefined && input.percent !== null && input.percent !== '') {
    const p = Number(input.percent);
    if (Number.isFinite(p)) percent = Math.max(0, Math.min(100, Math.round(p)));
  }
  const detailsJson = serializeJsonField(input.details ?? input.details_json ?? {}, 32768);
  const author = redactText(input.author || 'orchestrator', 64) || 'orchestrator';
  const now = new Date().toISOString();

  const row = db.get(
    `INSERT INTO progress_updates (namespace, worker_slug, order_id, phase, percent, summary, details_json, author, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
    ns, slug, orderId, phase, percent, summary, detailsJson, author, now
  );

  if (orderId) {
    db.run(
      `UPDATE work_orders
       SET status = CASE WHEN status = 'claimed' THEN 'in_progress' ELSE status END,
           started_at = CASE WHEN started_at = '' THEN ? ELSE started_at END,
           updated_at = ?
       WHERE id = ? AND worker_slug = ?`,
      now, now, orderId, slug
    );
  }

  return formatProgressRow(row);
}

export function listProgressUpdates(db, { namespace = '', workerSlug = '', orderId = '', phase = '', since = '', limit = 50 } = {}) {
  const cap = Math.max(1, Math.min(Number.parseInt(String(limit || '50'), 10) || 50, 200));
  const where = [];
  const params = [];

  if (namespace && namespace !== '*') {
    where.push('namespace = ?');
    params.push(normalizeNamespace(namespace));
  }
  if (workerSlug) {
    where.push('worker_slug = ?');
    params.push(String(workerSlug).trim().toLowerCase());
  }
  if (orderId) {
    where.push('order_id = ?');
    params.push(String(orderId).trim());
  }
  if (phase) {
    where.push('phase = ?');
    params.push(String(phase).trim().toLowerCase());
  }
  if (since) {
    const parsed = Date.parse(String(since));
    if (Number.isFinite(parsed)) {
      where.push('created_at >= ?');
      params.push(new Date(parsed).toISOString());
    }
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `SELECT * FROM progress_updates ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?`;
  params.push(cap);
  return db.all(sql, ...params).map(formatProgressRow);
}

export function getOrderbookSummary(db, { namespace = '' } = {}) {
  const useNs = Boolean(namespace && namespace !== '*');
  const ns = useNs ? normalizeNamespace(namespace) : '';
  const nsClause = useNs ? 'AND namespace = ?' : '';
  const nsWhere = useNs ? 'WHERE namespace = ?' : '';
  const nsParam = useNs ? [ns] : [];

  const countsRows = db.all(
    `SELECT worker_slug, status, COUNT(*) AS cnt
     FROM work_orders
     WHERE status IN ('queued', 'claimed', 'in_progress', 'waiting_operator') ${nsClause}
     GROUP BY worker_slug, status`,
    ...nsParam
  );

  const openRows = db.all(
    `SELECT * FROM work_orders
     WHERE status IN ('waiting_operator', 'in_progress', 'claimed', 'queued') ${nsClause}
     ORDER BY
       CASE status
         WHEN 'waiting_operator' THEN 0
         WHEN 'in_progress' THEN 1
         WHEN 'claimed' THEN 2
         ELSE 3
       END ASC,
       priority ASC,
       created_at ASC
     LIMIT 200`,
    ...nsParam
  );

  const progressRows = db.all(
    `SELECT p.* FROM progress_updates p
     INNER JOIN (
       SELECT worker_slug, MAX(id) AS max_id
       FROM progress_updates
       ${nsWhere}
       GROUP BY worker_slug
     ) latest ON p.id = latest.max_id`,
    ...nsParam
  );

  const byWorker = {};
  const ensure = (slug) => {
    if (!byWorker[slug]) {
      byWorker[slug] = { queuedCount: 0, activeCount: 0, activeOrder: null, items: [], latestProgress: null };
    }
    return byWorker[slug];
  };

  let totalQueued = 0;
  let totalActive = 0;
  for (const row of countsRows) {
    const entry = ensure(row.worker_slug);
    const cnt = Number(row.cnt || 0);
    if (row.status === 'queued') {
      entry.queuedCount += cnt;
      totalQueued += cnt;
    } else if (ACTIVE_ORDER_STATUSES.includes(row.status)) {
      entry.activeCount += cnt;
      totalActive += cnt;
    }
  }

  for (const row of openRows) {
    const entry = ensure(row.worker_slug);
    const formatted = formatOrderRow(row);
    if (ACTIVE_ORDER_STATUSES.includes(row.status) && !entry.activeOrder) {
      entry.activeOrder = formatted;
    }
    if (entry.items.length < 5) {
      entry.items.push(formatted);
    }
  }

  for (const row of progressRows) {
    const entry = ensure(row.worker_slug);
    entry.latestProgress = formatProgressRow(row);
  }

  return { byWorker, totalQueued, totalActive };
}

export function pruneExpiredOrders(db, retentionDays = RETENTION_DAYS, nowMs = Date.now()) {
  const cutoffIso = new Date(nowMs - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const prog = db.run('DELETE FROM progress_updates WHERE created_at < ?', cutoffIso);
  const ord = db.run(
    `DELETE FROM work_orders
     WHERE status IN ('completed', 'failed', 'cancelled') AND updated_at < ?`,
    cutoffIso
  );
  return {
    cutoffIso,
    deletedProgress: prog.changes,
    deletedOrders: ord.changes,
  };
}
