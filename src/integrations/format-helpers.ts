export function fmtNum(n: number, digits = 2): string {
  return Number.isFinite(n) ? String(Math.round(n * Math.pow(10, digits)) / Math.pow(10, digits)) : 'n/a';
}

export function fmtBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'n/a';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
