export const ExitCode = {
  OK: 0,
  RUNTIME_ERROR: 1,
  THRESHOLD_FAILED: 2,
  SAFETY_REFUSED: 3,
  EMERGENCY_STOPPED: 4,
  INTERRUPTED: 130,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

export type AppErrorCode =
  | 'VALIDATION_ERROR'
  | 'CONFIG_ERROR'
  | 'SAFETY_REFUSED'
  | 'AUTHORIZATION_REQUIRED'
  | 'PRIVATE_NETWORK_BLOCKED'
  | 'NOT_FOUND'
  | 'STORAGE_ERROR'
  | 'HTTP_ERROR'
  | 'IMPORT_ERROR'
  | 'INTERNAL_ERROR'
  | 'INTERRUPTED';

const EXIT_MAP: Record<AppErrorCode, ExitCodeValue> = {
  VALIDATION_ERROR: ExitCode.RUNTIME_ERROR,
  CONFIG_ERROR: ExitCode.RUNTIME_ERROR,
  SAFETY_REFUSED: ExitCode.SAFETY_REFUSED,
  AUTHORIZATION_REQUIRED: ExitCode.SAFETY_REFUSED,
  PRIVATE_NETWORK_BLOCKED: ExitCode.SAFETY_REFUSED,
  NOT_FOUND: ExitCode.RUNTIME_ERROR,
  STORAGE_ERROR: ExitCode.RUNTIME_ERROR,
  HTTP_ERROR: ExitCode.RUNTIME_ERROR,
  IMPORT_ERROR: ExitCode.RUNTIME_ERROR,
  INTERNAL_ERROR: ExitCode.RUNTIME_ERROR,
  INTERRUPTED: ExitCode.INTERRUPTED,
};

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly exitCode: ExitCodeValue;
  readonly details: Record<string, unknown> | undefined;
  override readonly cause: unknown;

  constructor(
    code: AppErrorCode,
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown> },
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.exitCode = EXIT_MAP[code];
    this.details = options?.details;
    this.cause = options?.cause;
  }

  static wrap(err: unknown, fallbackCode: AppErrorCode = 'INTERNAL_ERROR'): AppError {
    if (err instanceof AppError) return err;
    const message = err instanceof Error ? err.message : String(err);
    return new AppError(fallbackCode, message, { cause: err });
  }
}

export function formatZodIssues(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  const lines = error.issues.slice(0, 15).map((issue) => {
    const path = issue.path.map(String).join('.') || '(root)';
    return `  - ${path}: ${issue.message}`;
  });
  const extra = error.issues.length > 15 ? `\n  ... and ${error.issues.length - 15} more issue(s)` : '';
  return lines.join('\n') + extra;
}
