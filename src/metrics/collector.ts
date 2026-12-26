import { LatencyHistogram, round2, type LatencySummary } from './histogram.js';
import { TimeSeriesBuffer, type TimeSeriesPoint } from './time-series.js';

export interface AttemptRecord {
  endpointLabel: string;
  /** Measured total request duration for HTTP responses; null for transport failures. */
  responseDurationMs: number | null;
  status: number | null;
  bytesReceived: number;
  transportOk: boolean;
  assertionsPassed: boolean;
  errorKind: string | null;
  epochMs: number;
  isRetry?: boolean;
  cancelled?: boolean;
}

export interface ErrorBreakdown {
  timeout: number;
  dns: number;
  tls: number;
  connection: number;
  safety_blocked: number;
  assertion_failed: number;
  http_error: number;
  other: number;
}

export interface EndpointStats {
  label: string;
  requests: number;
  failed: number;
  failureRate: number;
  rps: number | null;
  latencyMs: LatencySummary;
}

export interface MetricsSnapshot {
  totalRequests: number;
  successRequests: number;
  failedRequests: number;
  cancelledRequests: number;
  retryAttempts: number;
  successRate: number | null;
  failureRate: number | null;
  rps: number;
  targetThroughputBps: number | null;
  bytesReceived: number;
  avgResponseBytes: number | null;
  minResponseBytes: number | null;
  maxResponseBytes: number | null;
  timeoutCount: number;
  dnsErrors: number;
  tlsErrors: number;
  connectionErrors: number;
  assertionFailureCount: number;
  latencySampleCount: number;
  latencyMs: LatencySummary;
  statusDistribution: Record<string, number>;
  errorBreakdown: ErrorBreakdown;
  endpoints: EndpointStats[];
  timeSeries: TimeSeriesPoint[];
  latencyDistribution: Array<{ label: string; fromMs: number; toMs: number; count: number }>;
}

interface MutableEndpoint {
  label: string;
  requests: number;
  failed: number;
  bytes: number;
  histogram: LatencyHistogram;
}

const OVERFLOW_LABEL = '__other_endpoints__';

export class MetricsCollector {
  private readonly histogram = new LatencyHistogram();
  private readonly timeSeries: TimeSeriesBuffer;
  private readonly endpoints = new Map<string, MutableEndpoint>();
  private readonly statusDistribution = new Map<string, number>();

  private total = 0;
  private success = 0;
  private failed = 0;
  private cancelled = 0;
  private retries = 0;
  private bytes = 0;
  private minBytes = Number.POSITIVE_INFINITY;
  private maxBytes = 0;
  private responseCount = 0;
  private timeoutCount = 0;
  private dnsErrors = 0;
  private tlsErrors = 0;
  private connectionErrors = 0;
  private safetyBlocked = 0;
  private assertionFailures = 0;
  private otherErrors = 0;
  private readonly breakdown: ErrorBreakdown = {
    timeout: 0,
    dns: 0,
    tls: 0,
    connection: 0,
    safety_blocked: 0,
    assertion_failed: 0,
    http_error: 0,
    other: 0,
  };

  constructor(
    private readonly options: {
      maxEndpointLabels: number;
      timeseriesCapacity: number;
      startEpochMs: number;
      endEpochMs?: () => number;
    },
  ) {
    this.timeSeries = new TimeSeriesBuffer(options.timeseriesCapacity);
  }

  record(attempt: AttemptRecord): void {
    if (attempt.isRetry) this.retries += 1;

    if (attempt.cancelled || attempt.errorKind === 'cancelled') {
      this.cancelled += 1;
      this.timeSeries.record(attempt.epochMs, attempt.responseDurationMs, false, 0);
      return;
    }

    this.total += 1;
    const ep = this.endpointFor(attempt.endpointLabel);
    ep.requests += 1;
    ep.bytes += attempt.bytesReceived;

    this.timeSeries.record(
      attempt.epochMs,
      attempt.responseDurationMs,
      !attempt.transportOk || !attempt.assertionsPassed || (attempt.status !== null && attempt.status >= 400),
      attempt.bytesReceived,
    );

    if (attempt.transportOk && attempt.responseDurationMs !== null) {
      this.responseCount += 1;
      this.histogram.record(attempt.responseDurationMs);
      ep.histogram.record(attempt.responseDurationMs);
      this.bytes += attempt.bytesReceived;
      if (attempt.bytesReceived < this.minBytes) this.minBytes = attempt.bytesReceived;
      if (attempt.bytesReceived > this.maxBytes) this.maxBytes = attempt.bytesReceived;
      const statusKey = String(attempt.status ?? 0);
      this.statusDistribution.set(statusKey, (this.statusDistribution.get(statusKey) ?? 0) + 1);
    } else {
      const statusKey = 'network_error';
      this.statusDistribution.set(statusKey, (this.statusDistribution.get(statusKey) ?? 0) + 1);
    }

    const isHttpError = attempt.status !== null && attempt.status >= 400;
    const isSuccess = attempt.transportOk && attempt.assertionsPassed && !isHttpError;

    if (isSuccess) {
      this.success += 1;
    } else {
      this.failed += 1;
      ep.failed += 1;
      // Mutually exclusive primary failure category so breakdown sums to failedRequests.
      if (!attempt.transportOk) {
        switch (attempt.errorKind) {
          case 'timeout':
            this.timeoutCount += 1;
            this.breakdown.timeout += 1;
            break;
          case 'dns':
            this.dnsErrors += 1;
            this.breakdown.dns += 1;
            break;
          case 'tls':
            this.tlsErrors += 1;
            this.breakdown.tls += 1;
            break;
          case 'safety_blocked':
          case 'redirect_blocked':
            this.safetyBlocked += 1;
            this.breakdown.safety_blocked += 1;
            break;
          case 'connection_refused':
          case 'connection_reset':
          case 'connection':
            this.connectionErrors += 1;
            this.breakdown.connection += 1;
            break;
          default:
            this.otherErrors += 1;
            this.breakdown.other += 1;
            break;
        }
      } else if (!attempt.assertionsPassed) {
        this.assertionFailures += 1;
        this.breakdown.assertion_failed += 1;
      } else if (isHttpError) {
        this.breakdown.http_error += 1;
      } else {
        this.otherErrors += 1;
        this.breakdown.other += 1;
      }
    }
  }

  snapshot(elapsedMs?: number): MetricsSnapshot {
    const now = this.options.endEpochMs?.() ?? Date.now();
    const elapsed = elapsedMs ?? Math.max(1, now - this.options.startEpochMs);
    const seconds = Math.max(elapsed / 1000, 0.000001);
    const statusDist: Record<string, number> = {};
    for (const [k, v] of [...this.statusDistribution.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      statusDist[k] = v;
    }
    const endpoints: EndpointStats[] = [...this.endpoints.values()]
      .sort((a, b) => b.requests - a.requests)
      .map((ep) => ({
        label: ep.label,
        requests: ep.requests,
        failed: ep.failed,
        failureRate: ep.requests > 0 ? round2((ep.failed / ep.requests) * 100) : 0,
        rps: round2(ep.requests / seconds),
        latencyMs: ep.histogram.summary(),
      }));

    return {
      totalRequests: this.total,
      successRequests: this.success,
      failedRequests: this.failed,
      cancelledRequests: this.cancelled,
      retryAttempts: this.retries,
      successRate: this.total > 0 ? round2((this.success / this.total) * 100) : null,
      failureRate: this.total > 0 ? round2((this.failed / this.total) * 100) : null,
      rps: round2(this.total / seconds),
      targetThroughputBps: this.responseCount > 0 ? Math.round(this.bytes / seconds) : null,
      bytesReceived: this.bytes,
      avgResponseBytes: this.responseCount > 0 ? Math.round(this.bytes / this.responseCount) : null,
      minResponseBytes: this.responseCount > 0 ? this.minBytes : null,
      maxResponseBytes: this.responseCount > 0 ? this.maxBytes : null,
      timeoutCount: this.timeoutCount,
      dnsErrors: this.dnsErrors,
      tlsErrors: this.tlsErrors,
      connectionErrors: this.connectionErrors,
      assertionFailureCount: this.assertionFailures,
      latencySampleCount: this.responseCount,
      latencyMs: this.histogram.summary(),
      statusDistribution: statusDist,
      errorBreakdown: { ...this.breakdown },
      endpoints,
      timeSeries: this.timeSeries.points(),
      latencyDistribution: this.histogram.distributionBars(24),
    };
  }

  private endpointFor(label: string): MutableEndpoint {
    const key = label || 'default';
    const existing = this.endpoints.get(key);
    if (existing) return existing;
    if (this.endpoints.size >= this.options.maxEndpointLabels - 1 && this.options.maxEndpointLabels > 1) {
      const overflow = this.endpoints.get(OVERFLOW_LABEL);
      if (overflow) return overflow;
      const created: MutableEndpoint = {
        label: OVERFLOW_LABEL,
        requests: 0,
        failed: 0,
        bytes: 0,
        histogram: new LatencyHistogram(),
      };
      this.endpoints.set(OVERFLOW_LABEL, created);
      return created;
    }
    const created: MutableEndpoint = {
      label: key,
      requests: 0,
      failed: 0,
      bytes: 0,
      histogram: new LatencyHistogram(),
    };
    this.endpoints.set(key, created);
    return created;
  }
}
