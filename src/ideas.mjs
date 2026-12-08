/**
 * Ideas Inbox (Suggestion Box) store for Hippocampus.
 * Supports quick capture, external_ref deduplication, routing to Work Orders or Projects,
 * and marking ideas incorporated after stand-up.
 */
import crypto from 'node:crypto';
import { VALID_SLUG_RE, normalizeNamespace, redactText } from './db.mjs';
import { createWorkOrder, recordProgressUpdate } from './orders.mjs';

export const VALID_IDEA_STATUSES = new Set(['inbox', 'routed', 'archived']);

function generateIdeaId() {
  return `idea_${crypto.randomBytes(6).toString('hex')}`;
}

export function formatIdeaRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    namespace: row.namespace || 'default',
    title: row.title,
    notes: row.notes || '',
    source: row.source || 'manual',
    tags: row.tags || '',
    external_ref: row.external_ref || null,
    status: row.status,
    routed_worker_slug: row.routed_worker_slug || '',
    routed_order_id: row.routed_order_id || '',
    routed_at: row.routed_at || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function createIdea(db, input = {}) {
  const namespace = normalizeNamespace(input.namespace);
  let rawTitle = String(input.title || input.idea || '').trim();
  let rawNotes = String(input.notes || input.body || input.details || '').trim();
  if (!rawTitle && typeof input.text === 'string' && input.text.trim()) {
    const lines = input.text.replace(/\r\n/g, '\n').trim().split('\n');
    rawTitle = lines[0].trim();
    const rest = lines.slice(1).join('\n').trim();
    if (rest && !rawNotes) rawNotes = rest;
  }
  const title = redactText(rawTitle, 240);
  if (!title) {
    throw new Error('title (or idea/text) is required');
  }
  const notes = redactText(rawNotes, 4000);
  const source = redactText(String(input.source || 'manual').trim(), 80) || 'manual';
  const rawTags = Array.isArray(input.tags) ? input.tags.join(', ') : String(input.tags || '');
  const tags = redactText(rawTags.trim(), 200);
  const externalRef = String(input.external_ref || input.externalRef || '').trim().slice(0, 160);
  const now = new Date().toISOString();

  if (externalRef) {
    const existing = db.get(
      'SELECT * FROM ideas WHERE namespace = ? AND external_ref = ? LIMIT 1',
      namespace, externalRef
    );
    if (existing) {
      return { created: false, deduplicated: true, idea: formatIdeaRow(existing) };
    }
  }

  const id = generateIdeaId();
  db.run(
    `INSERT INTO ideas (
      id, namespace, title, notes, source, tags, external_ref, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'inbox', ?, ?)`,
    id, namespace, title, notes, source, tags, externalRef || null, now, now
  );

  return {
    created: true,
    deduplicated: false,
    idea: formatIdeaRow(db.get('SELECT * FROM ideas WHERE id = ?', id)),
  };
}

export function getIdea(db, ideaId, { namespace = '' } = {}) {
  const id = String(ideaId || '').trim();
  if (!id) return null;
  const row = namespace && namespace !== '*'
    ? db.get('SELECT * FROM ideas WHERE id = ? AND namespace = ? LIMIT 1', id, normalizeNamespace(namespace))
    : db.get('SELECT * FROM ideas WHERE id = ? LIMIT 1', id);
  return formatIdeaRow(row);
}

export function listIdeas(db, { namespace = '', status = 'inbox', limit = 100 } = {}) {
  const lim = Math.min(Math.max(Number.parseInt(String(limit || '100'), 10) || 100, 1), 200);
  const where = [];
  const binds = [];
  const useNs = Boolean(namespace && namespace !== '*');
  const ns = useNs ? normalizeNamespace(namespace) : '';

  if (useNs) {
    where.push('namespace = ?');
    binds.push(ns);
  }
  if (status && status !== 'all') {
    const parts = String(status).split(',').map((s) => s.trim()).filter((s) => VALID_IDEA_STATUSES.has(s));
    if (parts.length === 1) {
      where.push('status = ?');
      binds.push(parts[0]);
    } else if (parts.length > 1) {
      where.push(`status IN (${parts.map(() => '?').join(', ')})`);
      binds.push(...parts);
    }
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.all(
    `SELECT * FROM ideas ${whereSql}
     ORDER BY CASE WHEN status = 'inbox' THEN 0 WHEN status = 'routed' THEN 1 ELSE 2 END, created_at DESC
     LIMIT ?`,
    ...binds, lim
  );
  const countRows = useNs
    ? db.all('SELECT status, COUNT(*) AS cnt FROM ideas WHERE namespace = ? GROUP BY status', ns)
    : db.all('SELECT status, COUNT(*) AS cnt FROM ideas GROUP BY status');

  const counts = { inbox: 0, routed: 0, archived: 0, total: 0 };
  for (const r of countRows) {
    const c = Number(r.cnt || 0);
    if (r.status in counts) counts[r.status] = c;
    counts.total += c;
  }

  return {
    ideas: rows.map(formatIdeaRow),
    counts,
  };
}

export function getIdeasInboxCount(db, { namespace = '' } = {}) {
  const useNs = Boolean(namespace && namespace !== '*');
  const row = useNs
    ? db.get("SELECT COUNT(*) AS cnt FROM ideas WHERE namespace = ? AND status = 'inbox'", normalizeNamespace(namespace))
    : db.get("SELECT COUNT(*) AS cnt FROM ideas WHERE status = 'inbox'");
  return Number(row?.cnt || 0);
}

export function updateIdea(db, ideaId, updates = {}, { namespace = '' } = {}) {
  const id = String(ideaId || '').trim();
  const existing = namespace && namespace !== '*'
    ? db.get('SELECT * FROM ideas WHERE id = ? AND namespace = ? LIMIT 1', id, normalizeNamespace(namespace))
    : db.get('SELECT * FROM ideas WHERE id = ? LIMIT 1', id);
  if (!existing) return null;

  let nextStatus = existing.status;
  if (typeof updates.status === 'string' && updates.status.trim()) {
    const s = updates.status.trim();
    if (!VALID_IDEA_STATUSES.has(s)) {
      throw new Error(`Invalid idea status '${s}'`);
    }
    nextStatus = s;
  }
  const nextTitle = updates.title !== undefined
    ? redactText(String(updates.title || '').trim(), 240)
    : existing.title;
  if (!nextTitle) throw new Error('Idea title cannot be empty');
  const nextNotes = updates.notes !== undefined
    ? redactText(String(updates.notes || '').trim(), 4000)
    : existing.notes;
  const nextTags = updates.tags !== undefined
    ? redactText(Array.isArray(updates.tags) ? updates.tags.join(', ') : String(updates.tags || '').trim(), 200)
    : existing.tags;

  const now = new Date().toISOString();
  db.run(
    `UPDATE ideas SET title = ?, notes = ?, tags = ?, status = ?, updated_at = ? WHERE id = ?`,
    nextTitle, nextNotes, nextTags, nextStatus, now, existing.id
  );
  return formatIdeaRow(db.get('SELECT * FROM ideas WHERE id = ?', existing.id));
}

export function routeIdeaToWorkOrder(db, ideaId, { workerSlug = '', priority = 2, title = '', notes = '', author = 'operator', namespace = '' } = {}) {
  const id = String(ideaId || '').trim();
  const existing = namespace && namespace !== '*'
    ? db.get('SELECT * FROM ideas WHERE id = ? AND namespace = ? LIMIT 1', id, normalizeNamespace(namespace))
    : db.get('SELECT * FROM ideas WHERE id = ? LIMIT 1', id);
  if (!existing) return null;

  const targetSlug = String(workerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(targetSlug)) {
    throw new Error('Invalid worker_slug (must be lowercase alphanumeric with hyphens)');
  }

  const finalTitle = redactText(String(title || '').trim() || existing.title, 240);
  const finalNotes = notes !== undefined && String(notes).trim() !== ''
    ? redactText(String(notes).trim(), 4000)
    : (existing.notes || '');

  const payload = {
    idea_id: existing.id,
    source: existing.source || 'manual',
  };
  if (existing.tags) payload.tags = existing.tags;
  if (finalNotes) payload.notes = finalNotes;

  return db.transaction(() => {
    const orderRes = createWorkOrder(db, {
      namespace: existing.namespace || 'default',
      worker_slug: targetSlug,
      title: finalTitle,
      priority,
      external_ref: `idea:${existing.id}`,
      payload,
    });

    if (orderRes.created && orderRes.order) {
      recordProgressUpdate(db, targetSlug, {
        namespace: existing.namespace || 'default',
        order_id: orderRes.order.id,
        phase: 'queued',
        summary: `Routed idea ${existing.id}: ${finalTitle}`,
        author: String(author || 'operator').slice(0, 80),
      });
    }

    const now = new Date().toISOString();
    db.run(
      `UPDATE ideas
       SET status = 'routed', title = ?, notes = ?, routed_worker_slug = ?, routed_order_id = ?, routed_at = ?, updated_at = ?
       WHERE id = ?`,
      finalTitle, finalNotes, targetSlug, orderRes.order.id, now, now, existing.id
    );

    return {
      idea: formatIdeaRow(db.get('SELECT * FROM ideas WHERE id = ?', existing.id)),
      order: orderRes.order,
      deduplicated: orderRes.deduplicated,
    };
  });
}

export function routeIdeaToNewProject(db, ideaId, { projectSlug = '', title = '', notes = '', refId = '', namespace = '' } = {}) {
  const id = String(ideaId || '').trim();
  const existing = namespace && namespace !== '*'
    ? db.get('SELECT * FROM ideas WHERE id = ? AND namespace = ? LIMIT 1', id, normalizeNamespace(namespace))
    : db.get('SELECT * FROM ideas WHERE id = ? LIMIT 1', id);
  if (!existing) return null;

  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanProject)) {
    throw new Error('Invalid project_slug (must be lowercase alphanumeric with hyphens)');
  }

  const finalTitle = redactText(String(title || '').trim() || existing.title, 240);
  const finalNotes = notes !== undefined && String(notes).trim() !== ''
    ? redactText(String(notes).trim(), 4000)
    : (existing.notes || '');
  const now = new Date().toISOString();

  db.run(
    `UPDATE ideas
     SET status = 'routed', title = ?, notes = ?, routed_worker_slug = ?, routed_order_id = ?, routed_at = ?, updated_at = ?
     WHERE id = ?`,
    finalTitle, finalNotes, `project:${cleanProject}`, String(refId || cleanProject).slice(0, 80), now, now, existing.id
  );
  return formatIdeaRow(db.get('SELECT * FROM ideas WHERE id = ?', existing.id));
}

export function markIdeasIncorporatedForProject(db, projectSlug, refId, { namespace = '' } = {}) {
  const clean = String(projectSlug || '').trim().toLowerCase();
  const cleanRef = String(refId || '').trim().slice(0, 80);
  if (!clean || !cleanRef) return 0;
  const now = new Date().toISOString();
  const useNs = Boolean(namespace && namespace !== '*');
  const res = useNs
    ? db.run(
      `UPDATE ideas
       SET routed_order_id = ?, updated_at = ?
       WHERE namespace = ? AND routed_worker_slug = ? AND status = 'routed' AND (routed_order_id = '' OR routed_order_id = 'standup')`,
      cleanRef, now, normalizeNamespace(namespace), `project:${clean}`
    )
    : db.run(
      `UPDATE ideas
       SET routed_order_id = ?, updated_at = ?
       WHERE routed_worker_slug = ? AND status = 'routed' AND (routed_order_id = '' OR routed_order_id = 'standup')`,
      cleanRef, now, `project:${clean}`
    );
  return res.changes;
}
