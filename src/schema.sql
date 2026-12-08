-- Hippocampus SQLite Schema (WAL + FTS5)
-- Standalone hub for Work Orders, Progress Updates, Ideas, and Context/News Entries.

CREATE TABLE IF NOT EXISTS work_orders (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL DEFAULT 'default',
  worker_slug TEXT NOT NULL,
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 3),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'claimed', 'in_progress', 'waiting_operator', 'completed', 'failed', 'cancelled')),
  external_ref TEXT,
  claimed_by TEXT NOT NULL DEFAULT '',
  claimed_at TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL DEFAULT '',
  completed_at TEXT NOT NULL DEFAULT '',
  result_summary TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_work_orders_external_ref
  ON work_orders(namespace, worker_slug, external_ref)
  WHERE external_ref IS NOT NULL AND external_ref != '';

CREATE INDEX IF NOT EXISTS idx_work_orders_queue
  ON work_orders(namespace, worker_slug, status, priority ASC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_work_orders_updated
  ON work_orders(namespace, updated_at DESC);

CREATE TABLE IF NOT EXISTS progress_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  namespace TEXT NOT NULL DEFAULT 'default',
  worker_slug TEXT NOT NULL,
  order_id TEXT NOT NULL DEFAULT '',
  phase TEXT NOT NULL DEFAULT 'progress',
  percent INTEGER,
  summary TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  author TEXT NOT NULL DEFAULT 'orchestrator',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_progress_worker_time
  ON progress_updates(namespace, worker_slug, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_progress_order_time
  ON progress_updates(namespace, order_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_progress_time
  ON progress_updates(namespace, created_at DESC);

CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL DEFAULT 'default',
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  tags TEXT NOT NULL DEFAULT '',
  external_ref TEXT,
  status TEXT NOT NULL DEFAULT 'inbox' CHECK (status IN ('inbox', 'routed', 'archived')),
  routed_worker_slug TEXT NOT NULL DEFAULT '',
  routed_order_id TEXT NOT NULL DEFAULT '',
  routed_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ideas_external_ref
  ON ideas(namespace, external_ref)
  WHERE external_ref IS NOT NULL AND external_ref != '';

CREATE INDEX IF NOT EXISTS idx_ideas_status_time
  ON ideas(namespace, status, created_at DESC);

-- Generalized Context / News / Signal / Reference Hub
CREATE TABLE IF NOT EXISTS entries (
  rowid_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  namespace TEXT NOT NULL DEFAULT 'default',
  kind TEXT NOT NULL DEFAULT 'context',
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  tags TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  external_ref TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pinned', 'archived')),
  expires_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_external_ref
  ON entries(namespace, kind, external_ref)
  WHERE external_ref IS NOT NULL AND external_ref != '';

CREATE INDEX IF NOT EXISTS idx_entries_ns_kind_time
  ON entries(namespace, kind, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_entries_expires
  ON entries(expires_at)
  WHERE expires_at != '';

CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
  title,
  body,
  tags,
  source,
  kind,
  namespace,
  content='entries',
  content_rowid='rowid_seq',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_entries_ai AFTER INSERT ON entries BEGIN
  INSERT INTO entries_fts(rowid, title, body, tags, source, kind, namespace)
  VALUES (new.rowid_seq, new.title, new.body, new.tags, new.source, new.kind, new.namespace);
END;

CREATE TRIGGER IF NOT EXISTS trg_entries_ad AFTER DELETE ON entries BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, title, body, tags, source, kind, namespace)
  VALUES ('delete', old.rowid_seq, old.title, old.body, old.tags, old.source, old.kind, old.namespace);
END;

CREATE TRIGGER IF NOT EXISTS trg_entries_au AFTER UPDATE ON entries BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, title, body, tags, source, kind, namespace)
  VALUES ('delete', old.rowid_seq, old.title, old.body, old.tags, old.source, old.kind, old.namespace);
  INSERT INTO entries_fts(rowid, title, body, tags, source, kind, namespace)
  VALUES (new.rowid_seq, new.title, new.body, new.tags, new.source, new.kind, new.namespace);
END;
