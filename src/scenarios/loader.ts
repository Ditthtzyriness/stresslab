import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { AppError, formatZodIssues } from '../core/errors.js';
import { parseHttpUrl } from '../http/safety-guard.js';
import { parseDurationMs } from './duration.js';
import { ScenarioFileSchema, type ScenarioFile, type StepFile, type TestMode } from './schema.js';
import type { AssertionSpec } from '../assertions/engine.js';
import type { AuthSpec, BodySpec, HttpMethod } from '../http/types.js';

export interface NormalizedThresholds {
  maxFailureRatio: number | null;
  maxP50Ms: number | null;
  maxP90Ms: number | null;
  maxP95Ms: number | null;
  maxP99Ms: number | null;
  maxAvgMs: number | null;
  minRps: number | null;
}

export interface RequestStep {
  name: string;
  method: HttpMethod;
  path: string;
  headers: Record<string, string>;
  query: Record<string, string | string[]>;
  body: BodySpec;
  auth?: AuthSpec;
  assertions: AssertionSpec[];
  extract: Array<{ name: string; from: 'json' | 'header'; path: string; optional: boolean }>;
  thinkTimeMs: number | null;
  timeoutMs: number | null;
}

export interface ScenarioSpec {
  name: string;
  target: string;
  mode: TestMode;
  environment: string | null;
  variables: Record<string, string>;
  authorizationConfirmed: boolean;
  scheduling: 'closed' | 'open';
  rate: number | null;
  durationMs: number;
  users: { start: number; target: number; rampUpMs: number; rampDownMs: number };
  iterations: number | null;
  thinkTimeMs: number;
  stressSteps: number;
  spikeDurationMs: number | null;
  requests: RequestStep[];
  thresholds: NormalizedThresholds;
  retry: {
    count: number;
    backoffMs: number;
    on: Array<'timeout' | 'connection' | 'http_5xx' | 'assertion_failed'>;
  };
  safety: { allowPrivate: boolean; maxUsers: number | null; maxRps: number | null };
  http: { timeoutMs: number; keepAlive: boolean; followRedirects: boolean };
  generator: { maxRssMb: number };
  sourcePath?: string;
}

export interface ScenarioOverrides {
  users?: number;
  durationMs?: number;
  rate?: number;
  mode?: TestMode;
  environment?: string | null;
  allowPrivate?: boolean;
  thinkTimeMs?: number;
}

const MODE_DEFAULTS: Record<TestMode, { durationMs: number; usersStart: number; usersTarget: number }> = {
  smoke: { durationMs: 10_000, usersStart: 1, usersTarget: 3 },
  load: { durationMs: 30_000, usersStart: 1, usersTarget: 10 },
  stress: { durationMs: 120_000, usersStart: 5, usersTarget: 100 },
  spike: { durationMs: 60_000, usersStart: 2, usersTarget: 50 },
  soak: { durationMs: 600_000, usersStart: 5, usersTarget: 25 },
};

export function loadScenarioFromFile(filePath: string, overrides: ScenarioOverrides = {}): ScenarioSpec {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Cannot read scenario file "${filePath}": ${(err as Error).message}`,
      { cause: err },
    );
  }
  if (rawText.length > 2 * 1024 * 1024) {
    throw new AppError('VALIDATION_ERROR', `Scenario file exceeds maximum size of 2 MB: ${filePath}`);
  }
  let raw: unknown;
  try {
    raw = filePath.endsWith('.json') ? JSON.parse(rawText) : parseYaml(rawText);
  } catch (err) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Invalid YAML/JSON syntax in ${filePath}: ${(err as Error).message}`,
      { cause: err },
    );
  }
  const spec = parseScenarioObject(raw, overrides);
  spec.sourcePath = filePath;
  return spec;
}

export function parseScenarioObject(raw: unknown, overrides: ScenarioOverrides = {}): ScenarioSpec {
  const parsed = ScenarioFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError('VALIDATION_ERROR', `Scenario validation failed:\n${formatZodIssues(parsed.error)}`);
  }
  const data: ScenarioFile = parsed.data;

  let baseUrl: URL;
  try {
    baseUrl = parseHttpUrl(data.target);
  } catch (err) {
    throw new AppError('VALIDATION_ERROR', (err as Error).message);
  }
  const normalizedTarget = baseUrl.toString().replace(/\/$/, '');

  const defaults = MODE_DEFAULTS[data.mode];
  const usersStart =
    overrides.users !== undefined ? overrides.users : (data.scenario.users?.start ?? defaults.usersStart);
  const usersTarget =
    overrides.users !== undefined ? overrides.users : (data.scenario.users?.target ?? defaults.usersTarget);
  const durationMs =
    overrides.durationMs ??
    (data.scenario.duration !== undefined ? parseDur(data.scenario.duration) : defaults.durationMs);

  if (usersStart > usersTarget && data.mode !== 'spike' && overrides.users === undefined) {
    // Allow spike where baseline < peak; users.start is baseline, users.target is peak so start <= target generally.
  }

  let rampUpMs =
    data.scenario.users?.ramp_up !== undefined
      ? parseDur(data.scenario.users.ramp_up)
      : defaultRampUp(data.mode, durationMs, usersStart, usersTarget);
  let rampDownMs =
    data.scenario.users?.ramp_down !== undefined
      ? parseDur(data.scenario.users.ramp_down)
      : defaultRampDown(data.mode, durationMs);

  if (rampUpMs + rampDownMs > durationMs) {
    // Scale down default/auto ramps, but never silently shrink explicit user ramps.
    const explicitRamp =
      data.scenario.users?.ramp_up !== undefined || data.scenario.users?.ramp_down !== undefined;
    if (explicitRamp) {
      throw new AppError(
        'VALIDATION_ERROR',
        `Combined ramp_up + ramp_down exceeds total scenario duration (${formatMs(durationMs)}). Reduce ramp durations or increase scenario.duration.`,
      );
    }
    const scale = (durationMs * 0.5) / (rampUpMs + rampDownMs);
    rampUpMs = Math.floor(rampUpMs * scale);
    rampDownMs = Math.floor(rampDownMs * scale);
  }

  if (data.mode === 'smoke' && usersTarget > 50 && overrides.users === undefined) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Smoke mode is designed for small validation loads (max 50 users); got target ${usersTarget}. Use mode: load for higher concurrency.`,
    );
  }

  if (data.rate !== undefined && data.rate <= 0) {
    throw new AppError('VALIDATION_ERROR', 'rate must be positive.');
  }

  const scheduling: 'closed' | 'open' =
    overrides.rate !== undefined
      ? 'open'
      : (data.scheduling ?? (data.rate !== undefined ? 'open' : 'closed'));
  const rate = overrides.rate ?? data.rate ?? null;

  const thinkTimeMs =
    overrides.thinkTimeMs !== undefined
      ? overrides.thinkTimeMs
      : data.scenario.think_time !== undefined
        ? parseThinkTime(data.scenario.think_time)
        : 0;

  const thresholds = normalizeThresholds(data.thresholds);
  const retry = data.retry ?? { count: 0, backoff_ms: 200, on: ['timeout', 'connection'] };

  const requests: RequestStep[] = data.requests.map((step, idx) =>
    normalizeStep(step, idx, data.http.timeout_ms),
  );

  const variables: Record<string, string> = {};
  for (const [k, v] of Object.entries(data.variables)) variables[k] = String(v);

  return {
    name: data.name,
    target: normalizedTarget,
    mode: overrides.mode ?? data.mode,
    environment: overrides.environment ?? data.environment ?? null,
    variables,
    authorizationConfirmed: data.authorization.confirmed,
    scheduling,
    rate,
    durationMs,
    users: { start: usersStart, target: usersTarget, rampUpMs, rampDownMs },
    iterations: data.scenario.iterations ?? null,
    thinkTimeMs,
    stressSteps: data.scenario.stress_steps ?? 5,
    spikeDurationMs:
      data.scenario.spike_duration !== undefined ? parseDur(data.scenario.spike_duration) : null,
    requests,
    thresholds,
    retry: { count: retry.count, backoffMs: retry.backoff_ms, on: retry.on },
    safety: {
      allowPrivate: overrides.allowPrivate ?? data.safety?.allow_private ?? false,
      maxUsers: data.safety?.max_users ?? null,
      maxRps: data.safety?.max_rps ?? null,
    },
    http: {
      timeoutMs: data.http.timeout_ms,
      keepAlive: data.http.keep_alive,
      followRedirects: data.http.follow_redirects,
    },
    generator: { maxRssMb: data.generator?.max_rss_mb ?? 1536 },
  };
}

function normalizeStep(step: StepFile, idx: number, defaultTimeoutMs: number): RequestStep {
  const method = step.method;
  const name = step.name?.trim() || `${method} ${step.path}`;
  let body: BodySpec = { kind: 'none' };
  if (step.json !== undefined) body = { kind: 'json', data: interpolateUnknown(step.json) };
  else if (step.body !== undefined) body = { kind: 'text', text: step.body, contentType: step.content_type };
  else if (step.form !== undefined) {
    body = { kind: 'form', fields: Object.entries(step.form).map(([name, value]) => ({ name, value })) };
  } else if (step.multipart !== undefined) {
    body = {
      kind: 'multipart',
      fields: step.multipart.map((m) => ({
        name: m.name,
        value: m.value,
        filename: m.filename,
        contentType: m.content_type,
      })),
    };
  }

  return {
    name,
    method,
    path: step.path,
    headers: { ...(step.headers ?? {}) },
    query: { ...(step.query ?? {}) },
    body,
    auth: step.auth,
    assertions: step.assertions,
    extract: step.extract,
    thinkTimeMs: step.think_time !== undefined ? parseThinkTime(step.think_time) : null,
    timeoutMs: step.timeout_ms ?? defaultTimeoutMs,
  };
}

function interpolateUnknown(value: unknown): unknown {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(interpolateUnknown);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = interpolateUnknown(v);
    return out;
  }
  return value;
}

export function normalizeThresholdRatio(input: string | number): number {
  if (typeof input === 'string') {
    const text = input.trim();
    if (text.endsWith('%')) {
      const pct = Number(text.slice(0, -1));
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        throw new AppError(
          'VALIDATION_ERROR',
          `Invalid percentage threshold: "${input}" (expected 0% to 100%).`,
        );
      }
      return pct / 100;
    }
    const ratio = Number(text);
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
      throw new AppError('VALIDATION_ERROR', `Invalid failure ratio: "${input}" (use e.g. "1%" or 0.01).`);
    }
    return ratio;
  }
  if (!Number.isFinite(input) || input < 0 || input > 1) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Invalid failure ratio ${input}. Use a ratio 0..1 (0.01 = 1%) or percent string "1%".`,
    );
  }
  return input;
}

function normalizeThresholds(t: ScenarioFile['thresholds']): NormalizedThresholds {
  const dur = (v: string | number | undefined): number | null => (v === undefined ? null : parseDur(v));
  return {
    maxFailureRatio: t?.http_req_failed !== undefined ? normalizeThresholdRatio(t.http_req_failed) : null,
    maxP50Ms: dur(t?.p50),
    maxP90Ms: dur(t?.p90),
    maxP95Ms: dur(t?.p95),
    maxP99Ms: dur(t?.p99),
    maxAvgMs: dur(t?.avg),
    minRps: t?.min_rps ?? null,
  };
}

function parseDur(v: string | number): number {
  try {
    return parseDurationMs(v);
  } catch (err) {
    throw new AppError('VALIDATION_ERROR', (err as Error).message);
  }
}

function parseThinkTime(v: string | number): number {
  if (typeof v === 'number') return v; // numeric think_time is milliseconds (documented)
  return parseDur(v);
}

function defaultRampUp(mode: TestMode, durationMs: number, start: number, target: number): number {
  if (mode === 'smoke' || start === target) return 0;
  const share = mode === 'soak' ? 0.05 : 0.2;
  return Math.min(durationMs, Math.round(durationMs * share));
}

function defaultRampDown(mode: TestMode, durationMs: number): number {
  if (mode === 'smoke') return 0;
  return mode === 'soak' ? 0 : Math.round(durationMs * 0.05);
}

function formatMs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}
