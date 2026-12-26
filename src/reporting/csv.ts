import type { LoadRunReport } from './model.js';

export interface CsvBundle {
  summary: string;
  timeseries: string;
  endpoints: string;
}

export function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return '';
  const s =
    typeof value === 'string'
      ? value
      : typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint'
        ? String(value)
        : (JSON.stringify(value) ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function csvRows(rows: unknown[][]): string {
  return rows.map((r) => r.map(csvEscape).join(',')).join('\r\n') + '\r\n';
}

export function renderCsvReports(report: LoadRunReport): CsvBundle {
  const m = report.metrics;
  const l = m.latencyMs;
  const g = report.generator;

  const summaryRows: unknown[][] = [
    ['metric', 'value', 'unit_or_note'],
    ['run_id', report.id, ''],
    ['scenario_name', report.scenarioName, ''],
    ['mode', report.mode, ''],
    ['target', report.target, ''],
    ['status', report.status, ''],
    ['started_at', report.startedAt, 'ISO8601'],
    ['ended_at', report.endedAt, 'ISO8601'],
    ['duration_ms', report.durationMs, 'ms'],
    ['scheduling_model', report.schedulingModel, ''],
    ['total_requests', m.totalRequests, 'HTTP attempts excluding cancelled'],
    ['success_requests', m.successRequests, ''],
    ['failed_requests', m.failedRequests, ''],
    ['cancelled_requests', m.cancelledRequests, ''],
    ['retry_attempts', m.retryAttempts, ''],
    ['success_rate_percent', m.successRate, '%'],
    ['failure_rate_percent', m.failureRate, '%'],
    ['achieved_rps', m.rps, 'req/s'],
    ['throughput_bytes_per_sec', m.targetThroughputBps, 'bytes/s'],
    ['latency_sample_count', m.latencySampleCount, 'HTTP responses'],
    ['latency_min_ms', l.min, 'ms'],
    ['latency_avg_ms', l.mean, 'ms'],
    ['latency_max_ms', l.max, 'ms'],
    ['latency_p50_ms', l.p50, 'ms'],
    ['latency_p90_ms', l.p90, 'ms'],
    ['latency_p95_ms', l.p95, 'ms'],
    ['latency_p99_ms', l.p99, 'ms'],
    ['timeout_count', m.timeoutCount, ''],
    ['dns_errors', m.dnsErrors, ''],
    ['tls_errors', m.tlsErrors, ''],
    ['connection_errors', m.connectionErrors, ''],
    ['assertion_failures', m.assertionFailureCount, ''],
    ['response_bytes_total', m.bytesReceived, 'bytes'],
    ['response_bytes_avg', m.avgResponseBytes, 'bytes'],
    ['response_bytes_min', m.minResponseBytes, 'bytes'],
    ['response_bytes_max', m.maxResponseBytes, 'bytes'],
    ['dropped_arrivals', report.scheduler.droppedArrivals, 'open-model backpressure drops'],
    ['generator_peak_rss_mb', g.peakRssMb, 'MB'],
    ['generator_cpu_percent_one_core', g.cpuPercentOneCore, '%'],
    ['event_loop_delay_p95_ms', g.eventLoopDelayP95Ms, 'ms'],
    ['saturation_assessment', report.saturationAssessment.verdict, report.saturationAssessment.explanation],
  ];
  for (const [code, count] of Object.entries(m.statusDistribution)) {
    summaryRows.push([`status_${code}`, count, 'responses/attempts']);
  }

  const tsRows: unknown[][] = [
    ['epoch_second', 'requests', 'rps', 'errors', 'avg_latency_ms', 'max_latency_ms', 'bytes'],
  ];
  for (const p of m.timeSeries) {
    tsRows.push([p.second, p.requests, p.rps, p.errors, p.avgLatencyMs, p.maxLatencyMs, p.bytes]);
  }

  const epRows: unknown[][] = [
    [
      'endpoint',
      'requests',
      'failed',
      'failure_rate_percent',
      'rps',
      'p50_ms',
      'p95_ms',
      'p99_ms',
      'avg_ms',
      'min_ms',
      'max_ms',
    ],
  ];
  for (const e of m.endpoints) {
    epRows.push([
      e.label,
      e.requests,
      e.failed,
      e.failureRate,
      e.rps,
      e.latencyMs.p50,
      e.latencyMs.p95,
      e.latencyMs.p99,
      e.latencyMs.mean,
      e.latencyMs.min,
      e.latencyMs.max,
    ]);
  }

  return { summary: csvRows(summaryRows), timeseries: csvRows(tsRows), endpoints: csvRows(epRows) };
}
