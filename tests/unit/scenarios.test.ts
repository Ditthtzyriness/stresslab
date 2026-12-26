import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vitest';
import { parseDurationMs, formatDurationMs } from '../../src/scenarios/duration.js';
import { parseScenarioObject } from '../../src/scenarios/loader.js';
import { buildStageTimeline, expectedArrivalsAt, sampleTargetUsers } from '../../src/scenarios/modes.js';

const PROMPT_YAML = `
name: website-performance
target: https://example.com
scenario:
  duration: 120s
  users:
    start: 5
    target: 100
    ramp_up: 30s
requests:
  - method: GET
    path: /
  - method: GET
    path: /api/health
thresholds:
  http_req_failed: 1%
  p95: 500ms
`;

describe('duration parser', () => {
  it('parses string and numeric durations accurately', () => {
    expect(parseDurationMs('120s')).toBe(120_000);
    expect(parseDurationMs('1m 30s')).toBe(90_000);
    expect(parseDurationMs('1h15m')).toBe(4_500_000);
    expect(parseDurationMs('500ms')).toBe(500);
    expect(parseDurationMs('1.5s')).toBe(1_500);
    expect(parseDurationMs(10)).toBe(10_000);
    expect(formatDurationMs(1500)).toBe('1.50s');
  });

  it('rejects malformed durations', () => {
    expect(() => parseDurationMs('banana')).toThrow();
    expect(() => parseDurationMs('10s junk')).toThrow();
    expect(() => parseDurationMs(-5)).toThrow();
  });
});

describe('scenario validation and normalization', () => {
  it('parses the reference YAML scenario with correct normalized units', () => {
    const spec = parseScenarioObject(parseYaml(PROMPT_YAML));
    expect(spec.name).toBe('website-performance');
    expect(spec.target).toBe('https://example.com');
    expect(spec.durationMs).toBe(120_000);
    expect(spec.users.rampUpMs).toBe(30_000);
    expect(spec.thresholds.maxFailureRatio).toBeCloseTo(0.01, 6);
    expect(spec.thresholds.maxP95Ms).toBe(500);
    expect(spec.scheduling).toBe('closed');
    expect(spec.requests).toHaveLength(2);
  });

  it('rejects unknown keys, conflicting body types, and invalid failure ratio numbers', () => {
    expect(() =>
      parseScenarioObject({
        name: 'x',
        target: 'https://example.com',
        unknownKey: 1,
        requests: [{ path: '/' }],
      }),
    ).toThrow(/Scenario validation failed/);
    expect(() =>
      parseScenarioObject({
        name: 'x',
        target: 'https://example.com',
        requests: [{ path: '/', json: { a: 1 }, body: 'raw' }],
      }),
    ).toThrow();
    expect(() =>
      parseScenarioObject({
        name: 'x',
        target: 'https://example.com',
        requests: [{ path: '/' }],
        thresholds: { http_req_failed: 5 },
      }),
    ).toThrow(/failure ratio/i);
  });

  it('rejects embedded credentials and non-http schemes in target URL', () => {
    expect(() =>
      parseScenarioObject({ name: 'x', target: 'ftp://example.com', requests: [{ path: '/' }] }),
    ).toThrow();
    expect(() =>
      parseScenarioObject({ name: 'x', target: 'https://user:pass@example.com', requests: [{ path: '/' }] }),
    ).toThrow(/Embedded credentials/);
  });
});

describe('mode timelines and scheduling integrals', () => {
  it('load timeline spans exact duration and interpolates ramp-up/down', () => {
    const spec = parseScenarioObject(parseYaml(PROMPT_YAML));
    const stages = buildStageTimeline(spec);
    expect(stages[0].endMs).toBe(30_000);
    expect(stages[stages.length - 1].endMs).toBe(120_000);
    expect(sampleTargetUsers(stages, 0)).toBe(5);
    expect(sampleTargetUsers(stages, 15_000)).toBeGreaterThan(5);
    expect(sampleTargetUsers(stages, 15_000)).toBeLessThan(100);
    expect(sampleTargetUsers(stages, 40_000)).toBe(100);
  });

  it('spike timeline rises then recovers to baseline; stress escalates across steps', () => {
    const spike = parseScenarioObject({
      name: 'sp',
      target: 'https://example.com',
      mode: 'spike',
      scenario: { duration: '60s', users: { start: 2, target: 50, ramp_up: '5s' } },
      requests: [{ path: '/' }],
    });
    const spikeStages = buildStageTimeline(spike);
    expect(spikeStages[0].toUsers).toBe(2);
    expect(sampleTargetUsers(spikeStages, 30_000)).toBe(50);
    expect(sampleTargetUsers(spikeStages, 59_000)).toBeLessThanOrEqual(5);
    expect(sampleTargetUsers(spikeStages, 60_000)).toBe(2);

    const stress = parseScenarioObject({
      name: 'st',
      target: 'https://example.com',
      mode: 'stress',
      scenario: { duration: '100s', users: { start: 10, target: 110, ramp_down: '10s' }, stress_steps: 5 },
      requests: [{ path: '/' }],
    });
    const stressStages = buildStageTimeline(stress);
    expect(stressStages[stressStages.length - 1].endMs).toBe(100_000);
    expect(stressStages.length).toBeGreaterThan(5);
  });

  it('computes exact expected arrivals integral for open pacing', () => {
    const spec = parseScenarioObject({
      name: 'o',
      target: 'https://example.com',
      scheduling: 'open',
      rate: 100,
      scenario: { duration: '10s', users: { start: 100, target: 100 } },
      requests: [{ path: '/' }],
    });
    const stages = buildStageTimeline(spec);
    // Flat users=100 -> flat 100 RPS for 10 seconds = 1000 expected arrivals.
    expect(expectedArrivalsAt(stages, 10_000)).toBeCloseTo(1000, 0);
    expect(expectedArrivalsAt(stages, 5_000)).toBeCloseTo(500, 0);
  });
});
