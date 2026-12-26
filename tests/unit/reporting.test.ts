import { describe, expect, it } from 'vitest';
import { renderCsvReport } from '../../src/reporting/csv.js';
import { renderHtmlReport } from '../../src/reporting/html.js';
import { renderJsonReport } from '../../src/reporting/json.js';
import type { RunReport } from '../../src/reporting/model.js';

function sampleReport(): RunReport {
  return {
    schemaVersion: '1.0.0',
    runId: 'run-1',
    scenarioName: '<script>alert(1)</script>',
    mode: 'smoke',
    schedulingModel: 'closed',
    target: 'http://127.0.0.1:8080',
    status: 'completed',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:05.000Z',
    durationMs: 5000,
    configured: { targetUsers: 5, durationMs: 5000, rampUpMs: 1000, rampDownMs: 500, rate: null },
    metrics: {
      totalRequests: 100,
      successRequests: 98,
      failedRequests: 2,
      cancelledRequests: 0,
      rps: 20,
      throughputBytesPerSec: 1024,
      errorRate: 0.02,
      latencyMs: { min: 1, max: 50, mean: 10, p50: 9, p90: 20, p95: 25, p99: 40 },
      responseBytes: { min: 10, max: 100, mean: 50, total: 5000 },
      statusCounts: { '200': 98, '500': 2 },
      errorBreakdown: { timeout: 0, dns: 0, tls: 0, connection: 0, safety_blocked: 0, assertion_failed: 0, http_error: 2, other: 0 },
      latencyBasis: 'http_responses_only',
    },
    timeSeries: [],
    endpoints: [],
    thresholdResults: [{ metric: 'http_req_failed', expression: '1%', actual: '2.00%', passed: false }],
    safety: { allowPrivate: true, authorizedConfirmed: true, maxUsersCap: 100, maxRpsCap: 100, maxDurationMs: 60000, emergencyStopTriggered: false, safetyViolationMessage: null },
    generator: {
      verdict: 'healthy',
      cpuPercentMean: 10,
      cpuPercentPeak: 20,
      rssMbPeak: 60,
      heapMbPeak: 30,
      eventLoopDelayP95Ms: 2,
      eventLoopDelayMaxMs: 5,
      notes: [],
    },
    assertions: { total: 100, passed: 100, failed: 0, failureSamples: [] },
    environment: { nodeVersion: process.version, platform: process.platform, arch: process.arch, cpus: 4 },
    warnings: [],
    ...({} as Record<string, never>),
  } as unknown as RunReport;
}

describe('report renderers', () => {
  it('HTML escapes user strings and contains 13 sections', () => {
    const html = renderHtmlReport(sampleReport());
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect((html.match(/<h2>\d+\./g) || []).length).toBe(13);
  });

  it('JSON is valid and CSV escapes formula injection', () => {
    const json = JSON.parse(renderJsonReport(sampleReport())) as RunReport;
    expect(json.runId).toBe('run-1');
    const r = sampleReport();
    r.endpoints = [{ method: '=cmd', path: '+evil', count: 1, failures: 0, p50Ms: null, p95Ms: null, meanMs: 1 } as never];
    const csv = renderCsvReport(r);
    expect(csv).toContain("'=cmd");
  });

  it('renders Not available for missing values', () => {
    const r = sampleReport();
    r.metrics.latencyMs.p99 = null;
    const html = renderHtmlReport(r);
    expect(html).toContain('Not available');
  });
});
