import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Command } from 'commander';
import { parse as parseYaml } from 'yaml';
import { AppError } from '../../core/errors.js';
import { atomicWriteFileSync } from '../../core/fs-utils.js';
import { REDACTED } from '../../config/redaction.js';
import { isSecretKey } from '../../config/redaction.js';
import type { CliContext } from '../context.js';
import { confirmAction } from '../prompts/interactive.js';

export function registerEnvCommands(program: Command, getCtx: (cmd: Command) => Promise<CliContext>): void {
  const env = program.command('env').description('Manage environments and variables for {{interpolation}}');

  env
    .command('list')
    .description('List saved environments (variable values are not printed)')
    .action(async (_opts, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const list = ctx.envService.list();
        if (ctx.out.opts.json)
          ctx.out.emitJson(
            list.map((e) => ({
              name: e.name,
              variableCount: Object.keys(e.variables).length,
              updatedAt: e.updatedAt,
            })),
          );
        else {
          ctx.out.table(
            ['Environment', 'Variables', 'Updated At'],
            list.map((e) => [e.name, String(Object.keys(e.variables).length), e.updatedAt]),
          );
          if (!list.length)
            ctx.out.info(
              'No environments saved yet. Run `stresslab env create <name>` or `stresslab env import <file>`.',
            );
        }
      } finally {
        await ctx.close();
      }
    });

  env
    .command('create <name>')
    .description('Create an empty environment')
    .action(async (name: string, _opts, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const rec = ctx.envService.create(name);
        ctx.flush();
        if (ctx.out.opts.json) ctx.out.emitJson(rec);
        else
          ctx.out.info(
            `Created environment "${rec.name}". Set variables with: stresslab env set ${rec.name} KEY value`,
          );
      } finally {
        await ctx.close();
      }
    });

  env
    .command('set <name> <key> <value>')
    .description('Set a variable in an environment (keys like token/password are auto-marked secret)')
    .option('--secret', 'Mark variable as secret (masked in terminal and redacted in reports)')
    .action(
      async (name: string, key: string, value: string, opts: Record<string, unknown>, command: Command) => {
        const ctx = await getCtx(command);
        try {
          ctx.envService.setVariable(name, key, value, Boolean(opts['secret']));
          ctx.flush();
          if (ctx.out.opts.json)
            ctx.out.emitJson({ environment: name, key, secret: Boolean(opts['secret']) || isSecretKey(key) });
          else
            ctx.out.info(
              `Set ${key}=${Boolean(opts['secret']) || isSecretKey(key) ? REDACTED : value} in environment "${name}".`,
            );
        } finally {
          await ctx.close();
        }
      },
    );

  env
    .command('get <name> <key>')
    .description('Get a variable value (secret variables masked unless --reveal is passed)')
    .option('--reveal', 'Print raw secret value to terminal')
    .action(async (name: string, key: string, opts: Record<string, unknown>, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const envRec = ctx.envService.get(name);
        const entry = envRec.variables[key];
        if (!entry) throw new AppError('NOT_FOUND', `Variable "${key}" not found in environment "${name}".`);
        const secret = entry.secret || isSecretKey(key);
        const value = secret && !opts['reveal'] ? REDACTED : entry.value;
        if (ctx.out.opts.json) ctx.out.emitJson({ key, value, secret: secret && !opts['reveal'] });
        else ctx.out.plain(value);
      } finally {
        await ctx.close();
      }
    });

  env
    .command('import <file>')
    .description('Import a Postman environment JSON or flat key/value JSON/YAML file')
    .option('--name <name>', 'Environment name (required for flat key/value files)')
    .action(async (file: string, opts: Record<string, unknown>, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const text = readFileSync(file, 'utf8');
        const raw: unknown =
          file.endsWith('.yaml') || file.endsWith('.yml')
            ? (parseYaml(text) as unknown)
            : (JSON.parse(text) as unknown);
        const { record, warnings } = ctx.envService.importFromUnknown(
          raw,
          opts['name'] as string | undefined,
        );
        for (const w of warnings) ctx.out.warn(w);
        ctx.flush();
        if (ctx.out.opts.json)
          ctx.out.emitJson({
            imported: record.name,
            variables: Object.keys(record.variables).length,
            warnings,
          });
        else
          ctx.out.info(
            `Imported ${Object.keys(record.variables).length} variables into environment "${record.name}".`,
          );
      } catch (err) {
        if (err instanceof SyntaxError)
          throw new AppError('IMPORT_ERROR', `Invalid JSON in environment file: ${err.message}`);
        throw err;
      } finally {
        await ctx.close();
      }
    });

  env
    .command('export <name>')
    .description('Export environment (secret values blank unless --include-secrets is explicitly passed)')
    .option('--out <file>', 'Write JSON to file')
    .option('--include-secrets', 'Include secret variable values (dangerous if shared)')
    .action(async (name: string, opts: Record<string, unknown>, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const data = ctx.envService.export(name, Boolean(opts['includeSecrets']));
        const json = JSON.stringify(data, null, 2) + '\n';
        if (opts['out']) {
          atomicWriteFileSync(resolve(flagText(opts['out'])), json);
          if (ctx.out.opts.json) ctx.out.emitJson({ exportedTo: flagText(opts['out']) });
          else ctx.out.info(`Exported environment to ${flagText(opts['out'])}`);
        } else {
          ctx.out.emitJsonRaw(json);
        }
        if (opts['includeSecrets']) ctx.out.warn('Exported environment includes secret values.');
      } finally {
        await ctx.close();
      }
    });

  env
    .command('delete <name>')
    .description('Delete an environment')
    .action(async (name: string, _opts, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const ok = await confirmAction(`Delete environment "${name}" permanently?`, {
          nonInteractive: ctx.globalOpts.nonInteractive,
          assumeYes: ctx.globalOpts.yes,
        });
        if (!ok) {
          if (ctx.globalOpts.nonInteractive && !ctx.globalOpts.yes) {
            throw new AppError(
              'VALIDATION_ERROR',
              `Non-interactive delete requires --yes: stresslab env delete ${name} --yes`,
            );
          }
          ctx.out.info('Cancelled.');
          return;
        }
        const deleted = ctx.envService.delete(name);
        ctx.flush();
        if (!deleted) throw new AppError('NOT_FOUND', `Environment "${name}" not found.`);
        if (ctx.out.opts.json) ctx.out.emitJson({ deleted: name });
        else ctx.out.info(`Deleted environment "${name}".`);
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
