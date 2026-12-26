import { describe, expect, it } from 'vitest';
import { renderHtmlReport } from '../../src/reporting/html.js';
import { renderCsvReports } from '../../src/reporting/csv.js';
import type { LoadRunReport } from '../../src/reporting/model.js';
import { evaluateThresholds } from '../../src/engine/thresholds.js';

function sampleReport(): LoadRunReport {
  return {
    schemaVersion: 1,
    id: 'run-1234',
    scenarioName: 'demo<script>alert("xss")</script>',
    mode: 'load',
    target: 'http://127.0.0.1:8080',
    targetHost: '127.0.0.1:8080',
    status: 'completed',
    startedAt: '2026-12-26T10:00:00.000Z',
    endedAt: '2026-12-26T10:00:10.000Z',
    durationMs: 10_000,
    schedulingModel: 'closed-virtual-users',
    configuration: { durationMs: 10_000, secretToken: 'should-never-leak' },
    metrics: {
      totalRequests: 100,
      successRequests: 98,
      failedRequests: 2,
      cancelledRequests: 0,
      retryAttempts: 1,
      successRate: 98,
      failureRate: 2,
      rps: 10,
      targetThroughputBps: 50_000,
      bytesReceived: 500_000,
      avgResponseBytes: 5000,
      minResponseBytes: 100,
      maxResponseBytes: 50_000,
      timeoutCount: 1,
      dnsErrors: 0,
      tlsErrors: 0,
      connectionErrors: 0,
      assertionFailureCount: 0,
      latencySampleCount: 100,
      latencyMs: { count: 100, min: 1, max: 50, mean: 5, p50: 4, p90: 8, p95: 10, p99: 20 },
      statusDistribution: { '200': 99, '500': 1, network_error: 1 },
      errorBreakdown: {
        timeout: 1,
        dns: 0,
        tls: 0,
        connection: 0,
        safety_blocked: 0,
        assertion_failed: 0,
        http_error: 1,
        other: 0,
      },
      endpoints: [
        {
          label: 'GET /api',
          requests: 100,
          failed: 2,
          failureRate: 2,
          rps: 10,
          latencyMs: { count: 100, min: 1, max: 50, mean: 5, p50: 4, p90: 8, p95: 10, p99: 20 },
        },
      ],
      timeSeries: [
        { second: 1000, requests: 10, errors: 0, bytes: 1000, avgLatencyMs: 4, maxLatencyMs: 10, rps: 10 },
        { second: 1001, requests: 12, errors: 1, bytes: 1200, avgLatencyMs: 5, maxLatencyMs: 12, rps: 12 },
      ],
      latencyDistribution: [{ label: '1–5ms', fromMs: 1, toMs: 5, count: 80 }],
    },
    generator: {
      peakRssMb: 80,
      finalRssMb: 78,
      peakHeapUsedMb: 40,
      cpuPercentOneCore: 45,
      cpuPercentMachine: 5.6,
      cpuCores: 8,
      eventLoopDelayMeanMs: null,
      eventLoopDelayP95Ms: null,
      eventLoopDelayMaxMs: null,
      eventLoopDelayAvailable: false,
      warnings: [],
    },
    thresholds: evaluateThresholds(
      {
        maxFailureRatio: 0.01,
        maxP50Ms: null,
        maxP90Ms: null,
        maxP95Ms: 50,
        maxP99Ms: null,
        maxAvgMs: null,
        minRps: 20,
      },
      {
        ...({
          latencyMs: { p50: 4, mean: 5 },
          rps: 10,
          failedRequests: 2,
          totalRequests: 100,
        } as LoadRunReport['metrics']),
      },
    ),
    warnings: ['Generator warning <b>bold</b>'],
    scheduler: { droppedArrivals: 0, maxSchedulerLagMs: 0, backpressureEvents: 0 },
    saturationAssessment: { verdict: 'healthy', explanation: 'All nominal' },
  };
}

describe('report rendering', () => {
  it('renders all 13 HTML sections, escapes XSS, and labels unavailable metrics', () => {
    const html = renderHtmlReport(sampleReport());
    for (let i = 1; i <= 13; i++) {
      expect(html).toContain(`${i}. `);
    }
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('Not available');
    expect(html).toContain('FAIL'); // thresholds below min_rps and >1% fail ratio
  });

  it('renders valid CSV with proper escaping and companion files content', () => {
    const csv = renderCsvReports(sampleReport());
    expect(csv.summary).toContain('metric,value,unit_or_note');
    expect(csv.summary).toContain('"demo<script>alert(""xss"")</script>"');
    expect(csv.timeseries.split('\r\n')[0]).toContain('epoch_second');
    expect(csv.endpoints).toContain('GET /api');
  });

  it('fails latency thresholds when zero HTTP responses exist', () => {
    const res = evaluateThresholds(
      {
        maxFailureRatio: null,
        maxP50Ms: null,
        maxP90Ms: null,
        maxP95Ms: 500,
        maxP99Ms: null,
        maxAvgMs: null,
        minRps: null,
      },
      { latencyMs: { p95: null } } as never,
    );
    expect(res[0].passed).toBe(false);
  });
});
