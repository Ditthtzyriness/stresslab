import { z } from 'zod';
import { formatDurationMs } from '../scenarios/duration.js';

export const JsonSchemaLiteSchema: z.ZodType<JsonSchemaLite> = z.lazy(() =>
  z.object({
    type: z.enum(['object', 'array', 'string', 'number', 'boolean', 'null', 'integer']).optional(),
    required: z.array(z.string()).max(100).optional(),
    properties: z.record(z.string(), JsonSchemaLiteSchema).optional(),
    items: JsonSchemaLiteSchema.optional(),
    enum: z.array(z.unknown()).max(200).optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    minLength: z.number().int().min(0).optional(),
    maxLength: z.number().int().min(1).optional(),
  }),
);

export interface JsonSchemaLite {
  type?: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null' | 'integer';
  required?: string[];
  properties?: Record<string, JsonSchemaLite>;
  items?: JsonSchemaLite;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
}

export const AssertionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('status'),
    expected: z.union([z.number().int(), z.array(z.number().int()).min(1)]),
  }),
  z.object({ type: z.literal('bodyContains'), value: z.string().min(1).max(4096) }),
  z.object({
    type: z.literal('jsonPath'),
    path: z.string().min(1).max(256),
    operator: z.enum(['eq', 'neq', 'exists', 'gt', 'gte', 'lt', 'lte', 'contains']).default('eq'),
    expected: z.unknown().optional(),
  }),
  z.object({ type: z.literal('responseTime'), belowMs: z.number().positive().max(3_600_000) }),
  z.object({
    type: z.literal('header'),
    name: z.string().min(1).max(128),
    equals: z.string().optional(),
    contains: z.string().optional(),
  }),
  z.object({ type: z.literal('schema'), schema: JsonSchemaLiteSchema }),
]);

export type AssertionSpec = z.infer<typeof AssertionSchema>;

export interface AssertionTarget {
  status: number | null;
  headers: Record<string, string>;
  bodyText: string;
  durationMs: number;
}

export interface AssertionResult {
  type: string;
  passed: boolean;
  message: string;
}

export function parseJsonPath(path: string): Array<string | number> {
  const trimmed = path.trim();
  const normalized = trimmed.startsWith('$.') ? trimmed.slice(2) : trimmed === '$' ? '' : trimmed;
  if (!normalized) return [];
  const tokens: Array<string | number> = [];
  const re = /([^.\[\]]+)|\[(\d+)\]|\["([^"]+)"\]/g;
  let match: RegExpExecArray | null;
  let lastIndex = 0;
  while ((match = re.exec(normalized)) !== null) {
    if (match.index !== lastIndex && normalized.slice(lastIndex, match.index) !== '.') {
      throw new Error(`Invalid JSON path near "${normalized.slice(lastIndex)}" in "${path}"`);
    }
    if (match[1] !== undefined) tokens.push(match[1]);
    else if (match[2] !== undefined) tokens.push(Number(match[2]));
    else if (match[3] !== undefined) tokens.push(match[3]);
    lastIndex = re.lastIndex;
  }
  if (lastIndex < normalized.length && normalized.slice(lastIndex).replace(/^\./, '')) {
    throw new Error(`Invalid JSON path syntax: "${path}"`);
  }
  return tokens;
}

export function getByJsonPath(value: unknown, path: string): { found: boolean; value: unknown } {
  const tokens = parseJsonPath(path);
  let current: unknown = value;
  for (const token of tokens) {
    if (typeof token === 'number') {
      if (!Array.isArray(current) || token >= current.length) return { found: false, value: undefined };
      current = current[token];
    } else {
      if (!current || typeof current !== 'object' || Array.isArray(current))
        return { found: false, value: undefined };
      if (!(token in (current as Record<string, unknown>))) return { found: false, value: undefined };
      current = (current as Record<string, unknown>)[token];
    }
  }
  return { found: true, value: current };
}

export function evaluateAssertions(target: AssertionTarget, specs: AssertionSpec[]): AssertionResult[] {
  const results: AssertionResult[] = [];
  for (const spec of specs) {
    switch (spec.type) {
      case 'status': {
        const expectedList = Array.isArray(spec.expected) ? spec.expected : [spec.expected];
        const actual = target.status;
        const passed = actual !== null && expectedList.includes(actual);
        results.push({
          type: 'status',
          passed,
          message: passed
            ? `HTTP status ${actual} matches ${expectedList.join(', ')}`
            : `Expected HTTP status ${expectedList.join(' or ')}, received ${actual ?? 'no response'}`,
        });
        break;
      }
      case 'bodyContains': {
        const passed = target.bodyText.includes(spec.value);
        results.push({
          type: 'bodyContains',
          passed,
          message: passed
            ? `Body contains expected text (${spec.value.length} chars)`
            : `Body does not contain "${spec.value.slice(0, 80)}". Body preview: ${truncate(target.bodyText, 160)}`,
        });
        break;
      }
      case 'jsonPath': {
        results.push(evaluateJsonPath(target, spec));
        break;
      }
      case 'responseTime': {
        const passed = target.durationMs <= spec.belowMs;
        results.push({
          type: 'responseTime',
          passed,
          message: passed
            ? `Response time ${formatDurationMs(target.durationMs)} is below ${formatDurationMs(spec.belowMs)}`
            : `Response time ${formatDurationMs(target.durationMs)} exceeded max ${formatDurationMs(spec.belowMs)}`,
        });
        break;
      }
      case 'header': {
        const headerValue = target.headers[spec.name.toLowerCase()];
        let passed = headerValue !== undefined;
        let reason = passed ? `Header ${spec.name} present` : `Missing header ${spec.name}`;
        if (passed && spec.equals !== undefined) {
          passed = headerValue === spec.equals;
          reason = passed
            ? `Header ${spec.name} equals expected value`
            : `Header ${spec.name}: expected "${spec.equals}", got "${headerValue}"`;
        } else if (passed && spec.contains !== undefined) {
          passed = headerValue.includes(spec.contains);
          reason = passed
            ? `Header ${spec.name} contains expected value`
            : `Header ${spec.name}: expected to contain "${spec.contains}", got "${headerValue}"`;
        }
        results.push({ type: 'header', passed, message: reason });
        break;
      }
      case 'schema': {
        let parsed: unknown;
        try {
          parsed = JSON.parse(target.bodyText);
        } catch {
          results.push({
            type: 'schema',
            passed: false,
            message: 'Expected JSON body for schema validation, but body is not valid JSON',
          });
          break;
        }
        const errors = validateJsonSchema(parsed, spec.schema);
        results.push({
          type: 'schema',
          passed: errors.length === 0,
          message:
            errors.length === 0 ? 'JSON schema matched' : `Schema mismatch: ${errors.slice(0, 3).join('; ')}`,
        });
        break;
      }
    }
  }
  return results;
}

function evaluateJsonPath(
  target: AssertionTarget,
  spec: Extract<AssertionSpec, { type: 'jsonPath' }>,
): AssertionResult {
  if (spec.operator === 'exists') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(target.bodyText);
    } catch {
      return {
        type: 'jsonPath',
        passed: false,
        message: `JSON path "${spec.path}" cannot be evaluated on non-JSON body`,
      };
    }
    const res = getByJsonPath(parsed, spec.path);
    return {
      type: 'jsonPath',
      passed: res.found,
      message: res.found
        ? `JSON path "${spec.path}" exists`
        : `Expected JSON path "${spec.path}" to exist, but it was missing`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(target.bodyText);
  } catch {
    return {
      type: 'jsonPath',
      passed: false,
      message: `Expected JSON body for path "${spec.path}", got non-JSON response`,
    };
  }
  const res = getByJsonPath(parsed, spec.path);
  if (!res.found) {
    return { type: 'jsonPath', passed: false, message: `JSON path "${spec.path}" not found in response` };
  }
  const actual = res.value;
  const op = spec.operator;
  let passed = false;
  switch (op) {
    case 'eq':
      passed = deepEqual(actual, spec.expected);
      break;
    case 'neq':
      passed = !deepEqual(actual, spec.expected);
      break;
    case 'gt':
      passed = typeof actual === 'number' && typeof spec.expected === 'number' && actual > spec.expected;
      break;
    case 'gte':
      passed = typeof actual === 'number' && typeof spec.expected === 'number' && actual >= spec.expected;
      break;
    case 'lt':
      passed = typeof actual === 'number' && typeof spec.expected === 'number' && actual < spec.expected;
      break;
    case 'lte':
      passed = typeof actual === 'number' && typeof spec.expected === 'number' && actual <= spec.expected;
      break;
    case 'contains':
      passed =
        (typeof actual === 'string' && typeof spec.expected === 'string' && actual.includes(spec.expected)) ||
        (Array.isArray(actual) && actual.some((item) => deepEqual(item, spec.expected)));
      break;
  }
  return {
    type: 'jsonPath',
    passed,
    message: passed
      ? `JSON path "${spec.path}" satisfied ${op}`
      : `JSON path "${spec.path}" expected ${op} ${shortJson(spec.expected)}, got ${shortJson(actual)}`,
  };
}

export function validateJsonSchema(value: unknown, schema: JsonSchemaLite, path = '$', depth = 0): string[] {
  if (depth > 32) return [`${path}: schema nesting exceeds depth limit`];
  const errors: string[] = [];
  if (schema.enum && !schema.enum.some((item) => deepEqual(item, value))) {
    errors.push(`${path}: value ${shortJson(value)} is not in enum`);
    return errors;
  }
  if (schema.type) {
    const actualType = jsonTypeOf(value);
    const matches =
      actualType === schema.type ||
      (schema.type === 'integer' && actualType === 'number' && Number.isInteger(value));
    if (!matches) {
      errors.push(`${path}: expected ${schema.type}, got ${actualType}`);
      return errors;
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum)
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum)
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: length ${value.length} < minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path}: length ${value.length} > maxLength ${schema.maxLength}`);
    }
  }
  if (schema.type === 'object' || schema.properties || schema.required) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      for (const req of schema.required ?? []) {
        if (!(req in obj)) errors.push(`${path}: missing required property "${req}"`);
      }
      for (const [key, subSchema] of Object.entries(schema.properties ?? {})) {
        if (key in obj) errors.push(...validateJsonSchema(obj[key], subSchema, `${path}.${key}`, depth + 1));
      }
    }
  }
  if (schema.items && Array.isArray(value)) {
    const checkCount = Math.min(value.length, 200);
    for (let i = 0; i < checkCount; i++) {
      errors.push(...validateJsonSchema(value[i], schema.items, `${path}[${i}]`, depth + 1));
      if (errors.length > 20) break;
    }
  }
  return errors;
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function shortJson(value: unknown): string {
  const s = JSON.stringify(value) ?? String(value);
  return s.length > 100 ? `${s.slice(0, 97)}...` : s;
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/[\r\n]+/g, ' ');
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}
