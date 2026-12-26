import type { LoadRunReport } from './model.js';

export function escapeHtml(value: unknown): string {
  const s =
    value === null || value === undefined
      ? ''
      : typeof value === 'string'
        ? value
        : typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : (JSON.stringify(value) ?? '');
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmt(value: number | null | undefined, unit = '', digits = 2): string {
  if (value === null || value === undefined || Number.isNaN(value)) return 'Not available';
  const factor = Math.pow(10, digits);
  const rounded = Math.round(value * factor) / factor;
  return `${rounded}${unit ? ` ${unit}` : ''}`;
}

function pct(value: number | null | undefined): string {
  return value === null || value === undefined ? 'Not available' : `${fmt(value, '', 2)}%`;
}

export function renderHtmlReport(report: LoadRunReport): string {
  const m = report.metrics;
  const l = m.latencyMs;
  const g = report.generator;
  const badgeColor =
    report.status === 'completed' ? '#16a34a' : report.status === 'interrupted' ? '#d97706' : '#dc2626';

  const rpsSvg = buildLineChart(
    m.timeSeries.map((p) => ({ label: String(p.second), value: p.rps })),
    'RPS',
  );
  const latDistSvg = buildBarChart(
    m.latencyDistribution.map((d) => ({ label: d.label, value: d.count })),
    'responses',
  );
  const statusBars = Object.entries(m.statusDistribution)
    .map(([status, count]) => {
      const width = m.totalRequests > 0 ? Math.max(1, Math.round((count / m.totalRequests) * 100)) : 0;
      return `<tr><td><code>${escapeHtml(status)}</code></td><td>${count}</td><td><div class="bar-track"><div class="bar-fill" style="width:${width}%"></div></div></td></tr>`;
    })
    .join('');

  const thresholdRows = report.thresholds.length
    ? report.thresholds
        .map(
          (t) =>
            `<tr><td>${escapeHtml(t.name)}</td><td>${escapeHtml(t.target)}</td><td>${escapeHtml(t.actual)}</td><td>${t.passed ? '<span class="pass">PASS</span>' : '<span class="fail">FAIL</span>'}</td></tr>`,
        )
        .join('')
    : `<tr><td colspan="4" class="muted">No thresholds configured for this scenario.</td></tr>`;

  const endpointRows = m.endpoints.length
    ? m.endpoints
        .map(
          (e) =>
            `<tr><td>${escapeHtml(e.label)}</td><td>${e.requests}</td><td>${e.failed}</td><td>${pct(e.failureRate)}</td><td>${fmt(e.rps, '')}</td><td>${fmt(e.latencyMs.p50, 'ms')}</td><td>${fmt(e.latencyMs.p95, 'ms')}</td><td>${fmt(e.latencyMs.p99, 'ms')}</td></tr>`,
        )
        .join('')
    : '<tr><td colspan="8" class="muted">No endpoint data collected.</td></tr>';

  const warningsHtml = report.warnings.length
    ? `<ul class="warnings">${report.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>`
    : '<p class="muted">No warnings recorded.</p>';

  const configJson = escapeHtml(JSON.stringify(report.configuration, null, 2));
  const errorRows = Object.entries(m.errorBreakdown)
    .map(([k, v]) => `<tr><td>${escapeHtml(k.replace(/_/g, ' '))}</td><td>${v}</td></tr>`)
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>STRESSLAB Report — ${escapeHtml(report.scenarioName)}</title>
<style>
:root{color-scheme:dark;--bg:#0f172a;--panel:#1e293b;--panel2:#172033;--line:#334155;--text:#e2e8f0;--muted:#94a3b8;--accent:#38bdf8}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.wrap{max-width:1160px;margin:0 auto;padding:28px 20px 64px}
header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:16px;border-bottom:1px solid var(--line);padding-bottom:20px;margin-bottom:24px}
h1{margin:0 0 4px;font-size:26px;letter-spacing:-0.02em}
h2{margin:0 0 14px;font-size:16px;color:var(--accent);font-weight:600}
.sub{color:var(--muted);font-size:13px}
.badge{display:inline-block;padding:5px 12px;border-radius:999px;color:#fff;font-weight:700;font-size:12px;background:${badgeColor};letter-spacing:.04em;text-transform:uppercase}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-bottom:16px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px}
.card .k{color:var(--muted);font-size:12px;margin-bottom:4px}
.card .v{font-size:22px;font-weight:700;font-variant-numeric:tabular-nums}
section{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:18px;margin-bottom:18px}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600;font-size:12px}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
pre{background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:12px;overflow-x:auto;font-size:12px;max-height:360px}
.muted{color:var(--muted)}
.pass{color:#4ade80;font-weight:700}.fail{color:#f87171;font-weight:700}
.bar-track{background:var(--panel2);height:10px;border-radius:6px;overflow:hidden;min-width:120px}
.bar-fill{height:100%;background:var(--accent)}
.warnings{margin:0;padding-left:20px;color:#fcd34d}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:16px}
@media(max-width:800px){.cols{grid-template-columns:1fr}}
.note{font-size:12px;color:var(--muted);margin-top:8px}
footer{color:var(--muted);font-size:12px;text-align:center;margin-top:24px}
svg{max-width:100%;height:auto;display:block}
</style>
</head>
<body>
<div class="wrap">
<header>
  <div>
    <h1>STRESSLAB Performance Report</h1>
    <div class="sub">${escapeHtml(report.scenarioName)} &middot; Run <code>${escapeHtml(report.id)}</code></div>
    <div class="sub">${escapeHtml(report.startedAt)} &rarr; ${escapeHtml(report.endedAt)} (${fmt(report.durationMs / 1000, 's')})</div>
  </div>
  <span class="badge">${escapeHtml(report.status.replace(/_/g, ' '))}</span>
</header>

<section>
  <h2>1. Test Overview</h2>
  <div class="grid">
    <div class="card"><div class="k">Mode</div><div class="v">${escapeHtml(report.mode)}</div></div>
    <div class="card"><div class="k">Scheduling Model</div><div class="v" style="font-size:16px">${escapeHtml(report.schedulingModel)}</div></div>
    <div class="card"><div class="k">Total Requests (attempts)</div><div class="v">${m.totalRequests}</div></div>
    <div class="card"><div class="k">Achieved Throughput</div><div class="v">${fmt(m.rps, 'req/s')}</div></div>
  </div>
</section>

<section>
  <h2>2. Test Configuration</h2>
  <pre>${configJson}</pre>
</section>

<section>
  <h2>3. Target Information</h2>
  <table>
    <tr><th>Target URL</th><td><code>${escapeHtml(report.target)}</code></td></tr>
    <tr><th>Target Host</th><td>${escapeHtml(report.targetHost)}</td></tr>
    <tr><th>Private Targets Allowed</th><td>${escapeHtml(String(report.configuration['safety'] ? (report.configuration['safety'] as Record<string, unknown>)['allowPrivate'] : false))}</td></tr>
  </table>
</section>

<section>
  <h2>4. Requests Volume</h2>
  <div class="grid">
    <div class="card"><div class="k">Successful</div><div class="v">${m.successRequests}</div></div>
    <div class="card"><div class="k">Failed</div><div class="v">${m.failedRequests}</div></div>
    <div class="card"><div class="k">Cancelled (interrupted/stop)</div><div class="v">${m.cancelledRequests}</div></div>
    <div class="card"><div class="k">Retry Attempts</div><div class="v">${m.retryAttempts}</div></div>
  </div>
</section>

<section>
  <h2>5. Success and Failure Rates</h2>
  <div class="grid">
    <div class="card"><div class="k">Success Rate</div><div class="v">${pct(m.successRate)}</div></div>
    <div class="card"><div class="k">Failure Rate</div><div class="v">${pct(m.failureRate)}</div></div>
    <div class="card"><div class="k">Throughput (bytes/s)</div><div class="v">${fmt(m.targetThroughputBps, 'B/s', 0)}</div></div>
  </div>
  <div class="note">Latency percentiles are measured on completed HTTP responses (sample count: ${m.latencySampleCount}); network timeouts/DNS failures are reported separately as errors so 30s timeouts do not distort HTTP response-time percentiles.</div>
</section>

<section>
  <h2>6. Latency Distribution</h2>
  ${latDistSvg}
</section>

<section>
  <h2>7. Percentiles &amp; Latency Summary (ms)</h2>
  <div class="grid">
    <div class="card"><div class="k">P50</div><div class="v">${fmt(l.p50, 'ms')}</div></div>
    <div class="card"><div class="k">P90</div><div class="v">${fmt(l.p90, 'ms')}</div></div>
    <div class="card"><div class="k">P95</div><div class="v">${fmt(l.p95, 'ms')}</div></div>
    <div class="card"><div class="k">P99</div><div class="v">${fmt(l.p99, 'ms')}</div></div>
  </div>
  <table>
    <tr><th>Min</th><th>Average</th><th>Max</th><th>Samples</th></tr>
    <tr><td>${fmt(l.min, 'ms')}</td><td>${fmt(l.mean, 'ms')}</td><td>${fmt(l.max, 'ms')}</td><td>${m.latencySampleCount}</td></tr>
  </table>
</section>

<section>
  <h2>8. Requests-Per-Second Chart (per-second buckets)</h2>
  ${rpsSvg}
</section>

<div class="cols">
<section>
  <h2>9. HTTP Status Distribution</h2>
  <table><tr><th>Status</th><th>Count</th><th>Share</th></tr>${statusBars || '<tr><td colspan="3" class="muted">No responses.</td></tr>'}</table>
</section>
<section>
  <h2>10. Error Breakdown</h2>
  <table><tr><th>Primary Category (mutually exclusive)</th><th>Count</th></tr>${errorRows}</table>
  <div class="note">Timeout: ${m.timeoutCount} &middot; DNS: ${m.dnsErrors} &middot; TLS: ${m.tlsErrors} &middot; Connection: ${m.connectionErrors} &middot; Assertion failures (incl. extraction): ${m.assertionFailureCount}</div>
</section>
</div>

<section>
  <h2>Endpoint Breakdown</h2>
  <div style="overflow-x:auto">
  <table><tr><th>Endpoint</th><th>Requests</th><th>Failed</th><th>Failure %</th><th>RPS</th><th>P50</th><th>P95</th><th>P99</th></tr>${endpointRows}</table>
  </div>
</section>

<section>
  <h2>11. Generator Resource Usage &amp; Bottleneck Signals</h2>
  <div class="grid">
    <div class="card"><div class="k">Peak RSS</div><div class="v">${fmt(g.peakRssMb, 'MB')}</div></div>
    <div class="card"><div class="k">CPU (1-core scale / machine)</div><div class="v" style="font-size:16px">${fmt(g.cpuPercentOneCore, '%')} / ${fmt(g.cpuPercentMachine, '%')}</div></div>
    <div class="card"><div class="k">Event-loop Delay P95</div><div class="v">${g.eventLoopDelayAvailable ? fmt(g.eventLoopDelayP95Ms, 'ms') : 'Not available'}</div></div>
    <div class="card"><div class="k">Event-loop Delay Max</div><div class="v">${g.eventLoopDelayAvailable ? fmt(g.eventLoopDelayMaxMs, 'ms') : 'Not available'}</div></div>
  </div>
  <table>
    <tr><th>Saturation Assessment</th><td>${escapeHtml(report.saturationAssessment.verdict)}</td></tr>
    <tr><th>Explanation</th><td>${escapeHtml(report.saturationAssessment.explanation)}</td></tr>
    <tr><th>Dropped Arrivals (open-model backpressure)</th><td>${report.scheduler.droppedArrivals} (backpressure events: ${report.scheduler.backpressureEvents})</td></tr>
    <tr><th>Max Scheduler Lag</th><td>${fmt(report.scheduler.maxSchedulerLagMs, 'ms')}</td></tr>
  </table>
</section>

<section>
  <h2>12. Threshold Evaluation</h2>
  <table><tr><th>Metric</th><th>Target</th><th>Actual</th><th>Result</th></tr>${thresholdRows}</table>
</section>

<section>
  <h2>13. Test Warnings</h2>
  ${warningsHtml}
</section>

<footer>Generated by STRESSLAB &middot; Real measured data only &middot; Unavailable metrics are explicitly labeled.</footer>
</div>
</body>
</html>\n`;
}

function buildLineChart(points: Array<{ label: string; value: number }>, unit: string): string {
  if (points.length < 2) {
    return '<p class="muted">Not enough time-series buckets for a line chart (need at least 2 distinct seconds).</p>';
  }
  const W = 1000;
  const H = 260;
  const padL = 54;
  const padR = 20;
  const padT = 20;
  const padB = 40;
  const maxV = Math.max(1, ...points.map((p) => p.value));
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const coords = points.map((p, i) => {
    const x = padL + (i / (points.length - 1)) * plotW;
    const y = padT + plotH - (p.value / maxV) * plotH;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const ticks = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const val = maxV * (1 - f);
      const y = padT + plotH * f;
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#334155" stroke-width="1"/><text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="#94a3b8" font-size="11">${escapeHtml(Math.round(val * 10) / 10)}</text>`;
    })
    .join('');
  const firstLabel = escapeHtml(points[0].label);
  const lastLabel = escapeHtml(points[points.length - 1].label);
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Requests per second over time (${escapeHtml(unit)})">
  ${ticks}
  <polyline fill="none" stroke="#38bdf8" stroke-width="2.5" points="${coords.join(' ')}"/>
  <text x="${padL}" y="${H - 12}" fill="#94a3b8" font-size="11">epoch ${firstLabel}</text>
  <text x="${W - padR}" y="${H - 12}" text-anchor="end" fill="#94a3b8" font-size="11">epoch ${lastLabel} (max ${escapeHtml(Math.round(maxV * 10) / 10)} ${escapeHtml(unit)})</text>
</svg>`;
}

function buildBarChart(items: Array<{ label: string; value: number }>, unit: string): string {
  if (!items.length) return '<p class="muted">No latency samples collected (Not available).</p>';
  const W = 1000;
  const rowH = 26;
  const H = Math.min(680, items.length * rowH + 20);
  const maxV = Math.max(1, ...items.map((i) => i.value));
  const rows = items
    .slice(0, 24)
    .map((item, idx) => {
      const y = idx * rowH + 8;
      const w = Math.max(1, Math.round((item.value / maxV) * 640));
      return `<text x="160" y="${y + 14}" text-anchor="end" fill="#e2e8f0" font-size="11">${escapeHtml(item.label)}</text><rect x="170" y="${y}" width="${w}" height="18" rx="3" fill="#38bdf8" opacity="0.85"/><text x="${w + 176}" y="${y + 14}" fill="#94a3b8" font-size="11">${item.value}</text>`;
    })
    .join('');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Latency distribution bars (${escapeHtml(unit)})">${rows}</svg>`;
}
