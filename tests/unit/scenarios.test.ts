import { describe, expect, it } from 'vitest';
import { parseDurationMs, formatDurationMs } from '../../src/scenarios/duration.js';
import { validateScenario } from '../../src/scenarios/loader.js';
import { interpolateString, extractByPath } from '../../src/scenarios/variables.js';

describe('scenario durations and variables', () => {
  it('parses durations and formats them', () => {
    expect(parseDurationMs('500ms')).toBe(500);
    expect(parseDurationMs('2s')).toBe(2000);
    expect(parseDurationMs('1.5m')).toBe(90000);
    expect(formatDurationMs(65000)).toBe('1m 5s');
  });

  it('interpolates variables and extracts JSON paths', () => {
    const ctx = { vars: { base: 'http://localhost', id: 42 } } as never;
    expect(interpolateString('{{base}}/users/{{id}}', ctx)).toBe('http://localhost/users/42');
    expect(extractByPath({ data: { items: [{ id: 'a1' }] } }, 'data.items[0].id')).toBe('a1');
  });

  it('enforces ramp_up + ramp_down <= duration', () => {
    expect(() =>
      validateScenario(
        { name: 'bad', target: 'http://127.0.0.1', scenario: { duration: '2s', ramp_up: '1s', ramp_down: '2s', users: { start: 1, target: 2 } }, requests: [{ method: 'GET', path: '/' }] },
        { allowPrivate: true, allowedPrivateHosts: [] },
      ),
    ).toThrow();
  });

  it('applies mode defaults', () => {
    const s = validateScenario({ name: 'smoke', mode: 'smoke', target: 'http://127.0.0.1:8080', requests: [{ method: 'GET', path: '/' }] }, { allowPrivate: true, allowedPrivateHosts: [] });
    expect(s.scenario.users.target).toBe(3);
  });
});
