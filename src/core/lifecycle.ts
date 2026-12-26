export interface LifecycleScope {
  readonly signal: AbortSignal;
  readonly reason: () => StopReason | null;
  stop(reason: StopReason): void;
  dispose(): void;
}

export type StopReason =
  | 'duration_elapsed'
  | 'iterations_completed'
  | 'user_interrupt'
  | 'emergency_stop'
  | 'generator_memory_limit'
  | 'safety_blocked'
  | 'controller_stopped';

export class RunScope implements LifecycleScope {
  private readonly controller = new AbortController();
  private stopReason: StopReason | null = null;
  private cleanupFns: Array<() => void> = [];
  private disposed = false;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  reason(): StopReason | null {
    return this.stopReason;
  }

  stop(reason: StopReason): void {
    if (this.controller.signal.aborted) return;
    this.stopReason = reason;
    this.controller.abort(new Error(reason));
  }

  addCleanup(fn: () => void): void {
    if (this.disposed) {
      fn();
      return;
    }
    this.cleanupFns.push(fn);
  }

  bindSignals(signals: Array<NodeJS.Signals> = ['SIGINT', 'SIGTERM']): void {
    const onSignal = (): void => this.stop('user_interrupt');
    for (const sig of signals) {
      process.on(sig, onSignal);
      this.cleanupFns.push(() => process.off(sig, onSignal));
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const fn of this.cleanupFns.splice(0).reverse()) {
      try {
        fn();
      } catch {
        // Cleanup must never mask the original outcome.
      }
    }
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  const abortError = (): Error => {
    const reason: unknown = signal?.reason;
    return reason instanceof Error
      ? reason
      : new Error(reason === undefined ? 'aborted' : typeof reason === 'string' ? reason : 'aborted');
  };
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
