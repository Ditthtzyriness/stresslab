import { z } from 'zod';
import { AppError, formatZodIssues } from '../core/errors.js';
import { isSecretKey } from '../config/redaction.js';
import type { EnvironmentRecord, EnvironmentStore, EnvironmentVariable } from '../storage/ports.js';

const PostmanEnvSchema = z.object({
  name: z.string().min(1).optional(),
  values: z
    .array(
      z.object({
        key: z.string(),
        value: z.unknown().optional(),
        type: z.string().optional(),
        enabled: z.boolean().optional(),
      }),
    )
    .optional(),
});

export class EnvironmentService {
  constructor(private readonly store: EnvironmentStore) {}

  list(): EnvironmentRecord[] {
    return this.store.list();
  }

  get(name: string): EnvironmentRecord {
    const env = this.store.get(name);
    if (!env)
      throw new AppError(
        'NOT_FOUND',
        `Environment "${name}" not found. Create it with: stresslab env create ${name}`,
      );
    return env;
  }

  create(name: string): EnvironmentRecord {
    if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/.test(name)) {
      throw new AppError(
        'VALIDATION_ERROR',
        'Environment name must be 1-64 chars (letters, digits, space, dot, dash, underscore).',
      );
    }
    return this.store.upsert(name, {});
  }

  setVariable(name: string, key: string, value: string, secret = false): EnvironmentRecord {
    if (!key.trim()) throw new AppError('VALIDATION_ERROR', 'Variable key cannot be empty.');
    const current = this.store.get(name)?.variables ?? {};
    current[key] = { value, secret: secret || isSecretKey(key) };
    return this.store.upsert(name, current);
  }

  delete(name: string): boolean {
    return this.store.delete(name);
  }

  toFlatVariables(env: EnvironmentRecord): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(env.variables)) out[k] = v.value;
    return out;
  }

  secretValuesOf(env: EnvironmentRecord | null | undefined): string[] {
    if (!env) return [];
    const values: string[] = [];
    for (const [k, entry] of Object.entries(env.variables)) {
      if ((entry.secret || isSecretKey(k)) && entry.value.length >= 3) values.push(entry.value);
    }
    return values;
  }

  importFromUnknown(raw: unknown, overrideName?: string): { record: EnvironmentRecord; warnings: string[] } {
    const warnings: string[] = [];
    let name = overrideName;
    const vars: Record<string, EnvironmentVariable> = {};

    if (raw && typeof raw === 'object' && 'values' in (raw as Record<string, unknown>)) {
      const parsed = PostmanEnvSchema.safeParse(raw);
      if (!parsed.success) {
        throw new AppError(
          'IMPORT_ERROR',
          `Invalid Postman environment format:\n${formatZodIssues(parsed.error)}`,
        );
      }
      name = overrideName ?? parsed.data.name;
      if (!name)
        throw new AppError('VALIDATION_ERROR', 'Environment name missing. Pass --name or name in file.');
      for (const item of parsed.data.values ?? []) {
        if (item.enabled === false) continue;
        const value =
          item.value === undefined
            ? ''
            : typeof item.value === 'string'
              ? item.value
              : typeof item.value === 'number' || typeof item.value === 'boolean'
                ? String(item.value)
                : (JSON.stringify(item.value) ?? '');
        const secret = item.type === 'secret' || isSecretKey(item.key);
        vars[item.key] = { value, secret };
      }
      if (parsed.data.values?.some((v) => v.enabled === false)) {
        warnings.push('Disabled Postman variables were not imported.');
      }
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const map = raw as Record<string, unknown>;
      for (const [k, v] of Object.entries(map)) {
        if (k === 'name') continue;
        vars[k] = { value: String(v), secret: isSecretKey(k) };
      }
      if (!name)
        throw new AppError(
          'VALIDATION_ERROR',
          'Environment name required (pass --name for flat JSON files).',
        );
    } else {
      throw new AppError(
        'IMPORT_ERROR',
        'Unsupported environment JSON format. Expected Postman environment or key/value object.',
      );
    }

    if (!name) throw new AppError('VALIDATION_ERROR', 'Environment name missing.');
    const record = this.store.upsert(name, vars);
    return { record, warnings };
  }

  export(name: string, includeSecrets = false): Record<string, unknown> {
    const env = this.get(name);
    const values = Object.entries(env.variables).map(([key, v]) => {
      const secret = v.secret || isSecretKey(key);
      return {
        key,
        value: secret && !includeSecrets ? '' : v.value,
        type: secret ? 'secret' : 'default',
        enabled: true,
      };
    });
    return { name: env.name, values, _postman_variable_scope: 'environment', _postman_export_format: '2.1' };
  }
}
