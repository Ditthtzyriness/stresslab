import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { AppError, formatZodIssues } from '../core/errors.js';
import { fileExists } from '../core/fs-utils.js';

export const AppConfigSchema = z.object({
  storage: z
    .object({
      directory: z.string().min(1).default('.stresslab'),
      max_history_entries: z.number().int().min(50).max(50_000).default(1_000),
      max_run_records: z.number().int().min(10).max(10_000).default(500),
    })
    .prefault({}),
  safety: z
    .object({
      allow_private_targets: z.boolean().default(false),
      max_users_cap: z.number().int().min(1).max(10_000).default(1_000),
      max_rps_cap: z.number().int().min(1).max(20_000).default(2_000),
      max_duration_seconds: z.number().int().min(1).max(14_400).default(3_600),
    })
    .prefault({}),
  http: z
    .object({
      timeout_ms: z.number().int().min(50).max(120_000).default(30_000),
      max_response_bytes: z
        .number()
        .int()
        .min(1024)
        .max(100 * 1024 * 1024)
        .default(10 * 1024 * 1024),
      max_redirects: z.number().int().min(0).max(20).default(5),
      keep_alive: z.boolean().default(true),
    })
    .prefault({}),
  engine: z
    .object({
      max_endpoint_labels: z.number().int().min(8).max(2_000).default(100),
      timeseries_max_windows: z.number().int().min(60).max(86_400).default(7_200),
      max_generator_rss_mb: z.number().int().min(64).max(32_768).default(1_536),
      event_loop_lag_warn_ms: z.number().int().min(5).max(5_000).default(50),
    })
    .prefault({}),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;
export type RawAppConfig = z.input<typeof AppConfigSchema>;

export const DEFAULT_CONFIG: AppConfig = AppConfigSchema.parse({});

export function parseConfig(input: unknown): AppConfig {
  const result = AppConfigSchema.safeParse(input ?? {});
  if (!result.success) {
    throw new AppError('CONFIG_ERROR', `Invalid configuration:\n${formatZodIssues(result.error)}`);
  }
  return result.data;
}

export function loadConfigFile(startDir: string): { config: AppConfig; path: string | null } {
  const candidates = ['stresslab.config.yaml', 'stresslab.config.yml', 'stresslab.config.json'];
  for (const name of candidates) {
    const candidate = join(startDir, name);
    if (!fileExists(candidate)) continue;
    let parsed: unknown;
    try {
      parsed = name.endsWith('.json')
        ? JSON.parse(readFileSync(candidate, 'utf8'))
        : parseYaml(readFileSync(candidate, 'utf8'));
    } catch (err) {
      throw new AppError(
        'CONFIG_ERROR',
        `Failed to parse config file ${candidate}: ${(err as Error).message}`,
        { cause: err },
      );
    }
    return {
      config: parseConfig(parsed),
      path: isAbsolute(candidate) ? candidate : join(startDir, candidate),
    };
  }
  return { config: parseConfig({}), path: null };
}

export function resolveStorageDir(startDir: string, config: AppConfig): string {
  const dir = config.storage.directory;
  return isAbsolute(dir) ? dir : join(startDir, dir);
}
