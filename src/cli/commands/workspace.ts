import { cpus, platform, release, totalmem } from 'node:os';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import YAML from 'yaml';
import type { Command } from 'commander';
import { ExitCode } from '../../core/errors.js';
import { APP_NAME, APP_TAGLINE, getAppVersion } from '../../core/version.js';
import { atomicWriteFileSync, ensureDir } from '../../core/fs-utils.js';
import { SqliteDatabase } from '../../storage/database.js';
import { parseHttpUrl } from '../../http/safety-guard.js';
import type { LoadRunReport } from '../../reporting/model.js';
import type { CliContext } from '../context.js';
import { buildStarterScenarioObject } from './scenario.js';
import { generateCiWorkflow, renderMarkdownSummary } from '../../integrations/github-actions.js';

export function registerWorkspaceCommands(
  program: Command,
  getCtx: (cmd: Command, workspaceOverride?: string) => Promise<CliContext>,
): void {
  program
    .command('init')
    .description('Initialize a STRESSLAB workspace with config, example scenario, and .gitignore protection')
    .option('--dir <dir>', 'Directory to initialize (default: current directory or --workspace)')
    .option('--target <url>', 'Starter scenario target base URL (default http://127.0.0.1:3000)')
    .option('--force', 'Overwrite existing example config/scenario files (never touches .gitignore content)')
    .action(async (opts: Record<string, unknown>, command: Command) => {
      const workspace = flagText(opts['dir'] ?? command.optsWithGlobals()['workspace'] ?? process.cwd());
      const ctx = await getCtx(command, workspace);
      try {
        ensureDir(ctx.rootDir);
        const created: string[] = [];
        const skipped: string[] = [];
        const writeIfSafe = (rel: string, content: string): void => {
          const full = join(ctx.rootDir, rel);
          if (existsSync(full) && !opts['force']) skipped.push(rel);
          else {
            atomicWriteFileSync(full, content);
            created.push(rel);
          }
        };

        const target = flagText(opts['target'] ?? 'http://127.0.0.1:3000');
        parseHttpUrl(target);
        writeIfSafe(
          'stresslab.config.yaml',
          YAML.stringify({
            storage: { directory: '.stresslab' },
            safety: {
              allow_private_targets: false,
              max_users_cap: 1000,
              max_rps_cap: 2000,
              max_duration_seconds: 3600,
            },
            http: { timeout_ms: 30000, keep_alive: true },
          }),
        );
        const scenario = buildStarterScenarioObject({ name: 'starter-smoke', target, mode: 'smoke' });
        writeIfSafe(join('scenarios', 'smoke.yaml'), YAML.stringify(scenario));
        writeIfSafe(
          join('environments', 'local.json'),
          JSON.stringify({ base_url: target, api_token: '' }, null, 2) + '\n',
        );

        const gitignorePath = join(ctx.rootDir, '.gitignore');
        const entries = ['.stresslab/', '.env', '.env.*', '!.env.example'];
        let gi = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
        for (const entry of entries) {
          if (!gi.split('\n').includes(entry)) gi += (gi.endsWith('\n') || !gi ? '' : '\n') + entry + '\n';
        }
        atomicWriteFileSync(gitignorePath, gi);
        ctx.flush();

        const summary = { workspace: ctx.rootDir, storageDir: ctx.storageDir, created, skipped };
        if (ctx.out.opts.json) ctx.out.emitJson(summary);
        else {
          ctx.out.plain(`${APP_NAME} ${getAppVersion()} initialized at ${ctx.rootDir}`);
          for (const c of created) ctx.out.plain(`  + created ${c}`);
          for (const s of skipped) ctx.out.plain(`  = kept existing ${s} (use --force to replace)`);
          ctx.out.plain(
            `\nNext steps:\n  1. Start a local API on ${target} (or edit scenarios/smoke.yaml target)\n  2. Run: stresslab run scenarios/smoke.yaml --yes-authorized${target.startsWith('http://127.') || target.startsWith('http://localhost') ? ' --allow-private' : ''}\n  3. View report: stresslab report latest`,
          );
        }
      } finally {
        await ctx.close();
      }
    });

  program
    .command('stop')
    .description('Trigger emergency stop for an active STRESSLAB run in this workspace (cross-process safe)')
    .action(async (_opts, command: Command) => {
      const ctx = await getCtx(command);
      try {
        ensureDir(ctx.storageDir);
        atomicWriteFileSync(ctx.emergencyStopFile, `STOP ${new Date().toISOString()}\n`);
        if (ctx.out.opts.json) ctx.out.emitJson({ stopSignalWritten: ctx.emergencyStopFile });
        else
          ctx.out.info(
            `Emergency stop signal written to ${ctx.emergencyStopFile}. Active runs in this workspace stop within ~250ms.`,
          );
      } finally {
        await ctx.close();
      }
    });

  program
    .command('doctor')
    .description('Run environment, SQLite WASM, storage, and runtime diagnostics')
    .option('--check-url <url>', 'Optionally test HTTP connectivity to an explicitly provided authorized URL')
    .option(
      '--allow-private',
      'Allow --check-url to target private/loopback addresses you are authorized to test',
    )
    .action(async (opts: Record<string, unknown>, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const checks: Array<{ name: string; status: 'PASS' | 'WARN' | 'FAIL'; detail: string }> = [];

        const nodeParts = process.versions.node.split('.').map(Number);
        const maj = nodeParts[0] ?? 0;
        const min = nodeParts[1] ?? 0;
        const nodeOk = maj > 20 || (maj === 20 && min >= 11);
        checks.push({
          name: 'Node.js runtime',
          status: nodeOk ? 'PASS' : 'FAIL',
          detail: `v${process.versions.node} (required >=20.11.0; native addons not required)`,
        });

        try {
          const db = await SqliteDatabase.open(':memory:');
          db.run('CREATE TABLE doctor_probe (id INTEGER PRIMARY KEY, note TEXT)');
          db.run('INSERT INTO doctor_probe (note) VALUES (?)', ['ok']);
          const row = db.queryOne<{ note: string }>('SELECT note FROM doctor_probe');
          db.close();
          checks.push({
            name: 'SQLite WASM storage (sql.js)',
            status: row?.note === 'ok' ? 'PASS' : 'FAIL',
            detail: `Engine operational (${row?.note ?? 'no row'})`,
          });
        } catch (err) {
          checks.push({
            name: 'SQLite WASM storage (sql.js)',
            status: 'FAIL',
            detail: (err as Error).message,
          });
        }

        try {
          const probe = join(ctx.storageDir, `.write-probe-${Date.now()}.tmp`);
          atomicWriteFileSync(probe, 'ok');
          unlinkSync(probe);
          checks.push({ name: 'Workspace storage writable', status: 'PASS', detail: ctx.storageDir });
        } catch (err) {
          checks.push({ name: 'Workspace storage writable', status: 'FAIL', detail: (err as Error).message });
        }

        const isTermux = Boolean(
          process.env['TERMUX_VERSION'] || process.env['PREFIX']?.includes('com.termux'),
        );
        checks.push({
          name: 'Platform environment',
          status: 'PASS',
          detail: `${platform()} ${release()} (${process.arch}), cores=${cpus().length}, RAM=${Math.round(totalmem() / 1048576)}MB, termux=${isTermux ? 'detected' : 'not detected'}`,
        });
        if (isTermux && platform() === 'android') {
          checks.push({
            name: 'Termux platform note',
            status: 'WARN',
            detail:
              'Use npm run build:tsc if esbuild prebuilt binary cannot run on Bionic libc; event-loop and CPU metrics remain best-effort.',
          });
        }

        try {
          const el = monitorEventLoopDelay({ resolution: 10 });
          el.enable();
          await new Promise((r) => setTimeout(r, 30));
          el.disable();
          const meanMs = Number.isFinite(el.mean) ? el.mean / 1e6 : 0;
          checks.push({
            name: 'Event-loop delay monitor',
            status: 'PASS',
            detail: `perf_hooks monitorEventLoopDelay operational (baseline mean ${meanMs.toFixed(2)}ms)`,
          });
        } catch (err) {
          checks.push({
            name: 'Event-loop delay monitor',
            status: 'WARN',
            detail: `Unavailable on this runtime: ${(err as Error).message}`,
          });
        }

        checks.push({
          name: 'Default private-network protection',
          status: ctx.config.safety.allow_private_targets ? 'WARN' : 'PASS',
          detail: ctx.config.safety.allow_private_targets
            ? 'config safety.allow_private_targets is TRUE — private IPs are allowed by default'
            : 'Enabled (private/loopback targets blocked unless --allow-private is passed)',
        });

        if (opts['checkUrl']) {
          const client = ctx.createHttpClient(
            opts['allowPrivate'] === true || Boolean(process.env['STRESSLAB_ALLOW_PRIVATE']),
          );
          const res = await client.send({ method: 'GET', url: flagText(opts['checkUrl']), timeoutMs: 5000 });
          checks.push({
            name: `Connectivity to ${flagText(opts['checkUrl'])}`,
            status: res.ok ? 'PASS' : 'FAIL',
            detail: res.ok
              ? `HTTP ${res.response.status} in ${Math.round(res.totalMs)}ms`
              : `${res.error.kind}: ${res.error.message}`,
          });
        }

        const failed = checks.some((c) => c.status === 'FAIL');
        if (ctx.out.opts.json) ctx.out.emitJson({ healthy: !failed, checks });
        else {
          ctx.out.table(
            ['Check', 'Status', 'Detail'],
            checks.map((c) => [c.name, c.status, c.detail]),
          );
        }
        if (failed) process.exitCode = ExitCode.RUNTIME_ERROR;
      } finally {
        await ctx.close();
      }
    });

  program
    .command('version')
    .description('Print STRESSLAB version and runtime details')
    .action((_opts, command: Command) => {
      const g: Record<string, unknown> = Object.fromEntries(Object.entries(command.optsWithGlobals()));
      const info = {
        name: APP_NAME,
        version: getAppVersion(),
        tagline: APP_TAGLINE,
        node: process.version,
        platform: `${platform()}-${process.arch}`,
      };
      if (g['json']) console.log(JSON.stringify(info, null, 2));
      else console.log(`${APP_NAME} v${info.version} — ${APP_TAGLINE}\nNode ${info.node} (${info.platform})`);
    });

  const ci = program
    .command('ci')
    .description('CI/CD helpers (GitHub Actions workflow template and Markdown job summaries)');
  ci.command('workflow')
    .description('Generate a GitHub Actions workflow YAML pinned to immutable action commit SHAs')
    .option('--scenario <path>', 'Scenario path referenced by workflow', 'scenarios/smoke.yaml')
    .option('--out <file>', 'Write workflow to file (e.g. .github/workflows/stresslab.yml)')
    .action((opts: Record<string, unknown>) => {
      const content = generateCiWorkflow({ scenarioPath: flagText(opts['scenario']) });
      if (opts['out']) {
        const full = resolve(flagText(opts['out']));
        atomicWriteFileSync(full, content);
        console.log(`Wrote CI workflow to ${full}`);
      } else {
        process.stdout.write(content.endsWith('\n') ? content : `${content}\n`);
      }
    });

  ci.command('summary [idOrLatest]')
    .description('Print Markdown summary of a test run for GitHub $GITHUB_STEP_SUMMARY')
    .option('--report-file <file>', 'Read a JSON report file from disk instead of local SQLite')
    .action(async (idOrLatest: string | undefined, opts: Record<string, unknown>, command: Command) => {
      if (opts['reportFile']) {
        const rep = JSON.parse(readFileSync(flagText(opts['reportFile']), 'utf8')) as LoadRunReport;
        process.stdout.write(renderMarkdownSummary(rep));
      } else {
        const ctx = await getCtx(command);
        try {
          const rep = ctx.reportService.resolveRun(idOrLatest || 'latest');
          ctx.out.emitJsonRaw(renderMarkdownSummary(rep));
        } finally {
          await ctx.close();
        }
      }
    });
}

function flagText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new Error(`Expected string/number CLI option value, got ${typeof value}`);
}
