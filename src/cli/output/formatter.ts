import chalk from 'chalk';
import ora, { type Ora } from 'ora';
import type { HttpResult } from '../../http/types.js';
import type { AssertionResult } from '../../assertions/engine.js';
import type { LoadRunReport } from '../../reporting/model.js';
import type { ProgressSnapshot } from '../../engine/runner.js';
import { fmtBytes, fmtNum } from '../../integrations/format-helpers.js';
import { formatDurationMs } from '../../scenarios/duration.js';
import { redactHeaders, redactSecretsInText, redactUrlForDisplay } from '../../config/redaction.js';

export interface OutputOptions {
  json: boolean;
  quiet: boolean;
  color: boolean;
}

export class Output {
  constructor(readonly opts: OutputOptions) {
    if (!opts.color || process.env['NO_COLOR']) chalk.level = 0;
  }

  info(msg: string): void {
    if (!this.opts.json && !this.opts.quiet) console.log(msg);
  }

  plain(msg: string): void {
    if (!this.opts.json) console.log(msg);
  }

  warn(msg: string): void {
    if (!this.opts.json) console.error(chalk.yellow(`! ${msg}`));
  }

  error(msg: string): void {
    console.error(chalk.red(`✖ ${msg}`));
  }

  emitJson(data: unknown): void {
    console.log(JSON.stringify(data, null, 2));
  }

  emitJsonRaw(raw: string): void {
    process.stdout.write(raw.endsWith('\n') ? raw : `${raw}\n`);
  }

  emitJsonIf(condition: unknown, data: unknown): void {
    if (condition) this.emitJson(data);
  }

  table(headers: string[], rows: string[][]): void {
    if (this.opts.json || rows.length === 0) return;
    const ansiPattern = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
    const clean = (s: string): string => s.replace(ansiPattern, '');
    const widths = headers.map((h, col) => {
      let max = clean(h).length;
      for (const row of rows) max = Math.max(max, clean(row[col] ?? '').length);
      return Math.min(max, 64);
    });
    const fmtRow = (cells: string[], header = false): string => {
      const parts = cells.map((cell, i) => {
        const w = widths[i];
        const raw = cell ?? '';
        const plainLen = clean(raw).length;
        const padded = plainLen > w ? `${clean(raw).slice(0, Math.max(1, w - 1))}…` : raw;
        const extra = plainLen > w ? 0 : w - plainLen;
        return padded + ' '.repeat(Math.max(0, extra)) + (i < cells.length - 1 ? '  ' : '');
      });
      const line = parts.join('');
      return header ? chalk.bold.cyan(line) : line;
    };
    console.log(fmtRow(headers, true));
    console.log(chalk.gray(widths.map((w) => '─'.repeat(w)).join('  ')));
    for (const r of rows) console.log(fmtRow(r));
  }

  statusBadge(status: number | null): string {
    if (status === null) return chalk.red('NET-ERR');
    if (status >= 200 && status < 300) return chalk.green(String(status));
    if (status >= 300 && status < 400) return chalk.cyan(String(status));
    if (status >= 400 && status < 500) return chalk.yellow(String(status));
    return chalk.red(String(status));
  }

  runStatusBadge(status: string): string {
    if (status === 'completed') return chalk.green.bold(status);
    if (status === 'interrupted' || status === 'emergency_stopped') return chalk.yellow.bold(status);
    return chalk.red.bold(status);
  }
}

export function createSpinner(enabled: boolean, text: string): Ora | null {
  if (!enabled) return null;
  return ora({ text, stream: process.stderr }).start();
}

export function formatLiveProgress(p: ProgressSnapshot): string {
  return `STRESSLAB running | ${(p.elapsedMs / 1000).toFixed(1)}/${(p.totalDurationMs / 1000).toFixed(1)}s | VUs/in-flight ${p.activeWorkersOrInFlight} | RPS ${fmtNum(p.rps)} | reqs ${p.totalRequests} (fail ${p.failedRequests}) | p95 ${p.p95Ms !== null ? `${fmtNum(p.p95Ms)}ms` : 'n/a'}${p.droppedArrivals ? ` | dropped ${p.droppedArrivals}` : ''}`;
}

export function printSingleResult(
  out: Output,
  result: HttpResult,
  assertions: AssertionResult[],
  maxDisplayChars: number,
  secretValues: string[] = [],
): void {
  if (out.opts.json) {
    out.emitJson({
      ok: result.ok,
      ...(result.ok
        ? {
            response: {
              ...result.response,
              url: redactUrlForDisplay(result.response.url),
              headers: redactHeaders(result.response.headers),
              bodyText: redactSecretsInText(result.response.bodyText, secretValues),
            },
            timing: { ttfbMs: result.ttfbMs, totalMs: result.totalMs, dnsMs: result.dnsMs },
          }
        : { error: result.error, totalMs: result.totalMs }),
      assertions,
    });
    return;
  }
  if (!result.ok) {
    out.error(
      `Request failed [${result.error.kind}] (${Math.round(result.totalMs)}ms): ${result.error.message}`,
    );
    return;
  }
  const r = result.response;
  const safeUrl = redactUrlForDisplay(r.url);
  const safeBody = redactSecretsInText(r.bodyText, secretValues);
  out.plain(`${out.statusBadge(r.status)} ${chalk.bold(`${r.status}`)}  ${chalk.gray(safeUrl)}`);
  out.plain(
    chalk.gray(
      `Time: ${formatDurationMs(result.totalMs)} total (TTFB ${formatDurationMs(result.ttfbMs)}) | Size: ${fmtBytes(r.bodyBytes)}${r.redirectCount ? ` | Redirects: ${r.redirectCount}` : ''}${r.bodyTruncated ? ' | body truncated by safety limit' : ''}`,
    ),
  );

  if (!out.opts.quiet) {
    out.plain(chalk.bold.cyan('\nHeaders:'));
    const entries = Object.entries(redactHeaders(r.headers)).map(([k, v]) => [
      k,
      Array.isArray(v) ? v.join(', ') : v,
    ]);
    if (entries.length) out.table(['Header', 'Value'], entries);
  }

  if (safeBody && r.status !== 204) {
    let display = safeBody;
    try {
      display = JSON.stringify(JSON.parse(safeBody), null, 2);
    } catch {
      // Raw text as-is
    }
    const truncated = display.length > maxDisplayChars;
    out.plain(chalk.bold.cyan('\nBody:'));
    out.plain(
      display.slice(0, maxDisplayChars) +
        (truncated ? `\n... [display truncated at ${maxDisplayChars} chars]` : ''),
    );
  }

  if (assertions.length) {
    out.plain(chalk.bold.cyan('\nAssertions:'));
    for (const a of assertions) {
      out.plain(`${a.passed ? chalk.green('✔ PASS') : chalk.red('✖ FAIL')}  ${a.message}`);
    }
  }
}

export function printRunReportSummary(out: Output, report: LoadRunReport): void {
  if (out.opts.json) {
    out.emitJson(report);
    return;
  }
  const m = report.metrics;
  const l = m.latencyMs;
  out.plain('');
  out.plain(chalk.bold(`STRESSLAB — ${report.scenarioName}`) + `  [${out.runStatusBadge(report.status)}]`);
  out.plain(
    chalk.gray(
      `${report.target} | mode=${report.mode} | model=${report.schedulingModel} | duration=${(report.durationMs / 1000).toFixed(2)}s`,
    ),
  );
  out.plain('');
  out.table(
    ['Metric', 'Value'],
    [
      ['Total requests (attempts)', String(m.totalRequests)],
      ['Success / Failed / Cancelled', `${m.successRequests} / ${m.failedRequests} / ${m.cancelledRequests}`],
      ['Success rate / Failure rate', `${m.successRate ?? 'n/a'}% / ${m.failureRate ?? 'n/a'}%`],
      ['Achieved RPS', `${m.rps} req/s`],
      ['Throughput bytes/s', fmtBytes(m.targetThroughputBps)],
      ['Latency min / avg / max', `${l.min ?? 'n/a'} / ${l.mean ?? 'n/a'} / ${l.max ?? 'n/a'} ms`],
      [
        'Latency P50 / P90 / P95 / P99',
        `${l.p50 ?? 'n/a'} / ${l.p90 ?? 'n/a'} / ${l.p95 ?? 'n/a'} / ${l.p99 ?? 'n/a'} ms`,
      ],
      ['Timeouts / DNS / Conn errors', `${m.timeoutCount} / ${m.dnsErrors} / ${m.connectionErrors}`],
      ['Assertion failures', String(m.assertionFailureCount)],
      [
        'Generator peak RSS / CPU',
        `${m ? report.generator.peakRssMb : 'n/a'} MB / ${report.generator.cpuPercentOneCore ?? 'n/a'}% (1-core)`,
      ],
      [
        'Event-loop delay P95 / Max',
        `${report.generator.eventLoopDelayP95Ms ?? 'Not available'} ms / ${report.generator.eventLoopDelayMaxMs ?? 'Not available'} ms`,
      ],
    ],
  );
  if (m.statusDistribution && Object.keys(m.statusDistribution).length) {
    out.plain(chalk.bold.cyan('Status distribution:'));
    out.table(
      ['Status', 'Count'],
      Object.entries(m.statusDistribution).map(([k, v]) => [k, String(v)]),
    );
  }
  if (report.thresholds.length) {
    out.plain(chalk.bold.cyan('Thresholds:'));
    out.table(
      ['Metric', 'Target', 'Actual', 'Result'],
      report.thresholds.map((t) => [
        t.name,
        t.target,
        t.actual,
        t.passed ? chalk.green('PASS') : chalk.red('FAIL'),
      ]),
    );
  }
  out.plain(
    chalk.gray(
      `Saturation: ${report.saturationAssessment.verdict} — ${report.saturationAssessment.explanation}`,
    ),
  );
  if (report.warnings.length) {
    for (const w of report.warnings) out.warn(w);
  }
}
