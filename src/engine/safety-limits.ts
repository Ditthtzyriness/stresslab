import { AppError } from '../core/errors.js';
import type { AppConfig } from '../config/schema.js';
import type { ScenarioSpec } from '../scenarios/loader.js';

export const ABSOLUTE_LIMITS = {
  maxUsers: 10_000,
  maxRps: 20_000,
  maxDurationMs: 14_400_000, // 4 hours hard ceiling
  minDurationMs: 100,
  minTimeoutMs: 50,
  maxTimeoutMs: 120_000,
} as const;

export interface EffectiveSafetyLimits {
  maxUsers: number;
  maxRps: number;
  maxDurationMs: number;
  allowPrivate: boolean;
}

export function resolveSafetyLimits(
  spec: ScenarioSpec,
  config: AppConfig,
  allowPrivateOverride = false,
): EffectiveSafetyLimits {
  const maxUsersCap = Math.min(
    spec.safety.maxUsers ?? config.safety.max_users_cap,
    config.safety.max_users_cap,
    ABSOLUTE_LIMITS.maxUsers,
  );
  const maxRpsCap = Math.min(
    spec.safety.maxRps ?? config.safety.max_rps_cap,
    config.safety.max_rps_cap,
    ABSOLUTE_LIMITS.maxRps,
  );
  const maxDurationMs = Math.min(config.safety.max_duration_seconds * 1000, ABSOLUTE_LIMITS.maxDurationMs);

  const peakUsers = Math.max(spec.users.start, spec.users.target);
  if (peakUsers > maxUsersCap || peakUsers > ABSOLUTE_LIMITS.maxUsers) {
    throw new AppError(
      'SAFETY_REFUSED',
      `Requested virtual users (${peakUsers}) exceeds configured safety cap (${maxUsersCap}, absolute ceiling ${ABSOLUTE_LIMITS.maxUsers}). ` +
        `Lower --users or raise safety.max_users_cap in stresslab.config.yaml only for targets you are authorized to stress.`,
    );
  }

  if (spec.rate !== null && spec.rate > maxRpsCap) {
    throw new AppError(
      'SAFETY_REFUSED',
      `Requested request rate (${spec.rate} req/s) exceeds configured safety cap (${maxRpsCap} req/s, absolute ceiling ${ABSOLUTE_LIMITS.maxRps}).`,
    );
  }

  if (spec.durationMs < ABSOLUTE_LIMITS.minDurationMs) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Scenario duration must be at least ${ABSOLUTE_LIMITS.minDurationMs}ms.`,
    );
  }
  if (spec.durationMs > maxDurationMs || spec.durationMs > ABSOLUTE_LIMITS.maxDurationMs) {
    throw new AppError(
      'SAFETY_REFUSED',
      `Scenario duration (${(spec.durationMs / 1000).toFixed(1)}s) exceeds maximum allowed duration (${(maxDurationMs / 1000).toFixed(0)}s).`,
    );
  }

  if (spec.retry.count > 5) {
    throw new AppError('SAFETY_REFUSED', 'Retry count cannot exceed 5.');
  }

  return {
    maxUsers: maxUsersCap,
    maxRps: maxRpsCap,
    maxDurationMs,
    allowPrivate: allowPrivateOverride || spec.safety.allowPrivate || config.safety.allow_private_targets,
  };
}
