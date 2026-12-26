import { randomUUID } from 'node:crypto';
import { existsSync as fileExistsSync, unlinkSync } from 'node:fs';
import { HttpClient } from '../http/client.js';
import { resolveAndValidateHost, SafetyRefusalError } from '../http/safety-guard.js';
import { AppError } from '../core/errors.js';
import { RunScope, sleep, type StopReason } from '../core/lifecycle.js';
import { MetricsCollector } from '../metrics/collector.js';
import { GeneratorMonitor, type GeneratorMetrics } from '../metrics/generator-monitor.js';
import {
  buildStageTimeline,
  expectedArrivalsAt,
  sampleTargetRps,
  sampleTargetUsers,
} from '../scenarios/modes.js';
import type { ScenarioSpec } from '../scenarios/loader.js';
import type { AppConfig } from '../config/schema.js';
import { redactUnknown } from '../config/redaction.js';
import type { EnvironmentRecord } from '../storage/ports.js';
import type { LoadRunReport, RunStatus } from '../reporting/model.js';
import { executeStep, type StepExecutionContext } from './executor.js';
import { evaluateThresholds } from './thresholds.js';
import { resolveSafetyLimits } from './safety-limits.js';

export interface RunnerOptions {
  appConfig: AppConfig;
  baseEnv?: EnvironmentRecord | null;
  extraVars?: Record<string, string>;
  allowPrivateOverride?: boolean;
  emergencyStopFile: string;
  onProgress?: (snapshot: ProgressSnapshot) => void;
  httpClientFactory?: (opts: ConstructorParameters<typeof HttpClient>[0]) => HttpClient;
  bindSignals?: boolean;
  gracefulDrainMs?: number;
}

export interface ProgressSnapshot {
  elapsedMs: number;
  totalDurationMs: number;
  activeWorkersOrInFlight: number;
  targetUsers: number;
  totalRequests: number;
  failedRequests: number;
  rps: number;
  p95Ms: number | null;
  droppedArrivals: number;
}

export class LoadTestRunner {
  constructor(private readonly options: RunnerOptions) {}

  async run(spec: ScenarioSpec): Promise<LoadRunReport> {
    const cfg = this.options.appConfig;
    const limits = resolveSafetyLimits(spec, cfg, this.options.allowPrivateOverride);
    const policy = {
      allowPrivate: limits.allowPrivate,
      maxTimeoutMs: cfg.http.timeout_ms,
      maxResponseBytes: cfg.http.max_response_bytes,
      maxRedirects: spec.http.followRedirects ? cfg.http.max_redirects : 0,
      allowedSchemes: ['http:', 'https:'],
    };

    // Fail fast on blocked targets before emitting any load.
    try {
      await resolveAndValidateHost(spec.target, policy);
    } catch (err) {
      if (err instanceof SafetyRefusalError || (err instanceof Error && 'httpErrorKind' in err)) {
        throw new AppError('SAFETY_REFUSED', (err as Error).message, { cause: err });
      }
      throw err;
    }

    const scope = new RunScope();
    const inFlightAbort: AbortController | null = new AbortController();
    if (this.options.bindSignals !== false) {
      // First SIGINT/SIGTERM: stop admitting work and drain gracefully; second: force cancel in-flight.
      let interruptCount = 0;
      const onSig = (): void => {
        interruptCount += 1;
        scope.stop('user_interrupt');
        if (interruptCount >= 2) inFlightAbort?.abort(new Error('force-interrupt'));
      };
      const handler = (): void => onSig();
      process.on('SIGINT', handler);
      process.on('SIGTERM', handler);
      scope.addCleanup(() => {
        process.off('SIGINT', handler);
        process.off('SIGTERM', handler);
      });
    }

    const warnings: string[] = [];
    // Remove stale emergency-stop marker from any previous run so it does not kill this run.
    try {
      if (fileExistsSync(this.options.emergencyStopFile)) {
        unlinkSync(this.options.emergencyStopFile);
        warnings.push('Removed a stale emergency-stop marker left over from a previous run.');
      }
    } catch {
      // Ignore cleanup issues on best-effort basis.
    }

    const stopWatcher = setInterval(() => {
      if (fileExistsSync(this.options.emergencyStopFile)) {
        scope.stop('emergency_stop');
        inFlightAbort?.abort(new Error('emergency-stop'));
      }
    }, 200);
    stopWatcher.unref();
    scope.addCleanup(() => clearInterval(stopWatcher));

    const peakConcurrency = Math.max(spec.users.start, spec.users.target);
    const httpClient =
      this.options.httpClientFactory?.({
        allowPrivate: policy.allowPrivate,
        maxTimeoutMs: policy.maxTimeoutMs,
        maxResponseBytes: policy.maxResponseBytes,
        maxRedirects: policy.maxRedirects,
        keepAlive: spec.http.keepAlive,
        maxKeepAliveConnections: Math.min(Math.max(peakConcurrency + 32, 64), 512),
      }) ??
      new HttpClient({
        allowPrivate: policy.allowPrivate,
        maxTimeoutMs: policy.maxTimeoutMs,
        maxResponseBytes: policy.maxResponseBytes,
        maxRedirects: policy.maxRedirects,
        keepAlive: spec.http.keepAlive,
        maxKeepAliveConnections: Math.min(Math.max(peakConcurrency + 32, 64), 512),
      });

    const startEpochMs = Date.now();
    const startHr = performance.now();
    const collector = new MetricsCollector({
      maxEndpointLabels: cfg.engine.max_endpoint_labels,
      timeseriesCapacity: cfg.engine.timeseries_max_windows,
      startEpochMs,
      endEpochMs: () => Date.now(),
    });

    const monitor = new GeneratorMonitor({
      maxRssMb: spec.generator.maxRssMb,
      lagWarnMs: cfg.engine.event_loop_lag_warn_ms,
      onMemoryLimit: () => {
        scope.stop('generator_memory_limit');
        inFlightAbort?.abort(new Error('generator-memory-limit'));
      },
    });
    monitor.start();

    const stages = buildStageTimeline(spec);
    const baseVars: Record<string, string> = this.options.baseEnv
      ? Object.fromEntries(Object.entries(this.options.baseEnv.variables).map(([k, v]) => [k, v.value]))
      : {};
    const mergedVars = { ...baseVars, ...spec.variables, ...(this.options.extraVars ?? {}) };
    const secretValues: string[] = [];
    for (const [k, v] of Object.entries(mergedVars)) {
      if (/token|secret|password|key|auth/i.test(k) && v.length >= 3) secretValues.push(v);
    }
    for (const entry of Object.values(this.options.baseEnv?.variables ?? {})) {
      if (entry.secret && entry.value.length >= 3) secretValues.push(entry.value);
    }

    const safetyState: { message: string | null } = { message: null };
    let inFlightRequests = 0;
    let completedWorkflows = 0;
    let failedWorkflows = 0;
    let workflowSlotCounter = 0;
    let droppedArrivals = 0;
    let backpressureEvents = 0;
    let maxSchedulerLagMs = 0;
    let generatorMetrics: GeneratorMetrics;

    const workflowSignal = inFlightAbort.signal;

    const runOneWorkflow = async (vuVars: Record<string, string>): Promise<void> => {
      const stepCtx: StepExecutionContext = {
        httpClient,
        collector,
        specTarget: spec.target,
        defaultKeepAlive: spec.http.keepAlive,
        followRedirects: spec.http.followRedirects,
        timeoutMs: spec.http.timeoutMs,
        defaultThinkTimeMs: spec.thinkTimeMs,
        retry: spec.retry,
        signal: workflowSignal,
        onInFlightChange: (d) => {
          inFlightRequests += d;
        },
        onSafetyViolation: (msg) => {
          safetyState.message = msg;
          scope.stop('safety_blocked');
          inFlightAbort?.abort(new Error('safety-blocked'));
        },
      };

      let workflowOk = true;
      for (let s = 0; s < spec.requests.length; s++) {
        if (workflowSignal.aborted) break;
        const step = spec.requests[s];
        const outcome = await executeStep(step, vuVars, stepCtx);
        if (!outcome.transportOk || !outcome.assertionsPassed) workflowOk = false;
        // Abort sequential workflow early on transport failure or failed variable extraction
        // so dependent steps never fire with missing tokens.
        if (!outcome.transportOk || /Extract failed|Unresolved scenario variable/.test(outcome.lastMessage)) {
          workflowOk = false;
          break;
        }
        const thinkMs = step.thinkTimeMs ?? spec.thinkTimeMs;
        if (thinkMs > 0) {
          try {
            await sleep(thinkMs, workflowSignal);
          } catch {
            break;
          }
        }
      }
      if (workflowOk) completedWorkflows += 1;
      else failedWorkflows += 1;
    };

    const progressTimer = this.options.onProgress
      ? setInterval(() => {
          const elapsedMs = performance.now() - startHr;
          const snap = collector.snapshot(elapsedMs);
          const targetUsersNow = sampleTargetUsers(stages, elapsedMs);
          this.options.onProgress!({
            elapsedMs,
            totalDurationMs: spec.durationMs,
            activeWorkersOrInFlight: spec.scheduling === 'closed' ? targetUsersNow : inFlightRequests,
            targetUsers: targetUsersNow,
            totalRequests: snap.totalRequests,
            failedRequests: snap.failedRequests,
            rps: snap.rps,
            p95Ms: snap.latencyMs.p95,
            droppedArrivals,
          });
        }, 500)
      : null;
    if (progressTimer) progressTimer.unref();

    try {
      if (spec.scheduling === 'closed') {
        const maxWorkers = Math.max(1, peakConcurrency);
        const workers: Promise<void>[] = [];
        for (let id = 0; id < maxWorkers; id++) {
          const vuVars: Record<string, string> = { ...mergedVars };
          workers.push(
            (async (workerId: number, localVars: Record<string, string>) => {
              while (!scope.signal.aborted) {
                const elapsed = performance.now() - startHr;
                if (elapsed >= spec.durationMs) break;
                const targetUsers = sampleTargetUsers(stages, elapsed);
                if (workerId >= targetUsers) {
                  try {
                    await sleep(50, scope.signal);
                  } catch {
                    break;
                  }
                  continue;
                }
                if (spec.iterations !== null) {
                  if (workflowSlotCounter >= spec.iterations) {
                    scope.stop('iterations_completed');
                    break;
                  }
                  workflowSlotCounter += 1;
                }
                try {
                  await runOneWorkflow(localVars);
                } catch (err) {
                  if (!workflowSignal.aborted && !scope.signal.aborted) {
                    warnings.push(`Virtual user ${workerId} iteration error: ${(err as Error).message}`);
                    failedWorkflows += 1;
                  }
                }
              }
            })(id, vuVars),
          );
        }
        await drainWithTimeout(workers, this.options.gracefulDrainMs ?? 3_000, () =>
          inFlightAbort?.abort(new Error('drain-timeout')),
        );
        if (scope.reason() === null || scope.reason() === 'iterations_completed')
          scope.stop(
            spec.iterations !== null && workflowSlotCounter >= spec.iterations
              ? 'iterations_completed'
              : 'duration_elapsed',
          );
      } else {
        // Open arrival-rate scheduling with bounded concurrency and backpressure (no unbounded queue).
        const maxInFlight = Math.max(1, spec.users.target);
        const inFlightTasks = new Set<Promise<void>>();
        let admittedTotal = 0;
        let droppedTotal = 0;

        while (!scope.signal.aborted) {
          const elapsed = performance.now() - startHr;
          if (elapsed >= spec.durationMs) break;
          if (spec.iterations !== null && admittedTotal >= spec.iterations) {
            scope.stop('iterations_completed');
            break;
          }

          const expectedCum = expectedArrivalsAt(stages, elapsed);
          let due = Math.floor(expectedCum) - (admittedTotal + droppedTotal);
          // Bound synchronous arrivals processed per tick to avoid starving the event loop.
          let budget = 200;
          while (due > 0 && budget > 0 && !scope.signal.aborted) {
            if (inFlightTasks.size >= maxInFlight) {
              droppedTotal += 1;
              droppedArrivals = droppedTotal;
              backpressureEvents += 1;
              due -= 1;
              budget -= 1;
              continue;
            }
            if (spec.iterations !== null && admittedTotal >= spec.iterations) {
              scope.stop('iterations_completed');
              break;
            }
            admittedTotal += 1;
            inFlightRequests = inFlightTasks.size;
            const task: Promise<void> = runOneWorkflow({ ...mergedVars }).finally(() => {
              inFlightTasks.delete(task);
            });
            inFlightTasks.add(task);
            due -= 1;
            budget -= 1;
          }

          const effectiveBacklog = Math.max(0, expectedCum - admittedTotal - droppedTotal);
          const currentRps = Math.max(0.1, sampleTargetRps(stages, elapsed));
          const lagMs = (effectiveBacklog / currentRps) * 1000;
          if (lagMs > maxSchedulerLagMs) maxSchedulerLagMs = Math.round(lagMs * 10) / 10;
          droppedArrivals = droppedTotal;

          const targetRpsNow = Math.max(1, currentRps);
          const tickMs = Math.max(2, Math.min(50, 1000 / targetRpsNow));
          try {
            await sleep(tickMs, scope.signal);
          } catch {
            break;
          }
        }

        // Graceful drain for open-model in-flight workflows with bounded grace period.
        scope.stop(
          scope.reason() ??
            (admittedTotal >= (spec.iterations ?? Number.MAX_SAFE_INTEGER) && spec.iterations !== null
              ? 'iterations_completed'
              : 'duration_elapsed'),
        );
        await drainWithTimeout(inFlightTasks, this.options.gracefulDrainMs ?? 3_000, () =>
          inFlightAbort?.abort(new Error('drain-timeout')),
        );
      }

      if (scope.reason() === null) scope.stop('duration_elapsed');
    } finally {
      if (progressTimer) clearInterval(progressTimer);
      generatorMetrics = monitor.stop();
      warnings.push(...generatorMetrics.warnings);
      await httpClient.close();
      scope.dispose();
    }

    {
      const endEpoch = Date.now();
      const durationMs = Math.max(1, performance.now() - startHr);
      const metrics = collector.snapshot(durationMs);
      const thresholds = evaluateThresholds(spec.thresholds, metrics);

      if (droppedArrivals > 0) {
        warnings.push(
          `Open-model backpressure dropped ${droppedArrivals} scheduled arrivals because in-flight concurrency cap (${spec.users.target}) was saturated. Actual achieved load reflects completed requests only.`,
        );
      }
      if (maxSchedulerLagMs > 250) {
        warnings.push(
          `Scheduler backlog lag peaked at ~${maxSchedulerLagMs} ms: check generator CPU/event-loop and target response time.`,
        );
      }

      // Bottleneck/degradation hint: compare first-quarter vs last-quarter mean latency on real time buckets.
      const ts = metrics.timeSeries.filter((p) => p.avgLatencyMs !== null);
      if ((spec.mode === 'soak' || durationMs >= 30_000) && ts.length >= 12) {
        const quarter = Math.max(1, Math.floor(ts.length * 0.25));
        const firstSlice = ts.slice(0, quarter);
        const lastSlice = ts.slice(-quarter);
        const firstMean = firstSlice.reduce((a, p) => a + (p.avgLatencyMs ?? 0), 0) / firstSlice.length;
        const lastMean = lastSlice.reduce((a, p) => a + (p.avgLatencyMs ?? 0), 0) / lastSlice.length;
        if (firstMean > 0 && lastMean > firstMean * 1.3 && lastMean - firstMean >= 20) {
          warnings.push(
            `Latency degradation observed over time: first-quarter mean ${Math.round(firstMean)} ms rose to ${Math.round(lastMean)} ms (+${Math.round(((lastMean - firstMean) / firstMean) * 100)}%). Investigate target memory leaks, connection pool exhaustion, or queue backlog.`,
          );
        }
      }

      const reason: StopReason = safetyState.message
        ? 'safety_blocked'
        : (scope.reason() ?? 'duration_elapsed');
      if (safetyState.message)
        warnings.push(`Safety policy violation stopped the run: ${safetyState.message}`);
      let status: RunStatus = 'completed';
      if (reason === 'user_interrupt') status = 'interrupted';
      else if (reason === 'emergency_stop' || reason === 'generator_memory_limit')
        status = 'emergency_stopped';
      else if (reason === 'safety_blocked' || safetyState.message) status = 'failed';
      else if (thresholds.some((t) => !t.passed)) status = 'threshold_failed';

      const saturationAssessment = assessSaturation(
        spec,
        metrics.rps,
        metrics.timeoutCount,
        metrics.failureRate,
        generatorMetrics,
        durationMs,
      );

      const safeConfig = redactUnknown(
        {
          mode: spec.mode,
          scheduling: spec.scheduling,
          rate: spec.rate,
          durationMs: spec.durationMs,
          users: spec.users,
          thinkTimeMs: spec.thinkTimeMs,
          iterations: spec.iterations,
          retry: spec.retry,
          http: spec.http,
          safety: { ...spec.safety, allowPrivate: limits.allowPrivate },
          thresholds: spec.thresholds,
          requestCount: spec.requests.length,
        },
        secretValues,
      ) as Record<string, unknown>;

      const report: LoadRunReport = {
        schemaVersion: 1,
        id: randomUUID(),
        scenarioName: spec.name,
        mode: spec.mode,
        target: spec.target,
        targetHost: new URL(spec.target).host,
        status,
        startedAt: new Date(startEpochMs).toISOString(),
        endedAt: new Date(endEpoch).toISOString(),
        durationMs: Math.round(durationMs),
        schedulingModel: spec.scheduling === 'open' ? 'open-arrival-rate' : 'closed-virtual-users',
        configuration: safeConfig,
        metrics,
        generator: generatorMetrics,
        thresholds,
        warnings,
        scheduler: {
          droppedArrivals,
          maxSchedulerLagMs,
          backpressureEvents,
        },
        saturationAssessment,
      };

      this.lastReportExtras = {
        completedWorkflows,
        failedWorkflows,
        safetyViolationMessage: safetyState.message,
      };
      return report;
    }
  }

  lastReportExtras: {
    completedWorkflows: number;
    failedWorkflows: number;
    safetyViolationMessage: string | null;
  } = {
    completedWorkflows: 0,
    failedWorkflows: 0,
    safetyViolationMessage: null,
  };
}

async function drainWithTimeout(
  tasks: Iterable<Promise<void>>,
  timeoutMs: number,
  onExpire: () => void,
): Promise<void> {
  const list = [...tasks];
  if (!list.length) {
    onExpire();
    return;
  }
  await Promise.race([
    Promise.allSettled(list).then(() => undefined),
    new Promise<void>((resolve) =>
      setTimeout(() => {
        onExpire();
        resolve();
      }, timeoutMs),
    ),
  ]);
  // If tasks remain after abort, give microtask/event-loop a brief settle window.
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
}

function assessSaturation(
  spec: ScenarioSpec,
  achievedRps: number,
  timeouts: number,
  failureRatePct: number | null,
  gen: GeneratorMetrics,
  durationMs: number,
): LoadRunReport['saturationAssessment'] {
  const genLag = gen.eventLoopDelayP95Ms ?? 0;
  const genSaturated = genLag > Math.max(50, (spec.durationMs / Math.max(1, durationMs)) * 40);
  const targetIssue = timeouts > 5 || (failureRatePct !== null && failureRatePct > 5);

  if (spec.scheduling === 'open' && spec.rate !== null) {
    const ratio = achievedRps / spec.rate;
    if (ratio < 0.8 && genSaturated) {
      return {
        verdict: 'generator-saturation-suspected',
        explanation: `Achieved ${achievedRps} RPS is below target ${spec.rate} RPS while generator event-loop p95 delay is ${gen.eventLoopDelayP95Ms}ms. Load generator resources (or local network) may be the bottleneck.`,
      };
    }
    if (ratio < 0.8 && targetIssue) {
      return {
        verdict: 'target-saturation-suspected',
        explanation: `Achieved ${achievedRps} RPS is below target ${spec.rate} RPS with elevated failures/timeouts (${failureRatePct}%) while generator event-loop delay is low (${gen.eventLoopDelayP95Ms ?? 'n/a'}ms). Target is struggling to keep up.`,
      };
    }
  }
  if (targetIssue && !genSaturated) {
    return {
      verdict: 'target-saturation-suspected',
      explanation: `Failure rate (${failureRatePct ?? 'n/a'}%) or timeouts (${timeouts}) are elevated while generator event-loop delay remains within normal bounds (${gen.eventLoopDelayP95Ms ?? 'n/a'}ms p95). Indicates target-side errors or saturation; confirm with server-side metrics.`,
    };
  }
  if (genSaturated && targetIssue) {
    return {
      verdict: 'mixed-or-inconclusive',
      explanation:
        'Both elevated generator event-loop delay and target errors/timeouts observed; run smaller control tests to isolate bottleneck.',
    };
  }
  return {
    verdict: 'healthy',
    explanation:
      'No load-generator saturation signals or significant target error/timeout rates observed during this run.',
  };
}
