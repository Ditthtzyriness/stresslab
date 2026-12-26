import type { Command } from 'commander';
import { AppError, ExitCode } from '../../core/errors.js';
import { loadScenarioFromFile, type ScenarioOverrides } from '../../scenarios/loader.js';
import { parseDurationMs } from '../../scenarios/duration.js';
import { TEST_MODES, type TestMode } from '../../scenarios/schema.js';
import { LoadTestRunner, type ProgressSnapshot } from '../../engine/runner.js';
import { HttpClient } from '../../http/client.js';
import type { CliContext } from '../context.js';
import { createSpinner, formatLiveProgress, printRunReportSummary } from '../output/formatter.js';
import { confirmTargetAuthorization } from '../prompts/interactive.js';
import { saveScenarioSpec } from './scenario.js';
import { parseKeyValuePairs } from './request.js';
import { renderMarkdownSummary } from '../../integrations/github-actions.js';

export function registerRunReportHistoryCommands(
  program: Command,
  getCtx: (cmd: Command) => Promise<CliContext>,
): void {
  program
    .command('run <scenarioFile>')
    .description('Run a load/stress/spike/soak/smoke scenario from YAML or JSON')
    .option('--users <n>', 'Override peak virtual users', (v) => Number(v))
    .option('--duration <d>', 'Override total duration (e.g. 30s, 2m)')
    .option('--rps <n>', 'Target request rate (switches to open arrival-rate model)', (v) => Number(v))
    .option('--mode <mode>', `Mode override (${TEST_MODES.join('|')})`)
    .option('--env <name>', 'Environment name from local storage')
    .option('--set <pair...>', 'Extra variable Key=Value (repeatable)')
    .option('--think-time <ms>', 'Override think time between steps in milliseconds')
    .option('--allow-private', 'Opt-in to private/loopback targets you own or are authorized to stress')
    .option(
      '--yes-authorized',
      'Explicit non-interactive confirmation that you are authorized to test the target',
    )
    .option(
      '--format <formats>',
      'Comma-separated report formats to write to disk (html,json,csv)',
      'html,json',
    )
    .option('--out-dir <dir>', 'Directory to write report files into (default .stresslab/reports)')
    .option('--quiet-run', 'Suppress live progress updates')
    .action(async (scenarioFile: string, opts: Record<string, unknown>, command: Command) => {
      const ctx = await getCtx(command);
      try {
        if (opts['mode'] && !(TEST_MODES as readonly string[]).includes(flagText(opts['mode']))) {
          throw new AppError(
            'VALIDATION_ERROR',
            `Invalid mode "${flagText(opts['mode'])}". Choose from: ${TEST_MODES.join(', ')}`,
          );
        }
        const overrides: ScenarioOverrides = {
          users: opts['users'] !== undefined ? Number(opts['users']) : undefined,
          durationMs:
            opts['duration'] !== undefined ? parseDurationMs(flagText(opts['duration'])) : undefined,
          rate: opts['rps'] !== undefined ? Number(opts['rps']) : undefined,
          mode: opts['mode'] as TestMode | undefined,
          environment: (opts['env'] as string) ?? null,
          allowPrivate: opts['allowPrivate'] === true ? true : undefined,
          thinkTimeMs: opts['thinkTime'] !== undefined ? Number(opts['thinkTime']) : undefined,
        };
        const spec = loadScenarioFromFile(scenarioFile, overrides);

        const envName = (opts['env'] as string | undefined) ?? spec.environment;
        let baseEnv = null;
        if (envName) baseEnv = ctx.envService.get(envName);

        // Explicit target authorization gate BEFORE any load is generated.
        const assumeAuth = opts['yesAuthorized'] === true || spec.authorizationConfirmed;
        await confirmTargetAuthorization(
          {
            target: spec.target,
            mode: spec.mode,
            users: `${spec.users.start} -> ${spec.users.target}`,
            duration: `${(spec.durationMs / 1000).toFixed(1)}s`,
            rate: spec.rate !== null ? String(spec.rate) : null,
          },
          { nonInteractive: ctx.globalOpts.nonInteractive, assumeYes: assumeAuth },
        );

        // Register scenario in local DB (non-sensitive spec; secret values remain external env refs).
        saveScenarioSpec(ctx, spec);
        ctx.flush();

        const extraVars: Record<string, string> = {};
        for (const kv of parseKeyValuePairs(opts['set'] as string[] | undefined, '='))
          extraVars[kv.key] = kv.value;

        const runner = new LoadTestRunner({
          appConfig: ctx.config,
          baseEnv,
          extraVars,
          allowPrivateOverride: spec.safety.allowPrivate,
          emergencyStopFile: ctx.emergencyStopFile,
          bindSignals: true,
          onProgress: (snap: ProgressSnapshot) => {
            if (ctx.out.opts.json || ctx.out.opts.quiet || opts['quietRun'] === true) return;
            if (spinner) spinner.text = formatLiveProgress(snap);
          },
          httpClientFactory: (clientOpts) => new HttpClient(clientOpts),
        });

        const spinner = createSpinner(
          !ctx.out.opts.json && !ctx.out.opts.quiet && opts['quietRun'] !== true,
          'Starting STRESSLAB...',
        );
        let report;
        try {
          report = await runner.run(spec);
        } finally {
          spinner?.stop();
        }

        ctx.runRepo.saveReport(report, ctx.config.storage.max_run_records);
        ctx.flush();

        const formats = flagText(opts['format'] ?? 'html,json')
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean) as Array<'html' | 'json' | 'csv'>;
        const outDir = opts['outDir'] ? flagText(opts['outDir']) : undefined;
        const reportFiles: string[] = [];
        for (const fmt of formats) {
          if (!['html', 'json', 'csv'].includes(fmt))
            throw new AppError(
              'VALIDATION_ERROR',
              `Unsupported report format "${fmt}". Use html, json, or csv.`,
            );
          const exported = ctx.reportService.export(
            report,
            fmt,
            outDir ? `${outDir}/${report.id}.${fmt}` : undefined,
          );
          reportFiles.push(exported.primary, ...exported.additional);
        }

        if (ctx.out.opts.json) {
          ctx.out.emitJson({
            reportId: report.id,
            status: report.status,
            target: report.target,
            durationMs: report.durationMs,
            totalRequests: report.metrics.totalRequests,
            successRequests: report.metrics.successRequests,
            failedRequests: report.metrics.failedRequests,
            rps: report.metrics.rps,
            p95Ms: report.metrics.latencyMs.p95,
            p99Ms: report.metrics.latencyMs.p99,
            thresholds: report.thresholds,
            warnings: report.warnings,
            reportFiles,
          });
        } else {
          printRunReportSummary(ctx.out, report);
          ctx.out.plain(ctx.out.opts.quiet ? '' : '\nReport files:');
          for (const f of reportFiles) ctx.out.plain(`  ${f}`);
          if (process.env['GITHUB_STEP_SUMMARY']) {
            try {
              const { appendFileSync } = await import('node:fs');
              appendFileSync(process.env['GITHUB_STEP_SUMMARY'], '\n' + renderMarkdownSummary(report));
            } catch {
              // Non-fatal summary append failure.
            }
          }
        }

        if (report.status === 'threshold_failed') process.exitCode = ExitCode.THRESHOLD_FAILED;
        else if (report.status === 'emergency_stopped') process.exitCode = ExitCode.EMERGENCY_STOPPED;
        else if (report.status === 'interrupted') process.exitCode = ExitCode.INTERRUPTED;
        else if (report.status === 'failed')
          process.exitCode = report.warnings.some((w) => /safety/i.test(w))
            ? ExitCode.SAFETY_REFUSED
            : ExitCode.RUNTIME_ERROR;
        else process.exitCode = ExitCode.OK;
      } finally {
        ctx.flush();
        await ctx.close();
      }
    });

  const report = program
    .command('report')
    .description('Inspect and export saved load-test reports from SQLite');

  report
    .command('list')
    .description('List recent load test runs')
    .option('--limit <n>', 'Max rows', (v) => Number(v), 20)
    .action(async (opts: Record<string, unknown>, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const rows = ctx.runRepo.list(Number(opts['limit'] ?? 20));
        if (ctx.out.opts.json) ctx.out.emitJson(rows);
        else {
          ctx.out.table(
            ['Run ID', 'Scenario', 'Status', 'Requests', 'RPS', 'P95 (ms)', 'Started'],
            rows.map((r) => [
              r.id.slice(0, 8),
              r.scenarioName,
              r.status,
              String(r.totalRequests),
              String(r.achievedRps),
              r.p95Ms !== null ? String(r.p95Ms) : 'n/a',
              r.startedAt.replace('T', ' ').slice(0, 19),
            ]),
          );
          if (!rows.length) ctx.out.info('No load test runs yet. Run a scenario first.');
        }
      } finally {
        await ctx.close();
      }
    });

  report
    .command('latest')
    .description('Show full terminal summary of the latest run')
    .action(async (_opts, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const rep = ctx.reportService.resolveRun('latest');
        printRunReportSummary(ctx.out, rep);
      } finally {
        await ctx.close();
      }
    });

  report
    .command('show <idOrLatest>')
    .description('Show terminal summary of a specific run (or "latest")')
    .action(async (idOrLatest: string, _opts, command: Command) => {
      const ctx = await getCtx(command);
      try {
        printRunReportSummary(ctx.out, ctx.reportService.resolveRun(idOrLatest));
      } finally {
        await ctx.close();
      }
    });

  report
    .command('export <idOrLatest>')
    .description('Export a saved run report to HTML, JSON, or CSV (offline, no re-run)')
    .option('--format <fmt>', 'Output format: html | json | csv', 'html')
    .option('--out <path>', 'Destination file path')
    .action(async (idOrLatest: string, opts: Record<string, unknown>, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const fmt = flagText(opts['format'] ?? 'html').toLowerCase();
        if (!['html', 'json', 'csv'].includes(fmt))
          throw new AppError('VALIDATION_ERROR', `Format must be html, json, or csv (got ${fmt}).`);
        const rep = ctx.reportService.resolveRun(idOrLatest);
        const exported = ctx.reportService.export(
          rep,
          fmt as 'html' | 'json' | 'csv',
          opts['out'] as string | undefined,
        );
        if (ctx.out.opts.json) ctx.out.emitJson(exported);
        else {
          ctx.out.info(`Exported ${fmt.toUpperCase()} report: ${exported.primary}`);
          for (const extra of exported.additional) ctx.out.plain(`Additional CSV: ${extra}`);
        }
      } finally {
        await ctx.close();
      }
    });

  program
    .command('history')
    .description('Show HTTP request history (or load run history with --runs)')
    .option('--limit <n>', 'Max entries', (v) => Number(v), 20)
    .option('--method <m>', 'Filter by HTTP method')
    .option('--status <code>', 'Filter by HTTP status code', (v) => Number(v))
    .option('--runs', 'Show load-test run history instead of single-request history')
    .option('--clear', 'Clear HTTP request history (requires --yes)')
    .action(async (opts: Record<string, unknown>, command: Command) => {
      const ctx = await getCtx(command);
      try {
        if (opts['clear']) {
          if (!ctx.globalOpts.yes)
            throw new AppError(
              'VALIDATION_ERROR',
              'Clearing history requires explicit confirmation: stresslab history --clear --yes',
            );
          ctx.historyRepo.clear();
          ctx.flush();
          if (ctx.out.opts.json) ctx.out.emitJson({ cleared: true });
          else ctx.out.info('HTTP request history cleared.');
          return;
        }
        if (opts['runs']) {
          const rows = ctx.runRepo.list(Number(opts['limit'] ?? 20));
          if (ctx.out.opts.json) ctx.out.emitJson(rows);
          else {
            ctx.out.table(
              ['Run ID', 'Scenario', 'Mode', 'Status', 'RPS', 'P95', 'Requests'],
              rows.map((r) => [
                r.id.slice(0, 8),
                r.scenarioName,
                r.mode,
                r.status,
                String(r.achievedRps),
                r.p95Ms !== null ? `${r.p95Ms}ms` : 'n/a',
                String(r.totalRequests),
              ]),
            );
          }
          return;
        }
        const rows = ctx.historyRepo.list(Number(opts['limit'] ?? 20), {
          method: opts['method'] as string | undefined,
          status: opts['status'] !== undefined ? Number(opts['status']) : undefined,
        });
        if (ctx.out.opts.json) ctx.out.emitJson(rows);
        else {
          ctx.out.table(
            ['Time', 'Method', 'Status', 'Time (ms)', 'URL', 'Result'],
            rows.map((r) => [
              r.createdAt.slice(11, 19),
              r.method,
              r.status !== null ? String(r.status) : 'ERR',
              r.durationMs !== null ? String(r.durationMs) : 'n/a',
              r.url,
              r.errorKind ?? (r.ok ? 'ok' : 'check'),
            ]),
          );
          if (!rows.length) ctx.out.info('HTTP request history is empty.');
        }
      } finally {
        await ctx.close();
      }
    });
}

function flagText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new Error(`Expected string/number CLI option value, got ${typeof value}`);
}
