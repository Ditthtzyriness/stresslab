import type { ScenarioSpec } from './loader.js';

export interface LoadStage {
  index: number;
  label: string;
  startMs: number;
  endMs: number;
  fromUsers: number;
  toUsers: number;
  /** Optional target arrival RPS for open scheduling; interpolated over the stage. */
  fromRps: number | null;
  toRps: number | null;
}

/**
 * Builds a deterministic piecewise-linear timeline of stages.
 *
 * Duration semantics: scenario.duration is the TOTAL wall-clock test budget,
 * including ramp-up and ramp-down (ramp_up + ramp_down <= duration is enforced).
 *
 * Scheduling semantics:
 * - Closed model (default): each virtual user runs sequential workflows. Workers with
 *   index < targetUsers(t) admit a new iteration; workers >= targetUsers(t) finish
 *   their current iteration and idle. Concurrency in flight <= active users.
 * - Open model (`scheduling: open` or `rate` set): an arrival pacer starts workflows
 *   at the target RPS rate(t) ramped with user stages (rate(t) is scaled proportionally
 *   during ramp-up/down). `users.target` caps maximum simultaneous in-flight requests
 *   (backpressure drops excess arrivals and counts them, never queuing unboundedly).
 */
export function buildStageTimeline(spec: ScenarioSpec): LoadStage[] {
  const total = spec.durationMs;
  const u = spec.users;
  const stages: LoadStage[] = [];
  const baseRps = spec.rate;
  const scaleRps = (users: number): number | null => {
    if (baseRps === null) return null;
    const refUsers = Math.max(1, u.target);
    return Math.max(0.1, (baseRps * users) / refUsers);
  };

  const push = (label: string, fromUsers: number, toUsers: number, duration: number): void => {
    if (duration <= 0) return;
    const prevEnd = stages.length ? stages[stages.length - 1].endMs : 0;
    stages.push({
      index: stages.length,
      label,
      startMs: prevEnd,
      endMs: Math.min(total, prevEnd + duration),
      fromUsers,
      toUsers,
      fromRps: scaleRps(fromUsers),
      toRps: scaleRps(toUsers),
    });
  };

  if (spec.mode === 'stress') {
    const steps = spec.stressSteps;
    const holdBudget = Math.max(1000, total - u.rampDownMs);
    const stepDur = Math.floor(holdBudget / steps);
    for (let i = 0; i < steps; i++) {
      const from = Math.max(1, Math.round(u.start + ((u.target - u.start) * i) / steps));
      const to = i === steps - 1 ? u.target : Math.round(u.start + ((u.target - u.start) * (i + 1)) / steps);
      push(
        `stress-step-${i + 1}`,
        from,
        to,
        i === steps - 1 ? total - stagesEnd(stages) - u.rampDownMs : stepDur,
      );
    }
    push('stress-ramp-down', u.target, u.start, u.rampDownMs);
  } else if (spec.mode === 'spike') {
    const holdMs = Math.min(Math.round(total * 0.7), spec.spikeDurationMs ?? Math.round(total * 0.25));
    const riseMs = Math.min(u.rampUpMs > 0 ? u.rampUpMs : Math.round(total * 0.05), Math.round(total * 0.2));
    const preMs = Math.max(0, Math.floor((total - riseMs - holdMs) / 2));
    push('pre-spike-baseline', u.start, u.start, preMs);
    push('spike-rise', u.start, u.target, riseMs);
    push('spike-hold', u.target, u.target, holdMs);
    push('spike-recovery', u.target, u.start, Math.max(0, total - stagesEnd(stages)));
  } else {
    push('ramp-up', u.start, u.target, u.rampUpMs);
    push('steady-state', u.target, u.target, total - u.rampUpMs - u.rampDownMs);
    push('ramp-down', u.target, u.start, u.rampDownMs);
  }

  if (!stages.length) {
    stages.push({
      index: 0,
      label: 'steady-state',
      startMs: 0,
      endMs: total,
      fromUsers: u.target,
      toUsers: u.target,
      fromRps: scaleRps(u.target),
      toRps: scaleRps(u.target),
    });
  } else {
    stages[stages.length - 1].endMs = total;
  }
  return stages;
}

function stagesEnd(stages: LoadStage[]): number {
  return stages.length ? stages[stages.length - 1].endMs : 0;
}

export function sampleTargetUsers(stages: LoadStage[], tMs: number): number {
  if (stages.length === 0) return 1;
  const t = Math.max(0, Math.min(tMs, stages[stages.length - 1].endMs));
  for (const stage of stages) {
    if (t < stage.endMs || stage === stages[stages.length - 1]) {
      const span = Math.max(1, stage.endMs - stage.startMs);
      const frac =
        stage.endMs - stage.startMs <= 1 ? 1 : Math.max(0, Math.min(1, (t - stage.startMs) / span));
      return Math.max(0, Math.round(stage.fromUsers + (stage.toUsers - stage.fromUsers) * frac));
    }
  }
  return stages[stages.length - 1].toUsers;
}

export function sampleTargetRps(stages: LoadStage[], tMs: number): number {
  if (stages.length === 0) return 0;
  const t = Math.max(0, Math.min(tMs, stages[stages.length - 1].endMs));
  for (const stage of stages) {
    if (t < stage.endMs || stage === stages[stages.length - 1]) {
      const from = stage.fromRps ?? 0;
      const to = stage.toRps ?? 0;
      const span = Math.max(1, stage.endMs - stage.startMs);
      const frac =
        stage.endMs - stage.startMs <= 1 ? 1 : Math.max(0, Math.min(1, (t - stage.startMs) / span));
      return Math.max(0, from + (to - from) * frac);
    }
  }
  return stages[stages.length - 1].toRps ?? 0;
}

/** Integral of target RPS from 0 to tMs (expected cumulative arrivals) via piecewise trapezoidal integration. */
export function expectedArrivalsAt(stages: LoadStage[], tMs: number): number {
  if (stages.length === 0 || tMs <= 0) return 0;
  const t = Math.min(tMs, stages[stages.length - 1].endMs);
  let area = 0;
  for (const stage of stages) {
    if (t <= stage.startMs) break;
    const segEnd = Math.min(t, stage.endMs);
    const segDurMs = Math.max(0, segEnd - stage.startMs);
    if (segDurMs <= 0) continue;
    const fullSpan = Math.max(1, stage.endMs - stage.startMs);
    const fracEnd = (segEnd - stage.startMs) / fullSpan;
    const rEnd = (stage.fromRps ?? 0) + ((stage.toRps ?? 0) - (stage.fromRps ?? 0)) * fracEnd;
    const rStart = stage.fromRps ?? 0;
    area += ((rStart + rEnd) / 2) * (segDurMs / 1000);
    if (segEnd >= t) break;
  }
  return area;
}
