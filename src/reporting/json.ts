import type { LoadRunReport } from './model.js';

export function renderJsonReport(report: LoadRunReport): string {
  return JSON.stringify(report, null, 2) + '\n';
}
