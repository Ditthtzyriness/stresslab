import { describe, expect, it } from 'vitest';
import { evaluateAssertions, getByJsonPath, validateJsonSchema } from '../../src/assertions/engine.js';

describe('assertion engine', () => {
  const target = {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-request-id': 'abc-123' },
    bodyText: JSON.stringify({ token: 'tok-999', user: { id: 7, roles: ['admin', 'ops'] } }),
    durationMs: 42,
  };

  it('evaluates all supported assertion types with readable messages', () => {
    const res = evaluateAssertions(target, [
      { type: 'status', expected: 200 },
      { type: 'bodyContains', value: 'tok-999' },
      { type: 'jsonPath', path: '$.user.id', operator: 'eq', expected: 7 },
      { type: 'jsonPath', path: 'user.roles', operator: 'contains', expected: 'admin' },
      { type: 'responseTime', belowMs: 100 },
      { type: 'header', name: 'X-Request-Id', equals: 'abc-123' },
      {
        type: 'schema',
        schema: {
          type: 'object',
          required: ['token', 'user'],
          properties: { token: { type: 'string' }, user: { type: 'object' } },
        },
      },
    ]);
    expect(res).toHaveLength(7);
    expect(res.every((r) => r.passed)).toBe(true);
  });

  it('produces clear failure messages on mismatches', () => {
    const res = evaluateAssertions(target, [
      { type: 'status', expected: 201 },
      { type: 'responseTime', belowMs: 10 },
      { type: 'jsonPath', path: 'user.missing', operator: 'eq', expected: 1 },
    ]);
    expect(res.every((r) => !r.passed)).toBe(true);
    expect(res[0].message).toContain('Expected HTTP status 201');
    expect(res[2].message).toContain('user.missing');
  });

  it('parses JSON paths safely without code evaluation', () => {
    expect(getByJsonPath({ a: [{ b: 'x' }] }, '$.a[0].b')).toEqual({ found: true, value: 'x' });
    expect(getByJsonPath({ a: [{ b: 'x' }] }, 'a[5].b').found).toBe(false);
    expect(validateJsonSchema({ age: 1.5 }, { type: 'integer' }).length).toBe(1);
    expect(validateJsonSchema(2, { type: 'integer' }).length).toBe(0);
  });
});
