/**
 * Generalized Context, News, Signal & Reference Store (`entries` + SQLite FTS5) for Hippocampus.
 *
 * Enables any agent, scraper, webhook, or human to post and retrieve structured context,
 * news items, notes, briefs, or signals with full-text search, tags, namespaces, TTLs,
 * and external_ref idempotency/upsert.
 */
import crypto from 'node:crypto';
import {
  normalizeNamespace,
  redactText,
  safeParseJson,
  serializeJsonField,
} from './db.mjs';

export const VALID_ENTRY_STATUSES = new Set(['active', 'pinned', 'archived']);
const VALID_KIND_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;

function generateEntryId() {
  return `ent_${crypto.randomBytes(6).toString('hex')}`;
}

function normalizeKind(raw = '') {
  const clean = String(raw || '').trim().toLowerCase() || 'context';
  if (!VALID_KIND_RE.test(clean)) {
    throw new Error('Invalid kind (must match ^[a-z0-9][a-z0-9._-]{0,39}$)');
  }
  return clean;
}

function normalizeUrl(raw = '') {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (!/^https?:\/\//i.test(clean)) {
    throw new Error('url must start with http:// or https://');
  }
  return clean.slice(0, 1000);
}

function normalizeExpiresAt(input = {}) {
  if (input.expires_at || input.expiresAt) {
    const ms = Date.parse(String(input.expires_at || input.expiresAt));
    if (!Number.isFinite(ms)) throw new Error('Invalid expires_at timestamp');
    return new Date(ms).toISOString();
  }
  if (input.ttl_hours !== undefined && input.ttl_hours !== null && input.ttl_hours !== '') {
    const hrs = Number(input.ttl_hours);
    if (!Number.isFinite(hrs) || hrs <= 0) throw new Error('ttl_hours must be a positive number');
    return new Date(Date.now() + hrs * 3600 * 1000).toISOString();
  }
  if (input.ttl_days !== undefined && input.ttl_days !== null && input.ttl_days !== '') {
    const days = Number(input.ttl_days);
    if (!Number.isFinite(days) || days <= 0) throw new Error('ttl_days must be a positive number');
    return new Date(Date.now() + days * 86400 * 1000).toISOString();
  }
  return '';
}

function sanitizeFtsQuery(raw = '') {
  const cleaned = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  // Allow explicit quoted phrases or simple tokens; escape bare punctuation that breaks FTS5 syntax
  const tokens = cleaned.match(/"[^"]+"|\S+/g) || [];
  const safe = tokens
    .map((tok) => {
      if (tok.startsWith('"') && tok.endsWith('"') && tok.length > 2) return tok;
      if (tok === 'AND' || tok === 'OR' || tok === 'NOT') return tok;
      const stripped = tok.replace(/[^A-Za-z0-9_*.-]/g, '');
      if (!stripped) return '';
      if (stripped.includes('-') || stripped.includes('.')) return `"${stripped.replace(/"/g, '')}"`;
      return stripped;
    })
    .filter(Boolean);
  return safe.join(' ');
}

export function formatEntryRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    namespace: row.namespace || 'default',
    kind: row.kind || 'context',
    title: row.title,
    body: row.body || '',
    url: row.url || '',
    source: row.source || 'manual',
    tags: row.tags ? String(row.tags).split(',').map((t) => t.trim()).filter(Boolean) : [],
    tags_text: row.tags || '',
    metadata: safeParseJson(row.metadata_json, {}),
    external_ref: row.external_ref || null,
    status: row.status || 'active',
    expires_at: row.expires_at || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function createOrUpsertEntry(db, input = {}) {
  const namespace = normalizeNamespace(input.namespace);
  const kind = normalizeKind(input.kind || input.type);
  let rawTitle = String(input.title || input.headline || '').trim();
  let rawBody = String(input.body || input.content || input.summary || input.notes || '').trim();
  if (!rawTitle && typeof input.text === 'string' && input.text.trim()) {
    const lines = input.text.replace(/\r\n/g, '\n').trim().split('\n');
    rawTitle = lines[0].trim();
    const rest = lines.slice(1).join('\n').trim();
    if (rest && !rawBody) rawBody = rest;
  }
  const title = redactText(rawTitle, 300);
  if (!title) {
    throw new Error('title (or headline/text) is required');
  }
  const body = redactText(rawBody, 64000);
  const url = normalizeUrl(input.url || input.link || '');
  const source = redactText(String(input.source || 'manual').trim(), 120) || 'manual';
  const rawTags = Array.isArray(input.tags) ? input.tags.join(', ') : String(input.tags || '');
  const tags = redactText(rawTags.trim(), 400);
  const metadataJson = serializeJsonField(input.metadata ?? input.metadata_json ?? {}, 65536);
  const externalRef = String(input.external_ref || input.externalRef || '').trim().slice(0, 200);
  const rawStatus = String(input.status || 'active').trim().toLowerCase();
  const status = VALID_ENTRY_STATUSES.has(rawStatus) ? rawStatus : 'active';
  const expiresAt = normalizeExpiresAt(input);
  const upsert = Boolean(input.upsert);
  const now = new Date().toISOString();

  if (externalRef) {
    const existing = db.get(
      'SELECT * FROM entries WHERE namespace = ? AND kind = ? AND external_ref = ? LIMIT 1',
      namespace, kind, externalRef
    );
    if (existing) {
      if (!upsert) {
        return { created: false, updated: false, deduplicated: true, entry: formatEntryRow(existing) };
      }
      db.run(
        `UPDATE entries
         SET title = ?, body = ?, url = ?, source = ?, tags = ?, metadata_json = ?, status = ?, expires_at = ?, updated_at = ?
         WHERE id = ?`,
        title, body, url, source, tags, metadataJson, status, expiresAt, now, existing.id
      );
      return {
        created: false,
        updated: true,
        deduplicated: false,
        entry: formatEntryRow(db.get('SELECT * FROM entries WHERE id = ?', existing.id)),
      };
    }
  }

  const id = generateEntryId();
  db.run(
    `INSERT INTO entries (
      id, namespace, kind, title, body, url, source, tags, metadata_json, external_ref, status, expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, namespace, kind, title, body, url, source, tags, metadataJson, externalRef || null, status, expiresAt, now, now
  );

  return {
    created: true,
    updated: false,
    deduplicated: false,
    entry: formatEntryRow(db.get('SELECT * FROM entries WHERE id = ?', id)),
  };
}

export function bulkIngestEntries(db, items = [], defaults = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('items array must be non-empty');
  }
  if (items.length > 200) {
    throw new Error('Maximum 200 entries per bulk ingest call');
  }
  return db.transaction(() => {
    const results = [];
    let created = 0;
    let updated = 0;
    let deduplicated = 0;
    for (const item of items) {
      const merged = { ...defaults, ...(item || {}) };
      const res = createOrUpsertEntry(db, merged);
      if (res.created) created += 1;
      else if (res.updated) updated += 1;
      else if (res.deduplicated) deduplicated += 1;
      results.push(res.entry);
    }
    return { count: results.length, created, updated, deduplicated, entries: results };
  });
}

export function getEntry(db, entryId, { namespace = '' } = {}) {
  const id = String(entryId || '').trim();
  if (!id) return null;
  const row = namespace && namespace !== '*'
    ? db.get('SELECT * FROM entries WHERE id = ? AND namespace = ? LIMIT 1', id, normalizeNamespace(namespace))
    : db.get('SELECT * FROM entries WHERE id = ? LIMIT 1', id);
  return formatEntryRow(row);
}

export function searchEntries(
  db,
  {
    namespace = '',
    kind = '',
    tag = '',
    source = '',
    status = 'active,pinned',
    since = '',
    q = '',
    includeExpired = false,
    limit = 50,
  } = {}
) {
  const cap = Math.max(1, Math.min(Number.parseInt(String(limit || '50'), 10) || 50, 200));
  const where = [];
  const params = [];

  if (namespace && namespace !== '*') {
    where.push('e.namespace = ?');
    params.push(normalizeNamespace(namespace));
  }
  if (kind && kind !== 'all') {
    const kinds = String(kind).split(',').map((k) => k.trim().toLowerCase()).filter((k) => VALID_KIND_RE.test(k));
    if (kinds.length === 1) {
      where.push('e.kind = ?');
      params.push(kinds[0]);
    } else if (kinds.length > 1) {
      where.push(`e.kind IN (${kinds.map(() => '?').join(',')})`);
      params.push(...kinds);
    }
  }
  if (status && status !== 'all') {
    const statuses = String(status).split(',').map((s) => s.trim().toLowerCase()).filter((s) => VALID_ENTRY_STATUSES.has(s));
    if (statuses.length === 1) {
      where.push('e.status = ?');
      params.push(statuses[0]);
    } else if (statuses.length > 1) {
      where.push(`e.status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
  }
  if (source) {
    where.push('LOWER(e.source) = LOWER(?)');
    params.push(String(source).trim());
  }
  if (tag) {
    const cleanTag = String(tag).trim().toLowerCase();
    where.push("LOWER(',' || REPLACE(e.tags, ' ', '') || ',') LIKE ?");
    params.push(`%,${cleanTag.replace(/\s+/g, '')},%`);
  }
  if (since) {
    const ms = Date.parse(String(since));
    if (Number.isFinite(ms)) {
      where.push('e.created_at >= ?');
      params.push(new Date(ms).toISOString());
    }
  }
  if (!includeExpired) {
    where.push("(e.expires_at = '' OR e.expires_at > ?)");
    params.push(new Date().toISOString());
  }

  const fts = sanitizeFtsQuery(q);
  if (fts) {
    where.push('entries_fts MATCH ?');
    params.push(fts);
    const sql = `
      SELECT e.*
      FROM entries e
      JOIN entries_fts ON entries_fts.rowid = e.rowid_seq
      WHERE ${where.join(' AND ')}
      ORDER BY CASE WHEN e.status = 'pinned' THEN 0 ELSE 1 END ASC, bm25(entries_fts) ASC, e.created_at DESC
      LIMIT ?
    `;
    params.push(cap);
    try {
      return db.all(sql, ...params).map(formatEntryRow);
    } catch {
      // Fallback to LIKE if unusual punctuation slipped past FTS5 parser
      where.pop();
      params.pop();
      params.pop();
      where.push('(LOWER(e.title) LIKE ? OR LOWER(e.body) LIKE ? OR LOWER(e.tags) LIKE ?)');
      const like = `%${String(q || '').trim().toLowerCase()}%`;
      params.push(like, like, like, cap);
      const fbSql = `
        SELECT e.* FROM entries e
        WHERE ${where.join(' AND ')}
        ORDER BY CASE WHEN e.status = 'pinned' THEN 0 ELSE 1 END ASC, e.created_at DESC
        LIMIT ?
      `;
      return db.all(fbSql, ...params).map(formatEntryRow);
    }
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `
    SELECT e.* FROM entries e
    ${whereSql}
    ORDER BY CASE WHEN e.status = 'pinned' THEN 0 ELSE 1 END ASC, e.created_at DESC, e.rowid_seq DESC
    LIMIT ?
  `;
  params.push(cap);
  return db.all(sql, ...params).map(formatEntryRow);
}

export function updateEntry(db, entryId, updates = {}, { namespace = '' } = {}) {
  const id = String(entryId || '').trim();
  const existing = namespace && namespace !== '*'
    ? db.get('SELECT * FROM entries WHERE id = ? AND namespace = ? LIMIT 1', id, normalizeNamespace(namespace))
    : db.get('SELECT * FROM entries WHERE id = ? LIMIT 1', id);
  if (!existing) return null;

  const nextKind = updates.kind !== undefined ? normalizeKind(updates.kind) : existing.kind;
  const nextTitle = updates.title !== undefined ? redactText(String(updates.title || '').trim(), 300) : existing.title;
  if (!nextTitle) throw new Error('Entry title cannot be empty');
  const nextBody = updates.body !== undefined ? redactText(String(updates.body || ''), 64000) : existing.body;
  const nextUrl = updates.url !== undefined ? normalizeUrl(updates.url) : existing.url;
  const nextSource = updates.source !== undefined ? (redactText(String(updates.source || '').trim(), 120) || 'manual') : existing.source;
  const nextTags = updates.tags !== undefined
    ? redactText(Array.isArray(updates.tags) ? updates.tags.join(', ') : String(updates.tags || '').trim(), 400)
    : existing.tags;
  const nextMeta = updates.metadata !== undefined || updates.metadata_json !== undefined
    ? serializeJsonField(updates.metadata ?? updates.metadata_json, 65536)
    : existing.metadata_json;
  let nextStatus = existing.status;
  if (updates.status !== undefined) {
    const s = String(updates.status || '').trim().toLowerCase();
    if (!VALID_ENTRY_STATUSES.has(s)) throw new Error(`Invalid entry status '${s}'`);
    nextStatus = s;
  }
  const nextExpires = (updates.expires_at !== undefined || updates.expiresAt !== undefined || updates.ttl_hours !== undefined || updates.ttl_days !== undefined)
    ? normalizeExpiresAt(updates)
    : existing.expires_at;
  const now = new Date().toISOString();

  db.run(
    `UPDATE entries
     SET kind = ?, title = ?, body = ?, url = ?, source = ?, tags = ?, metadata_json = ?, status = ?, expires_at = ?, updated_at = ?
     WHERE id = ?`,
    nextKind, nextTitle, nextBody, nextUrl, nextSource, nextTags, nextMeta, nextStatus, nextExpires, now, existing.id
  );
  return formatEntryRow(db.get('SELECT * FROM entries WHERE id = ?', existing.id));
}

export function deleteEntry(db, entryId, { namespace = '' } = {}) {
  const id = String(entryId || '').trim();
  const res = namespace && namespace !== '*'
    ? db.run('DELETE FROM entries WHERE id = ? AND namespace = ?', id, normalizeNamespace(namespace))
    : db.run('DELETE FROM entries WHERE id = ?', id);
  return res.changes > 0;
}

export function getEntriesSummary(db, { namespace = '' } = {}) {
  const useNs = Boolean(namespace && namespace !== '*');
  const now = new Date().toISOString();
  const rows = useNs
    ? db.all(
      `SELECT kind, COUNT(*) AS cnt FROM entries
       WHERE namespace = ? AND status IN ('active', 'pinned') AND (expires_at = '' OR expires_at > ?)
       GROUP BY kind`,
      normalizeNamespace(namespace), now
    )
    : db.all(
      `SELECT kind, COUNT(*) AS cnt FROM entries
       WHERE status IN ('active', 'pinned') AND (expires_at = '' OR expires_at > ?)
       GROUP BY kind`,
      now
    );

  const byKind = {};
  let total = 0;
  for (const r of rows) {
    const c = Number(r.cnt || 0);
    byKind[r.kind] = c;
    total += c;
  }
  return { total, byKind };
}

export function pruneExpiredEntries(db, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  const res = db.run("DELETE FROM entries WHERE expires_at != '' AND expires_at <= ?", nowIso);
  return { deletedEntries: res.changes };
}
