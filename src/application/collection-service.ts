import { z } from 'zod';
import { AppError, formatZodIssues } from '../core/errors.js';
import { redactHeaders } from '../config/redaction.js';
import { HTTP_METHODS, type AuthSpec, type BodySpec, type HttpMethod } from '../http/types.js';
import type {
  CollectionDetail,
  CollectionItem,
  CollectionStore,
  CollectionSummary,
  RequestTemplate,
} from '../storage/ports.js';
import type { EnvironmentService } from './environment-service.js';

const PostmanKeyValue = z.object({
  key: z.string(),
  value: z.unknown().optional(),
  disabled: z.boolean().optional(),
  type: z.string().optional(),
  src: z.unknown().optional(),
});

const PostmanUrlSchema = z.union([
  z.string(),
  z
    .object({
      raw: z.string().optional(),
      host: z.union([z.array(z.union([z.string(), z.number()])), z.string()]).optional(),
      path: z.array(z.union([z.string(), z.number()])).optional(),
      query: z
        .array(
          z.object({
            key: z.string().optional(),
            value: z.unknown().optional(),
            disabled: z.boolean().optional(),
          }),
        )
        .optional(),
      protocol: z.string().optional(),
    })
    .passthrough(),
]);

const PostmanAuthSchema = z
  .object({
    type: z.string(),
    basic: z.array(PostmanKeyValue).optional(),
    bearer: z.array(PostmanKeyValue).optional(),
    apikey: z.array(PostmanKeyValue).optional(),
  })
  .passthrough()
  .optional();

const PostmanRequestSchema = z.union([
  z.string(),
  z
    .object({
      method: z.string().optional(),
      url: PostmanUrlSchema.optional(),
      header: z.array(PostmanKeyValue).optional(),
      body: z
        .object({
          mode: z.string().optional(),
          raw: z.string().optional(),
          options: z.object({ raw: z.object({ language: z.string().optional() }).optional() }).optional(),
          urlencoded: z.array(PostmanKeyValue).optional(),
          formdata: z.array(PostmanKeyValue).optional(),
        })
        .passthrough()
        .optional(),
      auth: PostmanAuthSchema,
      description: z.string().optional(),
    })
    .passthrough(),
]);

interface PostmanItem {
  name?: string;
  item?: PostmanItem[];
  request?: z.infer<typeof PostmanRequestSchema>;
  event?: Array<{ listen?: string; script?: unknown }>;
}

const PostmanItemSchema: z.ZodType<PostmanItem> = z.lazy(() =>
  z.object({
    name: z.string().optional(),
    item: z.array(PostmanItemSchema).optional(),
    request: PostmanRequestSchema.optional(),
    event: z
      .array(z.object({ listen: z.string().optional(), script: z.unknown().optional() }).passthrough())
      .optional(),
  }),
);

const PostmanCollectionSchema = z.object({
  info: z
    .object({
      name: z.string().min(1),
      description: z.unknown().optional(),
      _postman_id: z.string().optional(),
    })
    .passthrough(),
  item: z.array(PostmanItemSchema),
  auth: PostmanAuthSchema,
  variable: z.array(PostmanKeyValue).optional(),
  event: z
    .array(z.object({ listen: z.string().optional(), script: z.unknown().optional() }).passthrough())
    .optional(),
});

export interface CollectionImportResult {
  collection: CollectionDetail;
  warnings: string[];
  importedEnvironmentName: string | null;
}

export class CollectionService {
  constructor(
    private readonly store: CollectionStore,
    private readonly environments?: EnvironmentService,
  ) {}

  list(): CollectionSummary[] {
    return this.store.list();
  }

  get(name: string): CollectionDetail {
    const detail = this.store.get(name);
    if (!detail)
      throw new AppError('NOT_FOUND', `Collection "${name}" not found. Run stresslab collection list.`);
    return detail;
  }

  create(name: string, description = ''): CollectionDetail {
    return this.store.create(name, description, []);
  }

  upsertDetail(detail: CollectionDetail): void {
    const existing = this.store.get(detail.name);
    if (existing) this.store.save({ ...detail, updatedAt: new Date().toISOString() });
    else this.store.create(detail.name, detail.description, detail.items);
  }

  delete(name: string): boolean {
    return this.store.delete(name);
  }

  addRequest(
    collectionName: string,
    req: RequestTemplate,
    folderPath?: string,
  ): { collection: CollectionDetail; item: CollectionItem } {
    const detail = this.store.get(collectionName) ?? this.store.create(collectionName, '', []);
    const parentChildren = ensureFolderPath(detail.items, folderPath);
    const item: CollectionItem = {
      id: crypto.randomUUID(),
      name: req.name,
      kind: 'request',
      request: {
        method: req.method,
        url: req.url,
        headers: req.headers,
        query: req.query,
        body: req.body,
        auth: req.auth,
        timeoutMs: req.timeoutMs,
        assertions: req.assertions,
      },
    };
    parentChildren.push(item);
    detail.updatedAt = new Date().toISOString();
    this.store.save(detail);
    return { collection: detail, item };
  }

  getRequestByPath(collectionName: string, requestPath: string): RequestTemplate {
    const detail = this.get(collectionName);
    const parts = requestPath.split('/').filter(Boolean);
    let children: CollectionItem[] = detail.items;
    let current: CollectionItem | undefined;
    for (let i = 0; i < parts.length; i++) {
      current = children.find((c) => c.name === parts[i] || (i === parts.length - 1 && c.name === parts[i]));
      if (!current)
        throw new AppError(
          'NOT_FOUND',
          `Request "${requestPath}" not found in collection "${collectionName}".`,
        );
      if (current.kind === 'folder') children = current.children ?? [];
    }
    if (!current || current.kind !== 'request' || !current.request) {
      throw new AppError('VALIDATION_ERROR', `"${requestPath}" is a folder, not a request.`);
    }
    return { ...current.request, name: current.name };
  }

  importPostman(raw: unknown, overrideName?: string): CollectionImportResult {
    const parsed = PostmanCollectionSchema.safeParse(raw);
    if (!parsed.success) {
      throw new AppError(
        'IMPORT_ERROR',
        `Invalid Postman Collection (v2/v2.1) data:\n${formatZodIssues(parsed.error)}`,
      );
    }
    const data = parsed.data;
    const name = (overrideName ?? data.info.name).trim();
    const warnings: string[] = [];
    const scriptCount = countScripts(data.event) + countScriptsInItems(data.item);
    if (scriptCount > 0) {
      warnings.push(
        `Ignored ${scriptCount} embedded Postman pre-request/test script block(s). STRESSLAB never executes imported scripts.`,
      );
    }
    if (data.info.description !== undefined && typeof data.info.description !== 'string') {
      warnings.push('Collection description was non-string and was simplified.');
    }

    const items = convertItems(data.item, warnings);
    let collection: CollectionDetail;
    const existing = this.store.get(name);
    if (existing) {
      collection = { ...existing, items, description: descriptionToText(data.info.description) };
      this.store.save(collection);
      warnings.push(`Replaced items of existing collection "${name}".`);
    } else {
      collection = this.store.create(name, descriptionToText(data.info.description), items);
    }

    let importedEnv: string | null = null;
    if (data.variable?.length && this.environments) {
      const envVars: Record<string, { value: string; secret: boolean }> = {};
      for (const v of data.variable) {
        if (v.key) envVars[v.key] = { value: postmanScalar(v.value), secret: false };
      }
      this.environments.importFromUnknown(
        { name, values: Object.entries(envVars).map(([key, v]) => ({ key, value: v.value })) },
        name,
      );
      importedEnv = name;
      warnings.push(
        `Imported ${Object.keys(envVars).length} collection variable(s) into environment "${name}". Pass --env ${name} to use them.`,
      );
    }

    return { collection, warnings, importedEnvironmentName: importedEnv };
  }

  exportPostman(name: string, includeSecrets = false): Record<string, unknown> {
    const detail = this.get(name);
    return {
      info: {
        name: detail.name,
        description: detail.description,
        schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
      },
      item: toPostmanItems(detail.items, includeSecrets),
    };
  }
}

function convertItems(items: PostmanItem[], warnings: string[]): CollectionItem[] {
  const out: CollectionItem[] = [];
  for (const item of items) {
    const name = item.name?.trim() || 'Untitled';
    if (item.item) {
      out.push({
        id: crypto.randomUUID(),
        name,
        kind: 'folder',
        children: convertItems(item.item, warnings),
      });
      continue;
    }
    if (item.request === undefined) {
      warnings.push(`Skipped item "${name}" with no request or folder content.`);
      continue;
    }
    const req = convertPostmanRequest(item.request, warnings, name);
    out.push({ id: crypto.randomUUID(), name, kind: 'request', request: req });
  }
  return out;
}

function convertPostmanRequest(
  raw: z.infer<typeof PostmanRequestSchema>,
  warnings: string[],
  name: string,
): Omit<RequestTemplate, 'name'> {
  if (typeof raw === 'string') {
    return { method: 'GET', url: raw };
  }
  const methodUpper = (raw.method ?? 'GET').toUpperCase();
  if (!(HTTP_METHODS as readonly string[]).includes(methodUpper)) {
    warnings.push(`Request "${name}" has unsupported method ${methodUpper}; skipped.`);
    throw new AppError('IMPORT_ERROR', `Unsupported HTTP method "${methodUpper}" in request "${name}".`);
  }
  const method = methodUpper as HttpMethod;
  const url = postmanUrlToString(raw.url ?? '');

  const headers: Record<string, string> = {};
  for (const h of raw.header ?? []) {
    if (!h.disabled && h.key) headers[h.key] = postmanScalar(h.value);
  }

  let body: BodySpec = { kind: 'none' };
  const b = raw.body;
  if (b?.mode === 'raw' && typeof b.raw === 'string') {
    const lang = b.options?.raw?.language?.toLowerCase();
    if (lang === 'json' || (!lang && looksLikeJson(b.raw))) {
      try {
        body = { kind: 'json', data: JSON.parse(b.raw) };
      } catch {
        body = { kind: 'text', text: b.raw, contentType: 'application/json' };
      }
    } else {
      body = {
        kind: 'text',
        text: b.raw,
        contentType: typeof headers['Content-Type'] === 'string' ? headers['Content-Type'] : undefined,
      };
    }
  } else if (b?.mode === 'urlencoded' && b.urlencoded) {
    body = {
      kind: 'form',
      fields: b.urlencoded
        .filter((kv) => !kv.disabled && kv.key)
        .map((kv) => ({ name: kv.key, value: postmanScalar(kv.value) })),
    };
  } else if (b?.mode === 'formdata' && b.formdata) {
    const fields: Array<{ name: string; value: string; filename?: string }> = [];
    let skippedFiles = 0;
    for (const fd of b.formdata) {
      if (fd.disabled || !fd.key) continue;
      if (fd.type === 'file') {
        skippedFiles += 1;
        continue;
      }
      fields.push({ name: fd.key, value: postmanScalar(fd.value) });
    }
    if (skippedFiles > 0) {
      warnings.push(
        `Request "${name}": skipped ${skippedFiles} local file upload field(s) from Postman formdata (local file paths are never auto-read).`,
      );
    }
    body = { kind: 'multipart', fields };
  } else if (b?.mode && b.mode !== 'none') {
    warnings.push(`Request "${name}" uses unsupported body mode "${b.mode}"; body left empty.`);
  }

  const auth = convertPostmanAuth(raw.auth);
  return { method, url, headers, body, auth };
}

function convertPostmanAuth(auth: z.infer<typeof PostmanAuthSchema>): AuthSpec | undefined {
  if (!auth || auth.type === 'noauth') return undefined;
  const pick = (arr: Array<z.infer<typeof PostmanKeyValue>> | undefined, key: string): string =>
    postmanScalar(arr?.find((kv) => kv.key === key)?.value);
  if (auth.type === 'basic')
    return { type: 'basic', username: pick(auth.basic, 'username'), password: pick(auth.basic, 'password') };
  if (auth.type === 'bearer') return { type: 'bearer', token: pick(auth.bearer, 'token') };
  if (auth.type === 'apikey') {
    const key = pick(auth.apikey, 'key');
    const value = pick(auth.apikey, 'value');
    const location = pick(auth.apikey, 'in') || 'header';
    return { type: 'apiKey', key, value, in: location === 'query' ? 'query' : 'header' };
  }
  return undefined;
}

function postmanUrlToString(url: z.infer<typeof PostmanUrlSchema>): string {
  if (typeof url === 'string') return url;
  if (url.raw) {
    // Prefer raw URL when valid enough, appending non-disabled query params if raw has none.
    const base = url.raw;
    const extra = (url.query ?? []).filter((q) => q.key && !q.disabled);
    if (!extra.length) return base;
    try {
      const u = new URL(base.replace(/^http:\/\//, 'http://').replace(/^https:\/\//, 'https://'));
      for (const q of extra) u.searchParams.append(String(q.key), postmanScalar(q.value));
      return u.toString();
    } catch {
      return base;
    }
  }
  const protocol = url.protocol || 'https';
  const host = Array.isArray(url.host) ? url.host.join('.') : String(url.host ?? 'localhost');
  const path = (url.path ?? []).map(String).join('/');
  return `${protocol}://${host}${path ? `/${path}` : ''}`;
}

function toPostmanItems(items: CollectionItem[], includeSecrets: boolean): Array<Record<string, unknown>> {
  return items.map((item) => {
    if (item.kind === 'folder') {
      return { name: item.name, item: toPostmanItems(item.children ?? [], includeSecrets) };
    }
    const r = item.request ?? { method: 'GET', url: '' };
    const headers = Object.entries(redactHeaders(r.headers ?? {}))
      .filter(([, v]) => includeSecrets || v !== '[REDACTED]')
      .map(([key, value]) => ({
        key,
        value: Array.isArray(value) ? value.join(',') : String(value),
        disabled: false,
      }));
    const body = toPostmanBody(r.body);
    return {
      name: item.name,
      request: {
        method: r.method,
        header: headers,
        url: r.url,
        ...(body ? { body } : {}),
        ...(r.auth && r.auth.type !== 'none' ? { auth: toPostmanAuth(r.auth, includeSecrets) } : {}),
      },
    };
  });
}

function toPostmanBody(body: BodySpec | undefined): Record<string, unknown> | null {
  if (!body || body.kind === 'none') return null;
  if (body.kind === 'json')
    return { mode: 'raw', raw: JSON.stringify(body.data, null, 2), options: { raw: { language: 'json' } } };
  if (body.kind === 'text') return { mode: 'raw', raw: body.text };
  if (body.kind === 'form')
    return {
      mode: 'urlencoded',
      urlencoded: body.fields.map((f) => ({ key: f.name, value: f.value, type: 'text' })),
    };
  return {
    mode: 'formdata',
    formdata: body.fields.map((f) => ({ key: f.name, value: f.value, type: 'text' })),
  };
}

function toPostmanAuth(auth: AuthSpec, includeSecrets: boolean): Record<string, unknown> {
  if (auth.type === 'none') return {};
  const safe = (val: string, secret: boolean): string => (secret && !includeSecrets ? '' : val);
  if (auth.type === 'basic') {
    return {
      type: 'basic',
      basic: [
        { key: 'username', value: safe(auth.username, false), type: 'string' },
        { key: 'password', value: safe(auth.password, true), type: 'string' },
      ],
    };
  }
  if (auth.type === 'bearer') {
    return { type: 'bearer', bearer: [{ key: 'token', value: safe(auth.token, true), type: 'string' }] };
  }
  return {
    type: 'apikey',
    apikey: [
      { key: 'key', value: auth.key, type: 'string' },
      { key: 'value', value: safe(auth.value, true), type: 'string' },
      { key: 'in', value: auth.in, type: 'string' },
    ],
  };
}

function ensureFolderPath(items: CollectionItem[], folderPath?: string): CollectionItem[] {
  if (!folderPath?.trim()) return items;
  const segments = folderPath
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  let current = items;
  for (const seg of segments) {
    let folder = current.find((i) => i.kind === 'folder' && i.name === seg);
    if (!folder) {
      folder = { id: crypto.randomUUID(), name: seg, kind: 'folder', children: [] };
      current.push(folder);
    }
    current = folder.children!;
  }
  return current;
}

function looksLikeJson(text: string): boolean {
  const t = text.trim();
  return (t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'));
}

function descriptionToText(desc: unknown): string {
  if (typeof desc === 'string') return desc;
  if (desc && typeof desc === 'object' && 'content' in (desc as Record<string, unknown>)) {
    return postmanScalar((desc as Record<string, unknown>).content);
  }
  return '';
}

function countScripts(events?: Array<{ script?: unknown }>): number {
  if (!events) return 0;
  return events.filter((e) => e.script !== undefined).length;
}

function countScriptsInItems(items: PostmanItem[]): number {
  let n = 0;
  for (const item of items) {
    n += countScripts(item.event);
    if (item.item) n += countScriptsInItems(item.item);
  }
  return n;
}

function postmanScalar(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value) ?? '';
}
