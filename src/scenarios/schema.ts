import { z } from 'zod';
import { HTTP_METHODS } from '../http/types.js';
import { AssertionSchema } from '../assertions/engine.js';

export const TEST_MODES = ['load', 'stress', 'spike', 'soak', 'smoke'] as const;
export type TestMode = (typeof TEST_MODES)[number];

const DurationInput = z.union([z.string().min(1), z.number().positive()]);

const ExtractorSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Extractor name must be a valid identifier'),
    from: z.enum(['json', 'header']),
    path: z.string().min(1).max(256),
    optional: z.boolean().default(false),
  })
  .strict();

const RetrySchema = z
  .object({
    count: z.number().int().min(0).max(5).default(0),
    backoff_ms: z.number().int().min(0).max(30_000).default(200),
    on: z
      .array(z.enum(['timeout', 'connection', 'http_5xx', 'assertion_failed']))
      .min(1)
      .default(['timeout', 'connection']),
  })
  .strict();

const StepSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    method: z.enum(HTTP_METHODS).default('GET'),
    path: z.string().min(1).max(4096),
    headers: z.record(z.string(), z.string()).optional(),
    query: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
    json: z.unknown().optional(),
    body: z.string().optional(),
    content_type: z.string().max(128).optional(),
    form: z.record(z.string(), z.string()).optional(),
    multipart: z
      .array(
        z
          .object({
            name: z.string().min(1),
            value: z.string(),
            filename: z.string().optional(),
            content_type: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
    auth: z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('bearer'), token: z.string() }).strict(),
        z.object({ type: z.literal('basic'), username: z.string(), password: z.string() }).strict(),
        z
          .object({
            type: z.literal('apiKey'),
            key: z.string(),
            value: z.string(),
            in: z.enum(['header', 'query']).default('header'),
          })
          .strict(),
      ])
      .optional(),
    assertions: z.array(AssertionSchema).max(50).default([]),
    extract: z.array(ExtractorSchema).max(30).default([]),
    think_time: z.union([z.string().min(1), z.number().int().min(0).max(60_000)]).optional(),
    timeout_ms: z.number().int().min(50).max(120_000).optional(),
  })
  .strict()
  .superRefine((step, ctx) => {
    const bodyKinds = [
      step.json !== undefined,
      step.body !== undefined,
      step.form !== undefined,
      step.multipart !== undefined,
    ].filter(Boolean).length;
    if (bodyKinds > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Specify only one body type per request: json, body, form, or multipart',
      });
    }
  });

const ThresholdsSchema = z
  .object({
    http_req_failed: z.union([z.string(), z.number()]).optional(),
    p50: z.union([z.string(), z.number()]).optional(),
    p90: z.union([z.string(), z.number()]).optional(),
    p95: z.union([z.string(), z.number()]).optional(),
    p99: z.union([z.string(), z.number()]).optional(),
    avg: z.union([z.string(), z.number()]).optional(),
    min_rps: z.number().positive().optional(),
  })
  .strict();

export const ScenarioFileSchema = z
  .object({
    name: z.string().min(1).max(120),
    target: z.string().url().max(2048),
    mode: z.enum(TEST_MODES).default('load'),
    environment: z.string().min(1).optional(),
    variables: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
    authorization: z
      .object({
        confirmed: z.boolean().default(false),
      })
      .strict()
      .default({ confirmed: false }),
    scheduling: z.enum(['closed', 'open']).optional(),
    rate: z.number().positive().optional(),
    scenario: z
      .object({
        duration: DurationInput.optional(),
        users: z
          .object({
            start: z.number().int().min(0).max(10_000).default(1),
            target: z.number().int().min(1).max(10_000).default(10),
            ramp_up: DurationInput.optional(),
            ramp_down: DurationInput.optional(),
          })
          .strict()
          .optional(),
        iterations: z.number().int().min(1).max(100_000_000).optional(),
        think_time: z.union([z.string().min(1), z.number().int().min(0).max(60_000)]).optional(),
        stress_steps: z.number().int().min(2).max(20).optional(),
        spike_duration: DurationInput.optional(),
      })
      .strict()
      .default({}),
    requests: z.array(StepSchema).min(1).max(200),
    thresholds: ThresholdsSchema.optional(),
    retry: RetrySchema.optional(),
    safety: z
      .object({
        allow_private: z.boolean().default(false),
        max_users: z.number().int().min(1).max(10_000).optional(),
        max_rps: z.number().int().min(1).max(20_000).optional(),
      })
      .strict()
      .optional(),
    http: z
      .object({
        timeout_ms: z.number().int().min(50).max(120_000).default(30_000),
        keep_alive: z.boolean().default(true),
        follow_redirects: z.boolean().default(true),
      })
      .strict()
      .default({ timeout_ms: 30_000, keep_alive: true, follow_redirects: true }),
    generator: z
      .object({
        max_rss_mb: z.number().int().min(64).max(32_768).default(1536),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ScenarioFile = z.infer<typeof ScenarioFileSchema>;
export type StepFile = z.infer<typeof StepSchema>;
export type ExtractorFile = z.infer<typeof ExtractorSchema>;
