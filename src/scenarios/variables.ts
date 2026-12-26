import { randomInt, randomUUID } from 'node:crypto';
import { AppError } from '../core/errors.js';
import { getByJsonPath } from '../assertions/engine.js';
import type { AssertionResult } from '../assertions/engine.js';

export type VariableMap = Record<string, string>;

const TOKEN_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;

export function interpolate(
  template: string,
  vars: VariableMap,
  options?: { allowMissing?: boolean },
): string {
  let current = template;
  for (let depth = 0; depth < 4; depth++) {
    let replaced = false;
    current = current.replace(TOKEN_RE, (_match, rawExpr: string) => {
      const expr = rawExpr.trim();
      if (expr === '$uuid') {
        replaced = true;
        return randomUUID();
      }
      if (expr === '$timestamp') {
        replaced = true;
        return String(Date.now());
      }
      if (expr === '$timestampIso') {
        replaced = true;
        return new Date().toISOString();
      }
      if (expr === '$randomInt') {
        replaced = true;
        return String(randomInt(0, 10_000));
      }
      if (expr.startsWith('env:')) {
        const envName = expr.slice(4).trim();
        const envVal = process.env[envName];
        if (envVal === undefined) {
          if (options?.allowMissing) return _match;
          throw new AppError(
            'VALIDATION_ERROR',
            `Environment variable "${envName}" referenced in template is not set.`,
          );
        }
        replaced = true;
        return envVal;
      }
      if (Object.prototype.hasOwnProperty.call(vars, expr)) {
        replaced = true;
        return vars[expr];
      }
      if (options?.allowMissing) return _match;
      throw new AppError(
        'VALIDATION_ERROR',
        `Unresolved scenario variable "{{${expr}}}". Define it in scenario variables, environment, or --set key=value.`,
      );
    });
    if (!replaced) return current.length > 65_536 ? current.slice(0, 65_536) : current;
    if (current.length > 65_536) {
      throw new AppError(
        'VALIDATION_ERROR',
        'Variable expansion exceeded maximum length (64 KB) — possible circular variable reference.',
      );
    }
  }
  if (TOKEN_RE.test(current)) {
    throw new AppError(
      'VALIDATION_ERROR',
      'Variable expansion exceeded maximum nesting depth of 4 (check circular variables).',
    );
  }
  return current;
}

export function interpolateDeep<T>(value: T, vars: VariableMap): T {
  if (typeof value === 'string') return interpolate(value, vars) as T;
  if (Array.isArray(value)) return (value as unknown[]).map((v: unknown) => interpolateDeep(v, vars)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateDeep(v, vars);
    }
    return out as T;
  }
  return value;
}

export function applyExtractors(
  response: { status: number; headers: Record<string, string>; bodyText: string },
  extractors: Array<{ name: string; from: 'json' | 'header'; path: string; optional: boolean }>,
  vars: VariableMap,
): AssertionResult[] {
  const results: AssertionResult[] = [];
  let parsedJson: unknown;
  let jsonAttempted = false;

  for (const ext of extractors) {
    if (ext.from === 'header') {
      const val = response.headers[ext.path.toLowerCase()];
      if (val !== undefined) {
        vars[ext.name] = val;
        results.push({
          type: 'extract',
          passed: true,
          message: `Extracted header "${ext.path}" into variable "${ext.name}"`,
        });
      } else if (ext.optional) {
        results.push({
          type: 'extract',
          passed: true,
          message: `Optional header "${ext.path}" not present (skipped)`,
        });
      } else {
        results.push({
          type: 'extract',
          passed: false,
          message: `Extract failed: response header "${ext.path}" not found`,
        });
      }
      continue;
    }

    if (!jsonAttempted) {
      jsonAttempted = true;
      try {
        parsedJson = JSON.parse(response.bodyText);
      } catch {
        parsedJson = undefined;
      }
    }
    if (parsedJson === undefined) {
      if (ext.optional) {
        results.push({
          type: 'extract',
          passed: true,
          message: `Optional JSON extraction skipped (non-JSON body)`,
        });
      } else {
        results.push({
          type: 'extract',
          passed: false,
          message: `Extract failed for "${ext.name}": response body is not valid JSON`,
        });
      }
      continue;
    }
    try {
      const res = getByJsonPath(parsedJson, ext.path);
      if (res.found && res.value !== undefined) {
        vars[ext.name] = typeof res.value === 'string' ? res.value : JSON.stringify(res.value);
        results.push({
          type: 'extract',
          passed: true,
          message: `Extracted "${ext.path}" into "${ext.name}"`,
        });
      } else if (ext.optional) {
        results.push({
          type: 'extract',
          passed: true,
          message: `Optional path "${ext.path}" missing (skipped)`,
        });
      } else {
        results.push({
          type: 'extract',
          passed: false,
          message: `Extract failed: JSON path "${ext.path}" not found`,
        });
      }
    } catch (err) {
      results.push({
        type: 'extract',
        passed: false,
        message: `Invalid extractor JSON path "${ext.path}": ${(err as Error).message}`,
      });
    }
  }
  return results;
}
