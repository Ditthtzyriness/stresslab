export function parseDurationMs(input: string | number): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) throw new Error(`Invalid duration seconds: ${input}`);
    return input * 1000;
  }
  const text = input.trim().toLowerCase();
  if (!text) throw new Error('Duration cannot be empty.');
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text) * 1000;

  const tokenRe = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)/g;
  let totalMs = 0;
  let consumed = '';
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    const value = Number(match[1]);
    const unit = match[2];
    const factor = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
    totalMs += value * factor;
    consumed += match[0];
  }
  const compact = text.replace(/\s+/g, '');
  const rebuilt = consumed.replace(/\s+/g, '');
  if (!totalMs || compact !== rebuilt) {
    throw new Error(`Invalid duration format: "${input}". Use formats like 500ms, 30s, 2m, or 1h30m.`);
  }
  return totalMs;
}

export function parseOptionalDurationMs(input: string | number | undefined, fallbackMs: number): number {
  return input === undefined ? fallbackMs : parseDurationMs(input);
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms)) return 'n/a';
  if (ms < 1) return `${(ms * 1000).toFixed(0)}µs`;
  if (ms < 1000) return `${ms.toFixed(ms < 10 ? 2 : 1)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(2)}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${(sec - min * 60).toFixed(0)}s`;
}
