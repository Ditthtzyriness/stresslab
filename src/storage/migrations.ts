export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    sql: `
CREATE TABLE IF NOT EXISTS environments (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  variables_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collections (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collection_nodes (
  id TEXT PRIMARY KEY,
  collection_name TEXT NOT NULL COLLATE NOCASE,
  parent_id TEXT REFERENCES collection_nodes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('folder', 'request')),
  sort_order INTEGER NOT NULL DEFAULT 0,
  spec_json TEXT,
  FOREIGN KEY (collection_name) REFERENCES collections(name) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_collection_nodes_parent ON collection_nodes(collection_name, parent_id, sort_order);

CREATE TABLE IF NOT EXISTS scenarios (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  mode TEXT NOT NULL,
  source_path TEXT,
  spec_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS test_runs (
  id TEXT PRIMARY KEY,
  scenario_name TEXT NOT NULL,
  mode TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  duration_ms REAL NOT NULL,
  total_requests INTEGER NOT NULL,
  success_count INTEGER NOT NULL,
  failed_count INTEGER NOT NULL,
  achieved_rps REAL NOT NULL,
  p95_ms REAL,
  report_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_test_runs_started ON test_runs(started_at DESC);

CREATE TABLE IF NOT EXISTS http_history (
  id TEXT PRIMARY KEY,
  method TEXT NOT NULL,
  url TEXT NOT NULL,
  status INTEGER,
  duration_ms REAL,
  ok INTEGER NOT NULL,
  error_kind TEXT,
  request_preview_json TEXT NOT NULL,
  response_preview_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_http_history_created ON http_history(created_at DESC);

CREATE TABLE IF NOT EXISTS preferences (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
];
