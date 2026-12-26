import { sleep } from '../core/lifecycle.js';
import type { AppError } from '../core/errors.js';
import { evaluateAssertions } from '../assertions/engine.js';
import { interpolateDeep, applyExtractors, type VariableMap } from '../scenarios/variables.js';
import type { RequestStep } from '../scenarios/loader.js';
import type { HttpClient } from '../http/client.js';
import type { AuthSpec, HttpRequestSpec } from '../http/types.js';
import type { MetricsCollector } from '../metrics/collector.js';
import type { AttemptRecord } from '../metrics/collector.js';

export interface StepExecutionContext {
  httpClient: HttpClient;
  collector: MetricsCollector;
  specTarget: string;
  defaultKeepAlive: boolean;
  followRedirects: boolean;
  timeoutMs: number;
  defaultThinkTimeMs: number;
  retry: {
    count: number;
    backoffMs: number;
    on: Array<'timeout' | 'connection' | 'http_5xx' | 'assertion_failed'>;
  };
  signal: AbortSignal;
  onInFlightChange?: (delta: number) => void;
  onRequestCompleted?: () => void;
  onSafetyViolation?: (message: string) => void;
}

export function buildStepRequest(
  step: RequestStep,
  target: string,
  vars: VariableMap,
  defaultTimeoutMs: number,
): HttpRequestSpec {
  const rawPath = interpolateDeep(step.path, vars);
  const url = /^https?:\/\//i.test(rawPath)
    ? rawPath
    : new URL(rawPath.startsWith('/') ? rawPath : `/${rawPath}`, target).toString();
  const headers = interpolateDeep(step.headers, vars);
  const query = interpolateDeep(step.query, vars);
  let body = step.body;
  if (step.body.kind === 'json') body = { kind: 'json', data: interpolateDeep(step.body.data, vars) };
  else if (step.body.kind === 'text')
    body = {
      kind: 'text',
      text: interpolateDeep(step.body.text, vars),
      contentType: step.body.contentType ? interpolateDeep(step.body.contentType, vars) : undefined,
    };
  else if (step.body.kind === 'form') {
    body = {
      kind: 'form',
      fields: step.body.fields.map((f) => ({
        name: interpolateDeep(f.name, vars),
        value: interpolateDeep(f.value, vars),
      })),
    };
  } else if (step.body.kind === 'multipart') {
    body = {
      kind: 'multipart',
      fields: step.body.fields.map((f) => ({
        ...f,
        name: interpolateDeep(f.name, vars),
        value: interpolateDeep(f.value, vars),
      })),
    };
  }

  let auth: AuthSpec | undefined = step.auth;
  if (auth?.type === 'basic')
    auth = {
      ...auth,
      username: interpolateDeep(auth.username, vars),
      password: interpolateDeep(auth.password, vars),
    };
  else if (auth?.type === 'bearer') auth = { ...auth, token: interpolateDeep(auth.token, vars) };
  else if (auth?.type === 'apiKey')
    auth = { ...auth, key: interpolateDeep(auth.key, vars), value: interpolateDeep(auth.value, vars) };

  return {
    method: step.method,
    url,
    headers,
    query,
    body,
    auth,
    timeoutMs: step.timeoutMs ?? defaultTimeoutMs,
  };
}

export interface StepOutcome {
  transportOk: boolean;
  assertionsPassed: boolean;
  errorKind: string | null;
  status: number | null;
  lastMessage: string;
}

/**
 * Executes one workflow step including bounded retries, real metrics recording per HTTP attempt,
 * variable extraction, and assertions. Never executes arbitrary code.
 */
export async function executeStep(
  step: RequestStep,
  vars: VariableMap,
  ctx: StepExecutionContext,
): Promise<StepOutcome> {
  const label = `${step.method} ${labelPath(step.path)}`;
  const maxRetries = ctx.retry.count;
  let outcome: StepOutcome = {
    transportOk: false,
    assertionsPassed: false,
    errorKind: 'unknown',
    status: null,
    lastMessage: '',
  };

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (ctx.signal.aborted) break;
    let requestSpec: HttpRequestSpec;
    try {
      requestSpec = buildStepRequest(step, ctx.specTarget, vars, ctx.timeoutMs);
    } catch (err) {
      const message = (err as AppError).message ?? String(err);
      const record: AttemptRecord = {
        endpointLabel: label,
        responseDurationMs: null,
        status: null,
        bytesReceived: 0,
        transportOk: false,
        assertionsPassed: false,
        errorKind: 'other',
        epochMs: Date.now(),
        isRetry: attempt > 0,
      };
      ctx.collector.record(record);
      return {
        transportOk: false,
        assertionsPassed: false,
        errorKind: 'other',
        status: null,
        lastMessage: message,
      };
    }

    ctx.onInFlightChange?.(1);
    let result: Awaited<ReturnType<HttpClient['send']>>;
    try {
      result = await ctx.httpClient.send(requestSpec, ctx.signal);
    } finally {
      ctx.onInFlightChange?.(-1);
    }

    let assertionsPassed = false;
    let lastMessage: string;
    if (result.ok) {
      const evaluated = evaluateAssertions(
        {
          status: result.response.status,
          headers: result.response.headers,
          bodyText: result.response.bodyText,
          durationMs: result.totalMs,
        },
        step.assertions,
      );
      const extracted = applyExtractors(
        {
          status: result.response.status,
          headers: result.response.headers,
          bodyText: result.response.bodyText,
        },
        step.extract,
        vars,
      );
      const combined = [...evaluated, ...extracted];
      assertionsPassed = combined.every((a) => a.passed);
      const failedMessages = combined.filter((a) => !a.passed).map((a) => a.message);
      lastMessage = failedMessages.length ? failedMessages.join('; ') : `HTTP ${result.response.status}`;
    } else {
      lastMessage = result.error.message;
    }

    const record: AttemptRecord = {
      endpointLabel: label,
      responseDurationMs: result.ok ? result.totalMs : null,
      status: result.ok ? result.response.status : null,
      bytesReceived: result.ok ? result.response.bodyBytes : 0,
      transportOk: result.ok,
      assertionsPassed: result.ok ? assertionsPassed : false,
      errorKind: result.ok ? null : result.error.kind,
      epochMs: Date.now(),
      isRetry: attempt > 0,
    };
    ctx.collector.record(record);
    ctx.onRequestCompleted?.();

    outcome = {
      transportOk: result.ok,
      assertionsPassed: result.ok ? assertionsPassed : false,
      errorKind: result.ok ? null : result.error.kind,
      status: result.ok ? result.response.status : null,
      lastMessage,
    };

    // Safety refusals and cancellations never retry — propagate immediately.
    if (outcome.errorKind === 'safety_blocked' || outcome.errorKind === 'redirect_blocked') {
      ctx.onSafetyViolation?.(outcome.lastMessage);
      break;
    }
    if (ctx.signal.aborted || outcome.errorKind === 'cancelled') break;

    if (attempt < maxRetries && shouldRetry(outcome, ctx.retry.on)) {
      const backoff = ctx.retry.backoffMs * Math.pow(2, attempt) * (0.8 + Math.random() * 0.4);
      try {
        await sleep(Math.min(backoff, 30_000), ctx.signal);
      } catch {
        break;
      }
      continue;
    }
    break;
  }

  return outcome;
}

function shouldRetry(
  outcome: StepOutcome,
  on: Array<'timeout' | 'connection' | 'http_5xx' | 'assertion_failed'>,
): boolean {
  for (const cond of on) {
    if (cond === 'timeout' && outcome.errorKind === 'timeout') return true;
    if (
      cond === 'connection' &&
      ['connection', 'connection_refused', 'connection_reset', 'dns', 'tls'].includes(outcome.errorKind ?? '')
    )
      return true;
    if (cond === 'http_5xx' && outcome.status !== null && outcome.status >= 500 && outcome.status < 600)
      return true;
    if (cond === 'assertion_failed' && outcome.transportOk && !outcome.assertionsPassed) return true;
  }
  return false;
}

function labelPath(path: string): string {
  return path.split('?')[0].slice(0, 120);
}
