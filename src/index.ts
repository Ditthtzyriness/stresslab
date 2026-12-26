// STRESSLAB public library entry point.
export { APP_NAME, APP_TAGLINE, getAppVersion } from './core/version.js';
export { AppError, ExitCode, formatZodIssues } from './core/errors.js';
export type { ExitCodeValue } from './core/errors.js';
export { RunScope, sleep } from './core/lifecycle.js';

export { HttpClient } from './http/client.js';
export type { HttpClientOptions } from './http/client.js';
export { HTTP_METHODS } from './http/types.js';
export type {
  AuthSpec,
  BodySpec,
  HttpMethod,
  HttpRequestSpec,
  HttpResponseInfo,
  HttpResult,
} from './http/types.js';
export { classifyError } from './http/classify.js';
export type { HttpErrorKind } from './http/classify.js';
export {
  DEFAULT_SAFETY_POLICY,
  HARD_BLOCKED_IPS,
  SafetyRefusalError,
  isHardBlockedIp,
  isPrivateOrLocalIp,
  parseHttpUrl,
  resolveAndValidateHost,
} from './http/safety-guard.js';
export type { SafetyPolicy } from './http/safety-guard.js';

export {
  AppConfigSchema,
  DEFAULT_CONFIG,
  loadConfigFile,
  parseConfig,
  resolveStorageDir,
} from './config/schema.js';
export type { AppConfig } from './config/schema.js';
export {
  REDACTED,
  collectSecretValues,
  isSecretKey,
  redactHeaders,
  redactSecretsInText,
  redactUnknown,
  redactUrlForDisplay,
} from './config/redaction.js';

export {
  AssertionSchema,
  evaluateAssertions,
  getByJsonPath,
  parseJsonPath,
  validateJsonSchema,
} from './assertions/engine.js';
export type { AssertionResult, AssertionSpec } from './assertions/engine.js';

export { formatDurationMs, parseDurationMs } from './scenarios/duration.js';
export { TEST_MODES, ScenarioFileSchema } from './scenarios/schema.js';
export type { ScenarioFile, TestMode } from './scenarios/schema.js';
export { loadScenarioFromFile, normalizeThresholdRatio, parseScenarioObject } from './scenarios/loader.js';
export type { ScenarioOverrides, ScenarioSpec } from './scenarios/loader.js';
export {
  buildStageTimeline,
  expectedArrivalsAt,
  sampleTargetRps,
  sampleTargetUsers,
} from './scenarios/modes.js';

export { LatencyHistogram } from './metrics/histogram.js';
export { TimeSeriesBuffer } from './metrics/time-series.js';
export { MetricsCollector } from './metrics/collector.js';
export type { ErrorBreakdown, MetricsSnapshot } from './metrics/collector.js';
export { GeneratorMonitor } from './metrics/generator-monitor.js';
export type { GeneratorMetrics } from './metrics/generator-monitor.js';

export { ABSOLUTE_LIMITS, resolveSafetyLimits } from './engine/safety-limits.js';
export { evaluateThresholds } from './engine/thresholds.js';
export { LoadTestRunner } from './engine/runner.js';
export type { RunnerOptions, ProgressSnapshot } from './engine/runner.js';

export { SqliteDatabase } from './storage/database.js';
export {
  SqliteCollectionRepository,
  SqliteEnvironmentRepository,
  SqliteHttpHistoryRepository,
  SqliteRunRepository,
  SqliteScenarioRepository,
} from './storage/repositories.js';

export { EnvironmentService } from './application/environment-service.js';
export { CollectionService } from './application/collection-service.js';
export { RequestService, interpolateRequestSpec } from './application/request-service.js';

export { ReportService } from './reporting/service.js';
export type { LoadRunReport } from './reporting/model.js';
export { renderHtmlReport } from './reporting/html.js';
export { renderJsonReport } from './reporting/json.js';
export { renderCsvReports } from './reporting/csv.js';
export { ACTION_SHAS, generateCiWorkflow, renderMarkdownSummary } from './integrations/github-actions.js';

export { runCli, buildProgram } from './cli/program.js';
