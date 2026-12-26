import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { Command } from 'commander';
import { AppError } from '../../core/errors.js';
import { HTTP_METHODS, type BodySpec, type HttpMethod, type HttpRequestSpec } from '../../http/types.js';
import type { CliContext } from '../context.js';
import { printSingleResult } from '../output/formatter.js';
import type { AssertionSpec } from '../../assertions/engine.js';

export function addRequestFlags(cmd: Command): Command {
  return cmd
    .option('-H, --header <pair...>', 'Header in "Key: Value" or "Key=Value" format (repeatable)')
    .option('-q, --query <pair...>', 'Query parameter Key=Value (repeatable)')
    .option('-d, --data <body>', 'Raw body string, JSON string, or @path/to/file to read body from file')
    .option('--json-body <json>', 'JSON request body string')
    .option('--form <pair...>', 'Form URL-encoded field Key=Value (repeatable)')
    .option(
      '--multipart <field...>',
      'Multipart field Key=Value or Key=@file (repeatable; reads file content into memory, max 5 MB/file)',
    )
    .option('--content-type <ct>', 'Override Content-Type header')
    .option('--auth-basic <user:pass>', 'HTTP Basic authentication')
    .option('--bearer <token>', 'Bearer authentication token (supports {{env:VAR}} with --env or literal)')
    .option('--timeout <ms>', 'Request timeout in milliseconds', (v) => parseIntFlag(v, 'timeout'))
    .option('--max-redirects <n>', 'Maximum redirects to follow', (v) => parseIntFlag(v, 'max-redirects'))
    .option('--no-redirect', 'Disable redirect following')
    .option('--no-keep-alive', 'Disable HTTP keep-alive connection reuse')
    .option('--env <name>', 'Environment name for {{variable}} interpolation')
    .option('--set <pair...>', 'Extra variable Key=Value (repeatable)')
    .option('--allow-private', 'Opt-in to private/loopback targets you own or are authorized to test')
    .option('--expect-status <code>', 'Assert expected HTTP status code', (v) =>
      parseIntFlag(v, 'expect-status'),
    )
    .option('--assert-contains <text...>', 'Assert response body contains text (repeatable)')
    .option(
      '--max-display <chars>',
      'Max characters of response body to print',
      (v) => parseIntFlag(v, 'max-display'),
      64_000,
    )
    .option('--no-history', 'Do not save this request to local history');
}

export function parseKeyValuePairs(
  items: string[] | undefined,
  separatorHint = ':',
): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  for (const raw of items ?? []) {
    let idx = raw.indexOf('=');
    if (separatorHint === ':' || (idx === -1 && raw.includes(':'))) {
      const colonIdx = raw.indexOf(':');
      if (colonIdx !== -1 && (idx === -1 || colonIdx < idx)) idx = colonIdx;
    }
    if (idx <= 0)
      throw new AppError(
        'VALIDATION_ERROR',
        `Invalid key-value pair "${raw}". Expected Key=Value${separatorHint === ':' ? ' or Key: Value' : ''}.`,
      );
    out.push({ key: raw.slice(0, idx).trim(), value: raw.slice(idx + 1).trimStart() });
  }
  return out;
}

export function requestSpecFromFlags(
  methodRaw: string,
  url: string,
  opts: Record<string, unknown>,
): HttpRequestSpec {
  const method = methodRaw.toUpperCase();
  if (!(HTTP_METHODS as readonly string[]).includes(method)) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Unsupported method "${method}". Supported: ${HTTP_METHODS.join(', ')}`,
    );
  }
  const headers: Record<string, string> = {};
  for (const kv of parseKeyValuePairs(opts['header'] as string[] | undefined, ':'))
    headers[kv.key] = kv.value;

  const query: Record<string, string | string[]> = {};
  for (const kv of parseKeyValuePairs(opts['query'] as string[] | undefined, '=')) {
    const prev = query[kv.key];
    query[kv.key] =
      prev === undefined ? kv.value : Array.isArray(prev) ? [...prev, kv.value] : [prev, kv.value];
  }

  let body: BodySpec = { kind: 'none' };
  if (opts['jsonBody'] !== undefined) {
    try {
      body = { kind: 'json', data: JSON.parse(flagText(opts['jsonBody'])) };
    } catch {
      throw new AppError('VALIDATION_ERROR', '--json-body is not valid JSON.');
    }
  } else if (opts['data'] !== undefined) {
    let text = flagText(opts['data']);
    if (text.startsWith('@')) {
      const filePath = text.slice(1);
      assertFileReadableSize(filePath, 20 * 1024 * 1024);
      text = readFileSync(filePath, 'utf8');
    }
    const trimmed = text.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        body = { kind: 'json', data: JSON.parse(trimmed) };
      } catch {
        body = { kind: 'text', text };
      }
    } else {
      body = { kind: 'text', text };
    }
  } else if (opts['form'] !== undefined) {
    body = {
      kind: 'form',
      fields: parseKeyValuePairs(opts['form'] as string[], '=').map((kv) => ({
        name: kv.key,
        value: kv.value,
      })),
    };
  } else if (opts['multipart'] !== undefined) {
    const fields: Extract<BodySpec, { kind: 'multipart' }>['fields'] = [];
    for (const kv of parseKeyValuePairs(opts['multipart'] as string[], '=')) {
      if (kv.value.startsWith('@')) {
        const filePath = kv.value.slice(1);
        assertFileReadableSize(filePath, 5 * 1024 * 1024);
        fields.push({
          name: kv.key,
          value: readFileSync(filePath).toString('base64'),
          filename: basename(filePath),
          encoding: 'base64',
        });
      } else {
        fields.push({ name: kv.key, value: kv.value });
      }
    }
    body = { kind: 'multipart', fields };
  }

  if (opts['contentType']) headers['Content-Type'] = flagText(opts['contentType']);

  const auth: HttpRequestSpec['auth'] =
    opts['authBasic'] !== undefined
      ? (() => {
          const raw = flagText(opts['authBasic']);
          const idx = raw.indexOf(':');
          if (idx === -1) throw new AppError('VALIDATION_ERROR', '--auth-basic expects user:password');
          return { type: 'basic', username: raw.slice(0, idx), password: raw.slice(idx + 1) };
        })()
      : opts['bearer'] !== undefined
        ? { type: 'bearer', token: flagText(opts['bearer']) }
        : { type: 'none' };

  let maxRedirects = opts['maxRedirects'] !== undefined ? Number(opts['maxRedirects']) : undefined;
  if (opts['redirect'] === false) maxRedirects = 0;

  return {
    method: method as HttpMethod,
    url,
    headers,
    query,
    body,
    auth,
    timeoutMs: opts['timeout'] !== undefined ? Number(opts['timeout']) : undefined,
    maxRedirects,
    keepAlive: opts['keepAlive'] === false ? false : undefined,
  };
}

export async function executeAndPrintRequest(
  ctx: CliContext,
  spec: HttpRequestSpec,
  opts: Record<string, unknown>,
  assertions?: AssertionSpec[],
): Promise<number> {
  const service = ctx.createRequestService(Boolean(opts['allowPrivate']));
  const outcome = await service.execute(
    spec,
    {
      envName: opts['env'] as string | undefined,
      extraVars: Object.fromEntries(
        parseKeyValuePairs(opts['set'] as string[] | undefined, '=').map((kv) => [kv.key, kv.value]),
      ),
      assertions: [...(specAssertions(spec) ?? []), ...assertionsFromFlags(opts), ...(assertions ?? [])],
      saveHistory: opts['history'] !== false,
      maxPreviewChars: 16_384,
    },
    ctxShutdownSignal(),
  );
  ctx.flush();
  printSingleResult(
    ctx.out,
    outcome.result,
    outcome.assertions,
    Number(opts['maxDisplay'] ?? 64_000),
    outcome.secretValues,
  );
  if (!outcome.result.ok) return 1;
  return outcome.assertionsPassed ? 0 : 2;
}

export function assertionsFromFlags(opts: Record<string, unknown>): AssertionSpec[] {
  const assertions: AssertionSpec[] = [];
  if (opts['expectStatus'] !== undefined) {
    assertions.push({ type: 'status', expected: Number(opts['expectStatus']) });
  }
  for (const text of (opts['assertContains'] as string[] | undefined) ?? []) {
    assertions.push({ type: 'bodyContains', value: text });
  }
  return assertions;
}

function specAssertions(
  spec: HttpRequestSpec & { assertions?: AssertionSpec[] },
): AssertionSpec[] | undefined {
  return (spec as { assertions?: AssertionSpec[] }).assertions;
}

function ctxShutdownSignal(): AbortSignal | undefined {
  return undefined;
}

function parseIntFlag(value: string, name: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0)
    throw new AppError('VALIDATION_ERROR', `--${name} expects a non-negative integer, got "${value}"`);
  return n;
}

function assertFileReadableSize(filePath: string, maxBytes: number): void {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) throw new Error('not a regular file');
    if (st.size > maxBytes) throw new Error(`file exceeds ${Math.round(maxBytes / 1024 / 1024)} MB limit`);
  } catch (err) {
    throw new AppError('VALIDATION_ERROR', `Cannot read body file "${filePath}": ${(err as Error).message}`);
  }
}

export function registerRequestCommand(
  program: Command,
  getCtx: (cmd: Command) => Promise<CliContext>,
): void {
  const cmd = program
    .command('request <method> <url>')
    .description('Send a single HTTP request and inspect response headers, body, and timing');
  addRequestFlags(cmd);
  cmd.action(async (method: string, url: string, _opts: unknown, command: Command) => {
    const ctx = await getCtx(command);
    try {
      const opts = command.opts();
      const spec = requestSpecFromFlags(method, url, opts);
      const code = await executeAndPrintRequest(ctx, spec, opts);
      process.exitCode = code;
    } finally {
      ctx.flush();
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
