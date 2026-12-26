import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseScenarioObject, type ScenarioSpec } from '../../src/scenarios/loader.js';
import { LoadTestRunner } from '../../src/engine/runner.js';
import { DEFAULT_CONFIG } from '../../src/config/schema.js';
import { AppError } from '../../src/core/errors.js';
import { startFixtureServer, type FixtureServer } from '../fixtures/http-server.js';

let server: FixtureServer;
let tmpDir: string;

beforeAll(async () => {
  server = await startFixtureServer();
  tmpDir = mkdtempSync(join(tmpdir(), 'stresslab-engine-it-'));
});
afterAll(async () => {
  await server.close();
  rmSync(tmpDir, { recursive: true, force: true });
});
beforeEach(() => {
  server.state.maxConcurrentActive = 0;
});

function makeRunner(stopName = 'stop.flag', onProgress?: never): LoadTestRunner {
  return new LoadTestRunner({
    appConfig: DEFAULT_CONFIG,
    emergencyStopFile: join(tmpDir, stopName),
    allowPrivateOverride: true,
    bindSignals: false,
    gracefulDrainMs: 800,
    onProgress,
  });
}

describe('LoadTestRunner (real concurrent engine against local fixture)', () => {
  it('runs closed virtual-user model and measures real latency, RPS, and generator metrics', async () => {
    const spec: ScenarioSpec = parseScenarioObject({
      name: 'closed-load',
      target: server.baseUrl,
      scenario: { duration: '2s', users: { start: 2, target: 8, ramp_up: '500ms' } },
      requests: [{ method: 'GET', path: '/ok', assertions: [{ type: 'status', expected: 200 }] }],
      thresholds: { http_req_failed: '1%', p95: '5s' },
    });
    const runner = makeRunner('s1.flag');
    const report = await runner.run(spec);
    expect(report.status).toBe('completed');
    expect(report.schedulingModel).toBe('closed-virtual-users');
    expect(report.metrics.totalRequests).toBeGreaterThan(50);
    expect(report.metrics.failedRequests).toBe(0);
    expect(report.metrics.successRate).toBe(100);
    expect(report.metrics.rps).toBeGreaterThan(10);
    expect(report.metrics.latencyMs.p95).toBeGreaterThan(0);
    expect(report.metrics.latencyMs.p95!).toBeLessThan(5000);
    expect(report.generator.peakRssMb).toBeGreaterThan(10);
    expect(report.generator.eventLoopDelayAvailable).toBe(true);
    expect(report.thresholds.every((t) => t.passed)).toBe(true);
  });

  it('executes sequential workflows with variable extraction across steps (login -> authenticated /me)', async () => {
    const spec = parseScenarioObject({
      name: 'auth-flow',
      target: server.baseUrl,
      scenario: { duration: '1.5s', users: { start: 4, target: 4 } },
      requests: [
        {
          name: 'login',
          method: 'POST',
          path: '/login',
          extract: [{ name: 'token', from: 'json', path: 'token' }],
        },
        {
          name: 'me',
          method: 'GET',
          path: '/me',
          auth: { type: 'bearer', token: '{{token}}' },
          assertions: [
            { type: 'status', expected: 200 },
            { type: 'jsonPath', path: 'authenticated', expected: true },
          ],
        },
      ],
    });
    const report = await makeRunner('s2.flag').run(spec);
    expect(report.metrics.totalRequests).toBeGreaterThan(10);
    expect(report.metrics.failedRequests).toBe(0);
    const meStats = report.metrics.endpoints.find((e) => e.label.startsWith('GET /me'));
    expect(meStats).toBeDefined();
    expect(meStats!.failed).toBe(0);
  });

  it('applies bounded backpressure in open arrival-rate mode without queuing unboundedly', async () => {
    // Target endpoint takes ~200ms per request and open model max in-flight is 3 -> max ~15 RPS.
    // Requesting 150 RPS must drop arrivals (backpressure) rather than build a giant queue.
    const spec = parseScenarioObject({
      name: 'open-backpressure',
      target: server.baseUrl,
      scheduling: 'open',
      rate: 150,
      scenario: { duration: '2s', users: { start: 3, target: 3 } },
      requests: [{ method: 'GET', path: '/slow?ms=200' }],
    });
    const report = await makeRunner('s3.flag').run(spec);
    expect(report.schedulingModel).toBe('open-arrival-rate');
    // Without backpressure, naive queuing would dispatch 300 requests; bounded model dispatches far fewer.
    expect(report.scheduler.droppedArrivals).toBeGreaterThan(0);
    expect(report.metrics.totalRequests).toBeLessThan(80);
    expect(report.metrics.totalRequests).toBeGreaterThan(5);
    expect(report.warnings.join(' ')).toMatch(/backpressure/i);
  });

  it('marks threshold_failed when thresholds are exceeded (CI gate signal)', async () => {
    const spec = parseScenarioObject({
      name: 'strict-threshold',
      target: server.baseUrl,
      scenario: { duration: '1s', users: { start: 2, target: 2 } },
      requests: [{ method: 'GET', path: '/slow?ms=120' }],
      thresholds: { p95: '20ms' },
    });
    const report = await makeRunner('s4.flag').run(spec);
    expect(report.status).toBe('threshold_failed');
    expect(report.thresholds[0].passed).toBe(false);
  });

  it('stops on external emergency-stop sentinel file promptly', async () => {
    const stopFile = join(tmpDir, 'emergency.flag');
    const spec = parseScenarioObject({
      name: 'emergency-test',
      target: server.baseUrl,
      scenario: { duration: '20s', users: { start: 5, target: 5 } },
      requests: [{ method: 'GET', path: '/ok' }],
    });
    const runner = new LoadTestRunner({
      appConfig: DEFAULT_CONFIG,
      emergencyStopFile: stopFile,
      allowPrivateOverride: true,
      bindSignals: false,
    });
    const p = runner.run(spec);
    await new Promise((r) => setTimeout(r, 600));
    writeFileSync(stopFile, 'STOP', 'utf8');
    const report = await p;
    expect(report.status).toBe('emergency_stopped');
    expect(report.durationMs).toBeLessThan(5_000);
    expect(report.metrics.totalRequests).toBeGreaterThan(0);
  });

  it('refuses private target when private access is not opted in', async () => {
    const spec = parseScenarioObject({
      name: 'blocked-private',
      target: server.baseUrl,
      scenario: { duration: '1s' },
      requests: [{ path: '/ok' }],
    });
    const runner = new LoadTestRunner({
      appConfig: DEFAULT_CONFIG,
      emergencyStopFile: join(tmpDir, 'no.flag'),
      allowPrivateOverride: false,
      bindSignals: false,
    });
    await expect(runner.run(spec)).rejects.toBeInstanceOf(AppError);
    await expect(runner.run(spec)).rejects.toMatchObject({ exitCode: 3 });
  });
});
