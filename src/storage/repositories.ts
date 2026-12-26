import { randomUUID } from 'node:crypto';
import type {
  CollectionDetail,
  CollectionItem,
  CollectionStore,
  CollectionSummary,
  EnvironmentRecord,
  EnvironmentStore,
  EnvironmentVariable,
  HttpHistoryRow,
  HttpHistoryStore,
  RunStore,
  RunSummaryRow,
  RequestTemplate,
  ScenarioRecord,
  ScenarioStore,
} from './ports.js';
import type { SqliteDatabase } from './database.js';
import type { LoadRunReport } from '../reporting/model.js';
import { AppError } from '../core/errors.js';

function nowIso(): string {
  return new Date().toISOString();
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class SqliteEnvironmentRepository implements EnvironmentStore {
  constructor(private readonly db: SqliteDatabase) {}

  list(): EnvironmentRecord[] {
    const rows = this.db.queryAll<{
      name: string;
      variables_json: string;
      created_at: string;
      updated_at: string;
    }>('SELECT name, variables_json, created_at, updated_at FROM environments ORDER BY name ASC');
    return rows.map((r) => ({
      name: r.name,
      variables: parseJson(r.variables_json, {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  get(name: string): EnvironmentRecord | null {
    const row = this.db.queryOne<{
      name: string;
      variables_json: string;
      created_at: string;
      updated_at: string;
    }>('SELECT name, variables_json, created_at, updated_at FROM environments WHERE name = ?', [name]);
    if (!row) return null;
    return {
      name: row.name,
      variables: parseJson(row.variables_json, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  upsert(name: string, variables: Record<string, EnvironmentVariable>): EnvironmentRecord {
    if (!name.trim()) throw new AppError('VALIDATION_ERROR', 'Environment name cannot be empty.');
    const existing = this.get(name);
    const ts = nowIso();
    const createdAt = existing?.createdAt ?? ts;
    this.db.run(
      `INSERT INTO environments (name, variables_json, created_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET variables_json = excluded.variables_json, updated_at = excluded.updated_at`,
      [existing?.name ?? name.trim(), JSON.stringify(variables), createdAt, ts],
    );
    return { name: existing?.name ?? name.trim(), variables, createdAt, updatedAt: ts };
  }

  delete(name: string): boolean {
    return this.db.run('DELETE FROM environments WHERE name = ?', [name]).changes > 0;
  }
}

export class SqliteCollectionRepository implements CollectionStore {
  constructor(private readonly db: SqliteDatabase) {}

  list(): CollectionSummary[] {
    const rows = this.db.queryAll<{ name: string; description: string; updated_at: string }>(
      'SELECT name, description, updated_at FROM collections ORDER BY name ASC',
    );
    return rows.map((row) => {
      const detail = this.get(row.name)!;
      let folderCount = 0;
      let requestCount = 0;
      const walk = (items: CollectionItem[]): void => {
        for (const item of items) {
          if (item.kind === 'folder') {
            folderCount += 1;
            walk(item.children ?? []);
          } else {
            requestCount += 1;
          }
        }
      };
      walk(detail.items);
      return {
        name: detail.name,
        description: detail.description,
        itemCount: folderCount + requestCount,
        folderCount,
        requestCount,
        updatedAt: detail.updatedAt,
      };
    });
  }

  get(name: string): CollectionDetail | null {
    const row = this.db.queryOne<{ name: string; description: string; updated_at: string }>(
      'SELECT name, description, updated_at FROM collections WHERE name = ?',
      [name],
    );
    if (!row) return null;
    const nodes = this.db.queryAll<{
      id: string;
      parent_id: string | null;
      name: string;
      kind: 'folder' | 'request';
      spec_json: string | null;
      sort_order: number;
    }>(
      'SELECT id, parent_id, name, kind, spec_json, sort_order FROM collection_nodes WHERE collection_name = ? ORDER BY sort_order ASC, rowid ASC',
      [row.name],
    );

    const buildChildren = (parentId: string | null): CollectionItem[] => {
      return nodes
        .filter((n) => n.parent_id === parentId)
        .map((n) => {
          if (n.kind === 'folder') {
            return { id: n.id, name: n.name, kind: 'folder' as const, children: buildChildren(n.id) };
          }
          return {
            id: n.id,
            name: n.name,
            kind: 'request' as const,
            request: parseJson<Omit<RequestTemplate, 'name'>>(n.spec_json, { method: 'GET', url: '' }),
          };
        });
    };

    return {
      name: row.name,
      description: row.description,
      items: buildChildren(null),
      updatedAt: row.updated_at,
    };
  }

  create(name: string, description: string, items: CollectionItem[] = []): CollectionDetail {
    if (!name.trim()) throw new AppError('VALIDATION_ERROR', 'Collection name cannot be empty.');
    if (this.get(name)) throw new AppError('VALIDATION_ERROR', `Collection "${name}" already exists.`);
    const detail: CollectionDetail = {
      name: name.trim(),
      description,
      items,
      updatedAt: nowIso(),
    };
    this.persistNew(detail);
    return detail;
  }

  save(detail: CollectionDetail): void {
    if (!this.get(detail.name)) {
      this.persistNew(detail);
      return;
    }
    const ts = nowIso();
    this.db.transaction(() => {
      this.db.run('DELETE FROM collection_nodes WHERE collection_name = ?', [detail.name]);
      this.insertNodes(detail.name, detail.items, null);
      this.db.run('UPDATE collections SET description = ?, updated_at = ? WHERE name = ?', [
        detail.description,
        ts,
        detail.name,
      ]);
    });
    detail.updatedAt = ts;
  }

  delete(name: string): boolean {
    return this.db.transaction(() => {
      const changes = this.db.run('DELETE FROM collection_nodes WHERE collection_name = ?', [name]).changes;
      const col = this.db.run('DELETE FROM collections WHERE name = ?', [name]).changes;
      return col > 0 || changes > 0;
    });
  }

  private persistNew(detail: CollectionDetail): void {
    this.db.transaction(() => {
      this.db.run('INSERT INTO collections (name, description, created_at, updated_at) VALUES (?, ?, ?, ?)', [
        detail.name,
        detail.description,
        nowIso(),
        detail.updatedAt,
      ]);
      this.insertNodes(detail.name, detail.items, null);
    });
  }

  private insertNodes(collectionName: string, items: CollectionItem[], parentId: string | null): void {
    items.forEach((item, idx) => {
      const id = item.id || randomUUID();
      const spec = item.kind === 'request' ? JSON.stringify(item.request ?? {}) : null;
      this.db.run(
        'INSERT INTO collection_nodes (id, collection_name, parent_id, name, kind, sort_order, spec_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, collectionName, parentId, item.name, item.kind, idx, spec],
      );
      if (item.kind === 'folder' && item.children?.length) {
        this.insertNodes(collectionName, item.children, id);
      }
    });
  }
}

export class SqliteScenarioRepository implements ScenarioStore {
  constructor(private readonly db: SqliteDatabase) {}

  list(): ScenarioRecord[] {
    return this.db
      .queryAll<{
        name: string;
        mode: string;
        source_path: string | null;
        spec_json: string;
        updated_at: string;
      }>('SELECT name, mode, source_path, spec_json, updated_at FROM scenarios ORDER BY name ASC')
      .map((r) => ({
        name: r.name,
        mode: r.mode,
        sourcePath: r.source_path,
        spec: parseJson(r.spec_json, {}),
        updatedAt: r.updated_at,
      }));
  }

  get(name: string): ScenarioRecord | null {
    const r = this.db.queryOne<{
      name: string;
      mode: string;
      source_path: string | null;
      spec_json: string;
      updated_at: string;
    }>('SELECT name, mode, source_path, spec_json, updated_at FROM scenarios WHERE name = ?', [name]);
    if (!r) return null;
    return {
      name: r.name,
      mode: r.mode,
      sourcePath: r.source_path,
      spec: parseJson(r.spec_json, {}),
      updatedAt: r.updated_at,
    };
  }

  upsert(record: Omit<ScenarioRecord, 'updatedAt'>): ScenarioRecord {
    const updatedAt = nowIso();
    this.db.run(
      `INSERT INTO scenarios (name, mode, source_path, spec_json, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET mode=excluded.mode, source_path=excluded.source_path, spec_json=excluded.spec_json, updated_at=excluded.updated_at`,
      [record.name, record.mode, record.sourcePath, JSON.stringify(record.spec), updatedAt],
    );
    return { ...record, updatedAt };
  }

  delete(name: string): boolean {
    return this.db.run('DELETE FROM scenarios WHERE name = ?', [name]).changes > 0;
  }
}

export class SqliteRunRepository implements RunStore {
  constructor(private readonly db: SqliteDatabase) {}

  saveReport(report: LoadRunReport, maxRecords: number): void {
    this.db.run(
      `INSERT OR REPLACE INTO test_runs
       (id, scenario_name, mode, target, status, started_at, duration_ms, total_requests, success_count, failed_count, achieved_rps, p95_ms, report_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        report.id,
        report.scenarioName,
        report.mode,
        report.target,
        report.status,
        report.startedAt,
        report.durationMs,
        report.metrics.totalRequests,
        report.metrics.successRequests,
        report.metrics.failedRequests,
        report.metrics.rps,
        report.metrics.latencyMs.p95,
        JSON.stringify(report),
      ],
    );
    this.prune(maxRecords);
  }

  getReport(idOrLatest: string): LoadRunReport | null {
    const row =
      idOrLatest === 'latest'
        ? this.db.queryOne<{ report_json: string }>(
            'SELECT report_json FROM test_runs ORDER BY rowid DESC LIMIT 1',
          )
        : this.db.queryOne<{ report_json: string }>(
            'SELECT report_json FROM test_runs WHERE id = ? OR id LIKE ? ORDER BY rowid DESC LIMIT 1',
            [idOrLatest, `${idOrLatest}%`],
          );
    if (!row) return null;
    return parseJson<LoadRunReport | null>(row.report_json, null);
  }

  list(limit = 50): RunSummaryRow[] {
    return this.db
      .queryAll<{
        id: string;
        scenario_name: string;
        mode: string;
        target: string;
        status: string;
        started_at: string;
        duration_ms: number;
        total_requests: number;
        success_count: number;
        failed_count: number;
        achieved_rps: number;
        p95_ms: number | null;
      }>('SELECT * FROM test_runs ORDER BY rowid DESC LIMIT ?', [Math.max(1, Math.min(limit, 1000))])
      .map((r) => ({
        id: r.id,
        scenarioName: r.scenario_name,
        mode: r.mode,
        target: r.target,
        status: r.status,
        startedAt: r.started_at,
        durationMs: r.duration_ms,
        totalRequests: r.total_requests,
        successCount: r.success_count,
        failedCount: r.failed_count,
        achievedRps: r.achieved_rps,
        p95Ms: r.p95_ms,
      }));
  }

  prune(maxRecords: number): void {
    this.db.run(
      'DELETE FROM test_runs WHERE rowid NOT IN (SELECT rowid FROM test_runs ORDER BY rowid DESC LIMIT ?)',
      [maxRecords],
    );
  }
}

export class SqliteHttpHistoryRepository implements HttpHistoryStore {
  constructor(private readonly db: SqliteDatabase) {}

  add(row: Omit<HttpHistoryRow, 'id' | 'createdAt'>, maxEntries: number): void {
    this.db.run(
      `INSERT INTO http_history (id, method, url, status, duration_ms, ok, error_kind, request_preview_json, response_preview_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomUUID(),
        row.method,
        row.url,
        row.status,
        row.durationMs,
        row.ok ? 1 : 0,
        row.errorKind,
        JSON.stringify(row.requestPreview),
        JSON.stringify(row.responsePreview),
        nowIso(),
      ],
    );
    this.db.run(
      'DELETE FROM http_history WHERE rowid NOT IN (SELECT rowid FROM http_history ORDER BY rowid DESC LIMIT ?)',
      [maxEntries],
    );
  }

  list(limit = 50, filter?: { method?: string; status?: number }): HttpHistoryRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.method) {
      clauses.push('UPPER(method) = UPPER(?)');
      params.push(filter.method);
    }
    if (filter?.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.max(1, Math.min(limit, 5000)));
    return this.db
      .queryAll<{
        id: string;
        method: string;
        url: string;
        status: number | null;
        duration_ms: number | null;
        ok: number;
        error_kind: string | null;
        request_preview_json: string;
        response_preview_json: string;
        created_at: string;
      }>(`SELECT * FROM http_history ${where} ORDER BY rowid DESC LIMIT ?`, params)
      .map((r) => ({
        id: r.id,
        method: r.method,
        url: r.url,
        status: r.status,
        durationMs: r.duration_ms,
        ok: r.ok === 1,
        errorKind: r.error_kind,
        requestPreview: parseJson(r.request_preview_json, {}),
        responsePreview: parseJson(r.response_preview_json, {}),
        createdAt: r.created_at,
      }));
  }

  clear(): void {
    this.db.run('DELETE FROM http_history');
  }
}
