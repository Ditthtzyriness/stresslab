import type { AuthSpec, BodySpec, HttpMethod } from '../http/types.js';
import type { AssertionSpec } from '../assertions/engine.js';
import type { LoadRunReport } from '../reporting/model.js';

export interface EnvironmentVariable {
  value: string;
  secret: boolean;
}

export interface EnvironmentRecord {
  name: string;
  variables: Record<string, EnvironmentVariable>;
  createdAt: string;
  updatedAt: string;
}

export interface RequestTemplate {
  name: string;
  method: HttpMethod;
  url: string;
  headers?: Record<string, string>;
  query?: Record<string, string | string[]>;
  body?: BodySpec;
  auth?: AuthSpec;
  timeoutMs?: number;
  assertions?: AssertionSpec[];
}

export interface CollectionItem {
  id: string;
  name: string;
  kind: 'folder' | 'request';
  children?: CollectionItem[];
  request?: Omit<RequestTemplate, 'name'>;
}

export interface CollectionSummary {
  name: string;
  description: string;
  itemCount: number;
  folderCount: number;
  requestCount: number;
  updatedAt: string;
}

export interface CollectionDetail {
  name: string;
  description: string;
  items: CollectionItem[];
  updatedAt: string;
}

export interface ScenarioRecord {
  name: string;
  mode: string;
  sourcePath: string | null;
  spec: Record<string, unknown>;
  updatedAt: string;
}

export interface RunSummaryRow {
  id: string;
  scenarioName: string;
  mode: string;
  target: string;
  status: string;
  startedAt: string;
  durationMs: number;
  totalRequests: number;
  successCount: number;
  failedCount: number;
  achievedRps: number;
  p95Ms: number | null;
}

export interface HttpHistoryRow {
  id: string;
  method: string;
  url: string;
  status: number | null;
  durationMs: number | null;
  ok: boolean;
  errorKind: string | null;
  requestPreview: Record<string, unknown>;
  responsePreview: Record<string, unknown>;
  createdAt: string;
}

export interface EnvironmentStore {
  list(): EnvironmentRecord[];
  get(name: string): EnvironmentRecord | null;
  upsert(name: string, variables: Record<string, EnvironmentVariable>): EnvironmentRecord;
  delete(name: string): boolean;
}

export interface CollectionStore {
  list(): CollectionSummary[];
  get(name: string): CollectionDetail | null;
  create(name: string, description: string, items?: CollectionItem[]): CollectionDetail;
  save(detail: CollectionDetail): void;
  delete(name: string): boolean;
}

export interface ScenarioStore {
  list(): ScenarioRecord[];
  get(name: string): ScenarioRecord | null;
  upsert(record: Omit<ScenarioRecord, 'updatedAt'>): ScenarioRecord;
  delete(name: string): boolean;
}

export interface RunStore {
  saveReport(report: LoadRunReport, maxRecords: number): void;
  getReport(idOrLatest: string): LoadRunReport | null;
  list(limit?: number): RunSummaryRow[];
  prune(maxRecords: number): void;
}

export interface HttpHistoryStore {
  add(row: Omit<HttpHistoryRow, 'id' | 'createdAt'>, maxEntries: number): void;
  list(limit?: number, filter?: { method?: string; status?: number }): HttpHistoryRow[];
  clear(): void;
}
