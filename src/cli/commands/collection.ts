import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import type { Command } from 'commander';
import { AppError } from '../../core/errors.js';
import { atomicWriteFileSync, ensureDir } from '../../core/fs-utils.js';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import type { CliContext } from '../context.js';
import { addRequestFlags, executeAndPrintRequest, requestSpecFromFlags } from './request.js';
import type { CollectionItem } from '../../storage/ports.js';

const NativeItemSchema: z.ZodType<CollectionItem> = z.lazy(
  () =>
    z.object({
      id: z.string().optional().default(''),
      name: z.string().min(1),
      kind: z.enum(['folder', 'request']),
      children: z.array(NativeItemSchema).optional(),
      request: z
        .object({
          method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']),
          url: z.string().min(1),
          headers: z.record(z.string(), z.string()).optional(),
          query: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
        })
        .passthrough()
        .optional(),
    }) as z.ZodType<CollectionItem>,
);

export function registerCollectionCommands(
  program: Command,
  getCtx: (cmd: Command) => Promise<CliContext>,
): void {
  const col = program
    .command('collection')
    .description('Organize API requests in collections with nested folders');

  col
    .command('list')
    .description('List saved collections')
    .action(async (_opts, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const list = ctx.collectionService.list();
        if (ctx.out.opts.json) ctx.out.emitJson(list);
        else {
          ctx.out.table(
            ['Name', 'Folders', 'Requests', 'Description'],
            list.map((c) => [
              c.name,
              String(c.folderCount),
              String(c.requestCount),
              c.description.slice(0, 50),
            ]),
          );
          if (!list.length)
            ctx.out.info(
              'No collections saved yet. Use `stresslab collection new <name>` or `stresslab collection import <file>`.',
            );
        }
      } finally {
        await ctx.close();
      }
    });

  col
    .command('show <name>')
    .description('Show a collection tree (folders and requests)')
    .action(async (name: string, _opts, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const detail = ctx.collectionService.get(name);
        if (ctx.out.opts.json) ctx.out.emitJson(detail);
        else {
          ctx.out.plain(`${detail.name} — ${detail.description || '(no description)'}`);
          printTree(ctx, detail.items, '');
        }
      } finally {
        await ctx.close();
      }
    });

  col
    .command('new <name>')
    .description('Create a new empty collection')
    .option('-d, --description <text>', 'Collection description', '')
    .action(async (name: string, opts: Record<string, unknown>, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const created = ctx.collectionService.create(name, flagText(opts['description'] ?? ''));
        ctx.flush();
        if (ctx.out.opts.json) ctx.out.emitJson(created);
        else ctx.out.info(`Created collection "${created.name}".`);
      } finally {
        await ctx.close();
      }
    });

  const addCmd = col
    .command('add <collection> <method> <url>')
    .description('Add a request to a collection (optionally inside a nested --folder path like Auth/Admin)')
    .requiredOption('--name <name>', 'Request name')
    .option('--folder <path>', 'Slash-separated folder path (created if missing)');
  addRequestFlags(addCmd);
  addCmd.action(
    async (
      collectionName: string,
      method: string,
      url: string,
      opts: Record<string, unknown>,
      command: Command,
    ) => {
      const ctx = await getCtx(command);
      try {
        const spec = requestSpecFromFlags(method, url, opts);
        const { item } = ctx.collectionService.addRequest(
          collectionName,
          { ...spec, name: flagText(opts['name']) },
          opts['folder'] as string | undefined,
        );
        ctx.flush();
        if (ctx.out.opts.json) ctx.out.emitJson(item);
        else
          ctx.out.info(
            `Added request "${item.name}" to collection "${collectionName}"${opts['folder'] ? ` in folder "${flagText(opts['folder'])}"` : ''}.`,
          );
      } finally {
        await ctx.close();
      }
    },
  );

  col
    .command('import <file>')
    .description('Import a Postman Collection v2/v2.1 JSON file (or STRESSLAB native JSON) with validation')
    .option('--name <name>', 'Override collection name')
    .action(async (file: string, opts: Record<string, unknown>, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const rawText = readFileSync(file, 'utf8');
        if (rawText.length > 10 * 1024 * 1024)
          throw new AppError('IMPORT_ERROR', 'Collection file exceeds 10 MB import limit.');
        const raw: unknown =
          file.endsWith('.yaml') || file.endsWith('.yml') ? parseYaml(rawText) : JSON.parse(rawText);
        let summary: unknown;
        if (raw && typeof raw === 'object' && 'info' in (raw as Record<string, unknown>)) {
          const result = ctx.collectionService.importPostman(raw, opts['name'] as string | undefined);
          for (const w of result.warnings) ctx.out.warn(w);
          summary = {
            name: result.collection.name,
            importedFrom: 'postman',
            warnings: result.warnings,
            items: result.collection.items.length,
          };
        } else {
          const parsed = z
            .object({
              name: z.string().min(1),
              description: z.string().optional(),
              items: z.array(NativeItemSchema).default([]),
            })
            .safeParse(raw);
          if (!parsed.success)
            throw new AppError(
              'IMPORT_ERROR',
              'File is neither a valid Postman v2/v2.1 collection nor a STRESSLAB native collection JSON.',
            );
          const name = (opts['name'] as string) ?? parsed.data.name;
          const existing = ctx.collectionService
            .list()
            .find((c) => c.name.toLowerCase() === name.toLowerCase());
          const detail = existing
            ? ctx.collectionService.get(existing.name)
            : {
                name,
                description: parsed.data.description ?? '',
                items: [],
                updatedAt: new Date().toISOString(),
              };
          ctx.collectionService.upsertDetail({
            ...detail,
            description: parsed.data.description ?? detail.description,
            items: normalizeNativeItems(parsed.data.items),
          });
          summary = { name, importedFrom: 'native', itemCount: parsed.data.items.length };
        }
        ctx.flush();
        if (ctx.out.opts.json) ctx.out.emitJson(summary);
        else ctx.out.info(`Imported collection "${(summary as { name: string }).name}" successfully.`);
      } catch (err) {
        if (err instanceof SyntaxError)
          throw new AppError('IMPORT_ERROR', `Invalid JSON in collection file: ${err.message}`);
        throw err;
      } finally {
        await ctx.close();
      }
    });

  col
    .command('export <name>')
    .description('Export a collection as Postman v2.1 JSON (secrets stripped by default)')
    .option('--out <file>', 'Write to file instead of stdout')
    .option('--include-secrets', 'Include auth tokens/passwords in export (default strips them)')
    .action(async (name: string, opts: Record<string, unknown>, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const exported = ctx.collectionService.exportPostman(name, Boolean(opts['includeSecrets']));
        const json = JSON.stringify(exported, null, 2) + '\n';
        if (opts['out']) {
          const outPath = resolve(flagText(opts['out']));
          ensureDir(dirname(outPath));
          atomicWriteFileSync(outPath, json);
          if (ctx.out.opts.json)
            ctx.out.emitJson({ exportedTo: outPath, includeSecrets: Boolean(opts['includeSecrets']) });
          else ctx.out.info(`Exported collection to ${outPath}`);
        } else {
          ctx.out.emitJsonRaw(json);
        }
        if (opts['includeSecrets'])
          ctx.out.warn('Exported file contains credentials/secrets. Store it securely and never commit it.');
      } finally {
        await ctx.close();
      }
    });

  const runColCmd = col
    .command('run <collection> <requestPath>')
    .description(
      'Execute a saved request from a collection (requestPath can be Folder/Request or Request name)',
    );
  addRequestFlags(runColCmd);
  runColCmd.action(
    async (collectionName: string, requestPath: string, opts: Record<string, unknown>, command: Command) => {
      const ctx = await getCtx(command);
      try {
        const saved = ctx.collectionService.getRequestByPath(collectionName, requestPath);
        const cliSpec = requestSpecFromFlags(saved.method, saved.url, opts);
        const spec = {
          ...saved,
          method: opts['method'] !== undefined ? cliSpec.method : saved.method,
          url: saved.url,
          headers: { ...(saved.headers ?? {}), ...(cliSpec.headers ?? {}) },
          body: cliSpec.body && cliSpec.body.kind !== 'none' ? cliSpec.body : saved.body,
        };
        const code = await executeAndPrintRequest(ctx, spec, opts);
        process.exitCode = code;
      } finally {
        ctx.flush();
        await ctx.close();
      }
    },
  );
}

function printTree(ctx: CliContext, items: CollectionItem[], indent: string): void {
  for (const item of items) {
    if (item.kind === 'folder') {
      ctx.out.plain(`${indent}📁 ${item.name}`);
      printTree(ctx, item.children ?? [], `${indent}  `);
    } else {
      ctx.out.plain(`${indent}- ${item.request?.method ?? 'GET'} ${item.name}  ${item.request?.url ?? ''}`);
    }
  }
}

function normalizeNativeItems(items: CollectionItem[]): CollectionItem[] {
  return items.map((i) => ({
    ...i,
    id: i.id || crypto.randomUUID(),
    children: i.children ? normalizeNativeItems(i.children) : undefined,
  }));
}

function flagText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new Error(`Expected string/number CLI option value, got ${typeof value}`);
}
