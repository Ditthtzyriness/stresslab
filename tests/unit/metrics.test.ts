import { describe, expect, it } from 'vitest';
import { LatencyHistogram } from '../../src/metrics/histogram.js';
import { MetricsCollector } from '../../src/metrics/collector.js';
import { TimeSeriesBuffer } from '../../src/metrics/time-series.js';

describe('LatencyHistogram (bounded memory, real samples)', () => {
  it('computes percentiles close to exact sorted-array oracle with fixed memory', () => {
    const h = new LatencyHistogram();
    const samples: number[] = [];
    let seed = 42;
    const rand = (): number => {
      seed = (seed * 1664525 + 1013904223) % 2 ** 32;
      return seed / 2 ** 32;
    };
    for (let i = 0; i < 50_000; i++) {
      const v = 1 + rand() * 1500;
      samples.push(v);
      h.record(v);
    }
    samples.sort((a, b) => a - b);
    const exact = (p: number): number => samples[Math.ceil((p / 100) * samples.length) - 1];
    for (const p of [50, 90, 95, 99]) {
      const got = h.percentile(p)!;
      const exp = exact(p);
      expect(Math.abs(got - exp) / exp).toBeLessThan(0.02);
    }
    expect(h.totalCount).toBe(50_000);
    expect(h.summary().min).toBeCloseTo(Math.min(...samples), 1);
    expect(h.summary().max).toBeCloseTo(Math.max(...samples), 1);
    expect(h.byteSize).toBeLessThan(32 * 1024);
    expect(h.percentile(50)!).toBeLessThanOrEqual(h.percentile(95)!);
    expect(h.percentile(95)!).toBeLessThanOrEqual(h.percentile(99)!);
  });

  it('handles empty samples honestly as null metrics, never fabricated zeroes', () => {
    const h = new LatencyHistogram();
    expect(h.percentile(95)).toBeNull();
    expect(h.summary().mean).toBeNull();
  });
});

describe('MetricsCollector', () => {
  it('tracks mutually exclusive failure breakdown summing to failedRequests and separate cancels', () => {
    const c = new MetricsCollector({
      maxEndpointLabels: 5,
      timeseriesCapacity: 60,
      startEpochMs: Date.now(),
    });
    const now = Date.now();
    c.record({
      endpointLabel: 'GET /a',
      responseDurationMs: 10,
      status: 200,
      bytesReceived: 100,
      transportOk: true,
      assertionsPassed: true,
      errorKind: null,
      epochMs: now,
    });
    c.record({
      endpointLabel: 'GET /a',
      responseDurationMs: 20,
      status: 500,
      bytesReceived: 50,
      transportOk: true,
      assertionsPassed: true,
      errorKind: null,
      epochMs: now,
    });
    c.record({
      endpointLabel: 'GET /a',
      responseDurationMs: 15,
      status: 200,
      bytesReceived: 80,
      transportOk: true,
      assertionsPassed: false,
      errorKind: null,
      epochMs: now,
    });
    c.record({
      endpointLabel: 'GET /a',
      responseDurationMs: null,
      status: null,
      bytesReceived: 0,
      transportOk: false,
      assertionsPassed: false,
      errorKind: 'timeout',
      epochMs: now,
    });
    c.record({
      endpointLabel: 'GET /a',
      responseDurationMs: null,
      status: null,
      bytesReceived: 0,
      transportOk: false,
      assertionsPassed: false,
      errorKind: 'dns',
      epochMs: now,
    });
    c.record({
      endpointLabel: 'GET /a',
      responseDurationMs: null,
      status: null,
      bytesReceived: 0,
      transportOk: false,
      assertionsPassed: false,
      errorKind: 'cancelled',
      epochMs: now,
      cancelled: true,
    });

    const s = c.snapshot(1000);
    expect(s.totalRequests).toBe(5);
    expect(s.successRequests).toBe(1);
    expect(s.failedRequests).toBe(4);
    expect(s.cancelledRequests).toBe(1);
    const sumBreakdown = Object.values(s.errorBreakdown).reduce<number>((a, b) => a + Number(b), 0);
    expect(sumBreakdown).toBe(4);
    expect(s.latencySampleCount).toBe(3);
    expect(s.statusDistribution['200']).toBe(2);
    expect(s.statusDistribution['500']).toBe(1);
    expect(s.statusDistribution['network_error']).toBe(2);
  });

  it('enforces bounded endpoint label cardinality with overflow bucket', () => {
    const c = new MetricsCollector({
      maxEndpointLabels: 10,
      timeseriesCapacity: 60,
      startEpochMs: Date.now(),
    });
    for (let i = 0; i < 100; i++) {
      c.record({
        endpointLabel: `GET /users/${i}`,
        responseDurationMs: 5,
        status: 200,
        bytesReceived: 10,
        transportOk: true,
        assertionsPassed: true,
        errorKind: null,
        epochMs: Date.now(),
      });
    }
    const s = c.snapshot(1000);
    expect(s.endpoints.length).toBeLessThanOrEqual(10);
    expect(s.endpoints.some((e) => e.label === '__other_endpoints__')).toBe(true);
  });
});

describe('TimeSeriesBuffer ring bound', () => {
  it('keeps at most capacity windows and sorted chronologically', () => {
    const ts = new TimeSeriesBuffer(10);
    const base = 1_700_000_000_000;
    for (let s = 0; s < 50; s++) {
      ts.record(base + s * 1000, 10, false, 100);
    }
    const points = ts.points();
    expect(points.length).toBeLessThanOrEqual(10);
    for (let i = 1; i < points.length; i++) {
      expect(points[i].second).toBeGreaterThan(points[i - 1].second);
    }
  });
});
