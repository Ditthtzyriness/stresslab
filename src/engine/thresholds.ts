import type { NormalizedThresholds } from '../scenarios/loader.js';
import type { MetricsSnapshot } from '../metrics/collector.js';
import type { ThresholdResult } from '../reporting/model.js';

export function evaluateThresholds(
  thresholds: NormalizedThresholds,
  metrics: MetricsSnapshot,
): ThresholdResult[] {
  const results: ThresholdResult[] = [];
  const eps = 1e-9;

  if (thresholds.maxFailureRatio !== null) {
    const targetRatio = thresholds.maxFailureRatio;
    const ratio = metrics.totalRequests > 0 ? metrics.failedRequests / metrics.totalRequests : null;
    const passed = ratio !== null && ratio <= targetRatio + eps;
    results.push({
      name: 'http_req_failed',
      target: `<= ${(targetRatio * 100).toFixed(2)}%`,
      actual:
        ratio !== null
          ? `${(ratio * 100).toFixed(2)}% (${metrics.failedRequests}/${metrics.totalRequests})`
          : 'n/a (0 requests)',
      passed,
      detail: passed ? 'Failure ratio within threshold' : 'Failure ratio exceeded threshold',
    });
  }

  const latencyChecks: Array<[string, number | null, number | null]> = [
    ['p50', metrics.latencyMs.p50, thresholds.maxP50Ms],
    ['p90', metrics.latencyMs.p90, thresholds.maxP90Ms],
    ['p95', metrics.latencyMs.p95, thresholds.maxP95Ms],
    ['p99', metrics.latencyMs.p99, thresholds.maxP99Ms],
    ['avg', metrics.latencyMs.mean, thresholds.maxAvgMs],
  ];
  for (const [label, actualVal, targetVal] of latencyChecks) {
    if (targetVal === null) continue;
    const passed = actualVal !== null && actualVal <= targetVal + eps;
    results.push({
      name: label,
      target: `<= ${targetVal}ms`,
      actual: actualVal !== null ? `${actualVal}ms` : 'n/a (no HTTP responses)',
      passed,
      detail: passed ? `${label} latency within budget` : `${label} latency budget exceeded or no samples`,
    });
  }

  if (thresholds.minRps !== null) {
    const passed = metrics.rps >= thresholds.minRps;
    results.push({
      name: 'min_rps',
      target: `>= ${thresholds.minRps} req/s`,
      actual: `${metrics.rps} req/s`,
      passed,
      detail: passed
        ? 'Achieved throughput meets minimum RPS'
        : 'Achieved throughput below required minimum RPS',
    });
  }

  return results;
}
