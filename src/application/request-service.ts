import { AppError } from '../core/errors.js';
import { redactHeaders, redactSecretsInText, redactUrlForDisplay } from '../config/redaction.js';
import { interpolateDeep, type VariableMap } from '../scenarios/variables.js';
import { evaluateAssertions, type AssertionSpec, type AssertionResult } from '../assertions/engine.js';
import type { HttpClient } from '../http/client.js';
import { applyAuth } from '../http/auth.js';
import type { HttpRequestSpec, HttpResult } from '../http/types.js';
import type { EnvironmentService } from './environment-service.js';
import type { EnvironmentRecord, HttpHistoryStore } from '../storage/ports.js';

export interface ExecuteSingleOptions {
  envName?: string;
  extraVars?: Record<string, string>;
  assertions?: AssertionSpec[];
  saveHistory?: boolean;
  maxPreviewChars?: number;
}

export interface SingleRequestOutcome {
  result: HttpResult;
  assertions: AssertionResult[];
  assertionsPassed: boolean;
  secretValues: string[];
}

export function interpolateRequestSpec(spec: HttpRequestSpec, vars: VariableMap): HttpRequestSpec {
  const body: HttpRequestSpec['body'] =
    spec.body?.kind === 'json'
      ? { kind: 'json', data: interpolateDeep(spec.body.data, vars) }
      : spec.body?.kind === 'text'
        ? {
            ...spec.body,
            text: interpolateDeep(spec.body.text, vars),
            contentType: spec.body.contentType ? interpolateDeep(spec.body.contentType, vars) : undefined,
          }
        : spec.body?.kind === 'form'
          ? {
              kind: 'form',
              fields: spec.body.fields.map((f) => ({
                name: interpolateDeep(f.name, vars),
                value: interpolateDeep(f.value, vars),
              })),
            }
          : spec.body?.kind === 'multipart'
            ? {
                kind: 'multipart',
                fields: spec.body.fields.map((f) => ({
                  ...f,
                  name: interpolateDeep(f.name, vars),
                  value: interpolateDeep(f.value, vars),
                  filename: f.filename ? interpolateDeep(f.filename, vars) : undefined,
                })),
              }
            : spec.body;

  let auth = spec.auth;
  if (auth) {
    if (auth.type === 'basic')
      auth = {
        ...auth,
        username: interpolateDeep(auth.username, vars),
        password: interpolateDeep(auth.password, vars),
      };
    else if (auth.type === 'bearer') auth = { ...auth, token: interpolateDeep(auth.token, vars) };
    else if (auth.type === 'apiKey')
      auth = { ...auth, key: interpolateDeep(auth.key, vars), value: interpolateDeep(auth.value, vars) };
  }

  return {
    ...spec,
    url: interpolateDeep(spec.url, vars),
    headers: spec.headers ? interpolateDeep(spec.headers, vars) : undefined,
    query: spec.query ? interpolateDeep(spec.query, vars) : undefined,
    body,
    auth,
  };
}

export class RequestService {
  constructor(
    private readonly httpClient: HttpClient,
    private readonly history?: HttpHistoryStore,
    private readonly environments?: EnvironmentService,
    private readonly defaultMaxHistory = 1_000,
  ) {}

  async execute(
    requestSpec: HttpRequestSpec,
    options: ExecuteSingleOptions = {},
    signal?: AbortSignal,
  ): Promise<SingleRequestOutcome> {
    let baseVars: VariableMap = {};
    let env: EnvironmentRecord | null = null;
    if (options.envName) {
      if (!this.environments) throw new AppError('CONFIG_ERROR', 'Environment service is not configured.');
      env = this.environments.get(options.envName);
      baseVars = this.environments.toFlatVariables(env);
    }
    const vars: VariableMap = { ...baseVars, ...(options.extraVars ?? {}) };
    const secretValues = this.environments?.secretValuesOf(env) ?? [];
    for (const v of Object.values(options.extraVars ?? {})) {
      if (v.length >= 4) secretValues.push(v);
    }

    const interpolated = interpolateRequestSpec(requestSpec, vars);
    if (interpolated.auth?.type === 'bearer' && interpolated.auth.token.length >= 4) {
      secretValues.push(interpolated.auth.token);
    } else if (interpolated.auth?.type === 'basic' && interpolated.auth.password.length >= 4) {
      secretValues.push(interpolated.auth.password);
    }
    const result = await this.httpClient.send(interpolated, signal);

    if (!result.ok && result.error.kind === 'safety_blocked') {
      throw new AppError('PRIVATE_NETWORK_BLOCKED', result.error.message);
    }

    const assertions: AssertionResult[] = [];
    let assertionsPassed = true;
    if (result.ok && options.assertions?.length) {
      const evaluated = evaluateAssertions(
        {
          status: result.response.status,
          headers: result.response.headers,
          bodyText: result.response.bodyText,
          durationMs: result.totalMs,
        },
        options.assertions,
      );
      assertions.push(...evaluated);
      assertionsPassed = evaluated.every((a) => a.passed);
    }

    if (options.saveHistory !== false && this.history) {
      const authHeaders: Record<string, string> = { ...(interpolated.headers ?? {}) };
      applyAuth(interpolated.auth, authHeaders, interpolated.query ?? {});
      const previewLimit = options.maxPreviewChars ?? 16_384;
      const requestPreview: Record<string, unknown> = {
        headers: redactHeaders(authHeaders),
        queryKeys: Object.keys(interpolated.query ?? {}),
        bodyKind: interpolated.body?.kind ?? 'none',
      };
      const responsePreview: Record<string, unknown> = result.ok
        ? {
            headers: redactHeaders(result.response.headers),
            bodyPreview: redactSecretsInText(result.response.bodyText.slice(0, previewLimit), secretValues),
            bodyTruncated: result.response.bodyTruncated || result.response.bodyText.length > previewLimit,
            bodyBytes: result.response.bodyBytes,
            ttfbMs: Math.round(result.ttfbMs * 100) / 100,
          }
        : { error: result.ok ? undefined : result.error.message };

      this.history.add(
        {
          method: interpolated.method,
          url: redactUrlForDisplay(result.ok ? result.response.url : interpolated.url),
          status: result.ok ? result.response.status : null,
          durationMs: Math.round(result.totalMs * 100) / 100,
          ok: result.ok && assertionsPassed,
          errorKind: result.ok ? (assertionsPassed ? null : 'assertion_failed') : result.error.kind,
          requestPreview,
          responsePreview,
        },
        this.defaultMaxHistory,
      );
      // Persist changes to disk via repository's underlying DB: SqliteDatabase tracks dirty flag;
      // caller composition calls persist after service calls. See CliContext.flush().
    }

    return { result, assertions, assertionsPassed, secretValues };
  }
}
