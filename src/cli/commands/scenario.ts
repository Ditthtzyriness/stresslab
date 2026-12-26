import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import YAML from 'yaml';
import type { Command } from 'commander';
import { AppError } from '../../core/errors.js';
import { atomicWriteFileSync } from '../../core/fs-utils.js';
import { loadScenarioFromFile, parseScenarioObject, type ScenarioSpec } from '../../scenarios/loader.js';
import type { CliContext } from '../context.js';
import { askScenarioBasics } from '../prompts/interactive.js';

export function buildStarterScenarioObject(opts: {
  name: string;
  target: string;
  mode?: string;
  duration?: string;
  startUsers?: number;
  targetUsers?: number;
  method?: string;
  path?: string;
}): Record<string, unknown> {
  const mode = opts.mode ?? 'smoke';
  const obj = {
    name: opts.name,
    target: opts.target.replace(/\/$/, ''),
    mode,
    scenario: {
      duration: opts.duration ?? (mode === 'smoke' ? '10s' : '60s'),
      users: {
        start: opts.startUsers ?? (mode === 'smoke' ? 1 : 2),
        target: opts.targetUsers ?? (mode === 'smoke' ? 3 : 10),
        ramp_up: '2s',
      },
    },
    requests: [
      {
        name: 'health-check',
        method: (opts.method ?? 'GET').toUpperCase(),
        path: opts.path ?? '/',
        assertions: [{ type: 'status', expected: 200 }],
      },
    ],
    thresholds: { http_req_failed: '5%', p95: '1000ms' },
    http: { timeout_ms: 10000, keep_alive: true, follow_redirects: true },
  };
  parseScenarioObject(obj); // Verify validity with strict Zod schema before writing.
  return obj;
}

export function saveScenarioSpec(ctx: CliContext, spec: ScenarioSpec): void {
  const raw = spec.sourcePath ? loadRawJsonForStorage(spec.sourcePath) : specToPlainObject(spec);
  ctx.scenarioRepo.upsert({
    name: spec.name,
    mode: spec.mode,
    sourcePath: spec.sourcePath ?? null,
    spec: raw,
  });
}

function loadRawJsonForStorage(filePath: string): Record<string, unknown> {
  try {
    return YAML.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function specToPlainObject(spec: ScenarioSpec): Record<string, unknown> {
  return {
    name: spec.name,
    target: spec.target,
    mode: spec.mode,
    scenario: {
      duration: `${spec.durationMs / 1000}s`,
      users: {
        start: spec.users.start,
        target: spec.users.target,
        ramp_up: `${spec.users.rampUpMs / 1000}s`,
      },
      iterations: spec.iterations ?? undefined,
    },
    requests: spec.requests.map((r) => ({ name: r.name, method: r.method, path: r.path })),
  };
}

export function registerScenarioCommands(
  program: Command,
  getCtx: (cmd: Command) => Promise<CliContext>,
): void {
  const sc = program
    .command('scenario')
    .description('Validate, save, list, and build load-testing scenarios');

  sc.command('list')
    .description('List scenarios saved in local database')
    .action(async (_opts, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const list = ctx.scenarioRepo.list();
        if (ctx.out.opts.json)
          ctx.out.emitJson(
            list.map((s) => ({
              name: s.name,
              mode: s.mode,
              sourcePath: s.sourcePath,
              updatedAt: s.updatedAt,
            })),
          );
        else {
          ctx.out.table(
            ['Name', 'Mode', 'Source Path', 'Updated At'],
            list.map((s) => [s.name, s.mode, s.sourcePath ?? '(saved)', s.updatedAt]),
          );
          if (!list.length)
            ctx.out.info(
              'No saved scenarios yet. Run a scenario file to register it, or use `stresslab scenario new`.',
            );
        }
      } finally {
        await ctx.close();
      }
    });

  sc.command('save <file>')
    .description('Validate and store a YAML/JSON scenario into local database')
    .action(async (file: string, _opts, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const spec = loadScenarioFromFile(resolve(file));
        saveScenarioSpec(ctx, spec);
        ctx.flush();
        if (ctx.out.opts.json) ctx.out.emitJson({ saved: spec.name, mode: spec.mode });
        else ctx.out.info(`Saved scenario "${spec.name}" to local storage.`);
      } finally {
        await ctx.close();
      }
    });

  sc.command('validate <file>')
    .description('Validate scenario YAML/JSON and print normalized summary')
    .action(async (file: string, _opts, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const spec = loadScenarioFromFile(resolve(file));
        const summary = {
          valid: true,
          name: spec.name,
          target: spec.target,
          mode: spec.mode,
          scheduling: spec.scheduling,
          durationMs: spec.durationMs,
          users: spec.users,
          rate: spec.rate,
          requestSteps: spec.requests.length,
          thresholds: spec.thresholds,
        };
        if (ctx.out.opts.json) ctx.out.emitJson(summary);
        else {
          ctx.out.info(`✔ Scenario "${spec.name}" is valid.`);
          ctx.out.table(
            ['Field', 'Value'],
            [
              ['Target', spec.target],
              ['Mode', spec.mode],
              ['Scheduling', spec.scheduling],
              ['Duration', `${spec.durationMs / 1000}s`],
              ['Users (start -> target)', `${spec.users.start} -> ${spec.users.target}`],
              ['Rate cap/target RPS', spec.rate !== null ? String(spec.rate) : '(per VU closed loop)'],
              ['Request steps', String(spec.requests.length)],
            ],
          );
        }
      } finally {
        await ctx.close();
      }
    });

  sc.command('new')
    .description('Create a new scenario YAML interactively (or non-interactively with --name and --target)')
    .option('--name <name>', 'Scenario name')
    .option('--target <url>', 'Target base URL')
    .option('--mode <mode>', 'Mode (smoke|load|stress|spike|soak)', 'smoke')
    .option('--duration <d>', 'Total duration e.g. 30s', '10s')
    .option('--path <path>', 'Request path', '/')
    .option('--method <method>', 'HTTP method', 'GET')
    .option('--users <n>', 'Target virtual users')
    .option('--out <file>', 'Output YAML path')
    .action(async (opts: Record<string, unknown>, command: Command) => {
      const ctx = await getCtx(command);
      try {
        let base;
        if (opts['name'] && opts['target']) {
          base = {
            name: flagText(opts['name']),
            target: flagText(opts['target']),
            mode: flagText(opts['mode'] ?? 'smoke'),
            duration: flagText(opts['duration'] ?? '10s'),
            targetUsers: opts['users']
              ? Number(opts['users'])
              : flagText(opts['mode'] ?? 'smoke') === 'smoke'
                ? 3
                : 10,
            startUsers: 1,
            method: flagText(opts['method'] ?? 'GET'),
            path: flagText(opts['path'] ?? '/'),
          };
        } else {
          if (ctx.globalOpts.nonInteractive) {
            throw new AppError(
              'VALIDATION_ERROR',
              'Non-interactive scenario creation requires --name and --target (e.g. --name smoke --target http://127.0.0.1:3000).',
            );
          }
          const answers = await askScenarioBasics();
          base = { ...answers, method: answers.method, path: answers.path };
        }
        const obj = buildStarterScenarioObject(base);
        const yamlText = YAML.stringify(obj);
        const outPath = resolve(flagText(opts['out'] ?? `scenario-${String(obj['name'])}.yaml`));
        atomicWriteFileSync(outPath, yamlText);
        if (ctx.out.opts.json) ctx.out.emitJson({ created: outPath, name: obj['name'] });
        else ctx.out.info(`Created scenario at ${outPath}. Run it with: stresslab run ${outPath}`);
      } finally {
        await ctx.close();
      }
    });
}

function flagText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new AppError('VALIDATION_ERROR', `Unexpected option value type ${typeof value}`);
}
