import { confirm, isCancel, select, text } from '@clack/prompts';
import { AppError } from '../../core/errors.js';
import type { TestMode } from '../../scenarios/schema.js';
import { parseDurationMs } from '../../scenarios/duration.js';

export interface PromptPolicy {
  nonInteractive: boolean;
  assumeYes: boolean;
}

export function ensureInteractive(policy: PromptPolicy, hint: string): void {
  if (policy.nonInteractive || !process.stdin.isTTY || !process.stdout.isTTY) {
    throw new AppError(
      'AUTHORIZATION_REQUIRED',
      `Interactive prompt unavailable in non-interactive mode. ${hint}`,
    );
  }
}

function unwrap<T>(value: T | symbol): T {
  if (isCancel(value)) {
    throw new AppError('INTERRUPTED', 'Operation cancelled by user.');
  }
  return value;
}

export async function confirmAction(message: string, policy: PromptPolicy): Promise<boolean> {
  if (policy.assumeYes) return true;
  if (policy.nonInteractive || !process.stdin.isTTY) return false;
  return Boolean(unwrap(await confirm({ message, initialValue: false })));
}

export async function confirmTargetAuthorization(
  info: { target: string; mode: string; users: string; duration: string; rate: string | null },
  policy: PromptPolicy,
): Promise<void> {
  if (policy.assumeYes) return;
  ensureInteractive(
    policy,
    'Pass --yes-authorized to confirm you own or are authorized to load-test this target (for CI, always pair with --yes-authorized).',
  );
  const ok = unwrap(
    await confirm({
      message: [
        `Authorized load test confirmation required:`,
        `  Target: ${info.target}`,
        `  Mode: ${info.mode} | Users: ${info.users} | Duration: ${info.duration}${info.rate ? ` | Target rate: ${info.rate} req/s` : ''}`,
        `Do you confirm you own this target or have explicit authorization to stress-test it?`,
      ].join('\n'),
      initialValue: false,
    }),
  );
  if (!ok) {
    throw new AppError(
      'AUTHORIZATION_REQUIRED',
      'Target authorization was not confirmed. No requests were sent.',
    );
  }
}

export interface InteractiveScenarioAnswers {
  name: string;
  target: string;
  mode: TestMode;
  duration: string;
  startUsers: number;
  targetUsers: number;
  method: string;
  path: string;
}

export async function askScenarioBasics(): Promise<InteractiveScenarioAnswers> {
  const name = String(
    unwrap(
      await text({
        message: 'Scenario name',
        placeholder: 'api-smoke',
        validate: (v) => (!v || !v.trim() ? 'Required' : undefined),
      }),
    ),
  );
  const target = String(
    unwrap(
      await text({
        message: 'Target base URL (http/https)',
        placeholder: 'http://127.0.0.1:3000',
        validate: (v) => {
          try {
            const u = new URL(v ?? '');
            return ['http:', 'https:'].includes(u.protocol) ? undefined : 'Only http/https';
          } catch {
            return 'Enter a valid URL';
          }
        },
      }),
    ),
  );
  const mode = unwrap<TestMode>(
    await select<TestMode>({
      message: 'Test mode',
      options: [
        { value: 'smoke', label: 'smoke — small validation run' },
        { value: 'load', label: 'load — expected traffic profile' },
        { value: 'stress', label: 'stress — step-wise escalation to find limits' },
        { value: 'spike', label: 'spike — sudden traffic surge then recovery' },
        { value: 'soak', label: 'soak — long steady load for degradation/leaks' },
      ],
      initialValue: 'smoke',
    }),
  );
  const durationDefault = mode === 'soak' ? '10m' : mode === 'smoke' ? '10s' : '60s';
  const duration = String(
    unwrap(
      await text({
        message: 'Total duration (e.g. 30s, 2m)',
        initialValue: durationDefault,
        validate: (v) => {
          try {
            parseDurationMs(v ?? '');
            return undefined;
          } catch (e) {
            return (e as Error).message;
          }
        },
      }),
    ),
  );
  const targetDefault = mode === 'smoke' ? '3' : '20';
  const targetUsers = Number(
    unwrap(
      await text({
        message: 'Target virtual users',
        initialValue: targetDefault,
        validate: (v) => (Number(v) > 0 ? undefined : 'Must be > 0'),
      }),
    ),
  );
  const startUsers = Math.min(5, targetUsers);
  const method = unwrap(
    await select({
      message: 'Request method',
      options: [
        { value: 'GET', label: 'GET' },
        { value: 'POST', label: 'POST' },
      ],
      initialValue: 'GET',
    }),
  );
  const path = String(unwrap(await text({ message: 'Request path', initialValue: '/' })));

  return { name, target, mode, duration, startUsers, targetUsers, method, path };
}
