import { resolve } from 'node:path';
import { Command, CommanderError } from 'commander';
import { AppError, ExitCode, formatZodIssues } from '../core/errors.js';
import { APP_NAME, APP_TAGLINE, getAppVersion } from '../core/version.js';
import { ZodError } from 'zod';
import { makeContext, type CliContext } from './context.js';
import { registerRequestCommand } from './commands/request.js';
import { registerCollectionCommands } from './commands/collection.js';
import { registerEnvCommands } from './commands/env.js';
import { registerScenarioCommands } from './commands/scenario.js';
import { registerRunReportHistoryCommands } from './commands/run.js';
import { registerWorkspaceCommands } from './commands/workspace.js';

export async function getCtx(command: Command, workspaceOverride?: string): Promise<CliContext> {
  const globals: Record<string, unknown> = Object.fromEntries(Object.entries(command.optsWithGlobals()));
  const ws =
    workspaceOverride ?? (typeof globals['workspace'] === 'string' ? globals['workspace'] : process.cwd());
  return makeContext(resolve(ws), globals);
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('stresslab')
    .description(`${APP_NAME} — ${APP_TAGLINE} Authorized API testing and load testing.`)
    .version(getAppVersion(), '-V, --version', 'Print version and exit')
    .option(
      '-w, --workspace <dir>',
      'Workspace directory (config, scenarios, SQLite DB, reports)',
      process.cwd(),
    )
    .option('--json', 'Emit machine-readable JSON on stdout (no spinners or tables)', false)
    .option('-q, --quiet', 'Minimal terminal output', false)
    .option('--non-interactive', 'Never prompt on stdin; missing confirmations fail with exit code 3', false)
    .option('--no-color', 'Disable ANSI color output')
    .option('-y, --yes', 'Confirm destructive local actions (NEVER authorizes load testing)', false)
    .showHelpAfterError('Run `stresslab --help` for full usage.')
    .exitOverride();

  registerRequestCommand(program, getCtx);
  registerCollectionCommands(program, getCtx);
  registerEnvCommands(program, getCtx);
  registerScenarioCommands(program, getCtx);
  registerRunReportHistoryCommands(program, getCtx);
  registerWorkspaceCommands(program, getCtx);

  program.addHelpText(
    'after',
    `\nExit codes:
  0  Success (thresholds passed)
  1  Runtime, network, or validation error
  2  Load thresholds failed (or request assertions failed)
  3  Safety refusal (unconfirmed authorization, private target blocked, load cap exceeded)
  4  Emergency stop triggered
  130  Interrupted by Ctrl+C (SIGINT)

Examples:
  stresslab init --dir ./perf-workspace
  stresslab request GET https://api.example.com/health --expect-status 200
  stresslab run scenarios/smoke.yaml --users 20 --yes-authorized
  stresslab report latest
  stresslab report export latest --format html
`,
  );

  return program;
}

export async function runCli(args: string[] = process.argv.slice(2)): Promise<number> {
  process.exitCode = 0;
  if (args.includes('--no-color')) process.env['NO_COLOR'] = '1';
  const wantsJson = args.includes('--json');
  const program = buildProgram();
  try {
    await program.parseAsync(args, { from: 'user' });
    return typeof process.exitCode === 'number' ? process.exitCode : 0;
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.code === 'commander.helpDisplayed' || err.code === 'commander.version') return 0;
      return ExitCode.RUNTIME_ERROR;
    }
    if (err instanceof ZodError) {
      const message = `Configuration validation failed:\n${formatZodIssues(err)}`;
      if (wantsJson)
        console.log(JSON.stringify({ ok: false, error: { code: 'VALIDATION_ERROR', message } }, null, 2));
      else console.error(`✖ ${message}`);
      return ExitCode.RUNTIME_ERROR;
    }
    const appErr = AppError.wrap(err);
    if (wantsJson) {
      console.log(
        JSON.stringify(
          { ok: false, error: { code: appErr.code, message: appErr.message, details: appErr.details } },
          null,
          2,
        ),
      );
    } else {
      console.error(`✖ [${appErr.code}] ${appErr.message}`);
    }
    return appErr.exitCode;
  }
}
