/**
 * SQLite Database Wrapper for Hippocampus (Node 22 built-in node:sqlite).
 * Enables WAL mode, busy_timeout, foreign keys, and FTS5 schema initialization.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

export const RETENTION_DAYS = 60;
export const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const VALID_NAMESPACE_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export function normalizeNamespace(raw = '') {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean) return 'default';
  if (!VALID_NAMESPACE_RE.test(clean)) {
    throw new Error('Invalid namespace (must match ^[a-z0-9][a-z0-9._-]{0,62}$)');
  }
  return clean;
}

export function redactText(text = '', maxChars = 1000) {
  let clean = String(text || '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .replace(/\b(github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+|sk-ant-[A-Za-z0-9_-]+|cfast_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
  if (clean.length > maxChars) {
    clean = `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  return clean;
}

export function safeParseJson(raw, fallback = {}) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function serializeJsonField(val, maxBytes = 65536) {
  if (val === undefined || val === null || val === '') return '{}';
  let str;
  if (typeof val === 'string') {
    try {
      str = JSON.stringify(JSON.parse(val));
    } catch {
      str = JSON.stringify({ raw: val });
    }
  } else {
    str = JSON.stringify(val);
  }
  if (str.length > maxBytes) {
    throw new Error(`JSON field exceeds maximum size (${maxBytes} bytes)`);
  }
  return str;
}

export function openDatabase(dbPath = ':memory:') {
  const resolved = dbPath === ':memory:' ? ':memory:' : path.resolve(dbPath);
  if (resolved !== ':memory:') {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }
  const sqlite = new DatabaseSync(resolved);
  sqlite.exec('PRAGMA journal_mode = WAL;');
  sqlite.exec('PRAGMA synchronous = NORMAL;');
  sqlite.exec('PRAGMA busy_timeout = 5000;');
  sqlite.exec('PRAGMA temp_store = MEMORY;');
  sqlite.exec(SCHEMA_SQL);

  return {
    path: resolved,
    sqlite,
    get(sql, ...params) {
      return sqlite.prepare(sql).get(...params) ?? null;
    },
    all(sql, ...params) {
      return sqlite.prepare(sql).all(...params);
    },
    run(sql, ...params) {
      const info = sqlite.prepare(sql).run(...params);
      return { changes: Number(info.changes || 0), lastInsertRowid: info.lastInsertRowid };
    },
    transaction(fn) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const res = fn();
        sqlite.exec('COMMIT');
        return res;
      } catch (err) {
        try { sqlite.exec('ROLLBACK'); } catch {}
        throw err;
      }
    },
    close() {
      sqlite.close();
    },
  };
}
