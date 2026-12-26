import { join, parse } from 'node:path';
import { atomicWriteFileSync, ensureDir } from '../core/fs-utils.js';
import { AppError } from '../core/errors.js';
import type { RunStore } from '../storage/ports.js';
import type { LoadRunReport } from './model.js';
import { renderHtmlReport } from './html.js';
import { renderJsonReport } from './json.js';
import { renderCsvReports } from './csv.js';

export type ReportFormat = 'html' | 'json' | 'csv';

export interface ExportPaths {
  primary: string;
  additional: string[];
}

export class ReportService {
  constructor(
    private readonly runStore: RunStore,
    private readonly defaultReportsDir: string,
  ) {}

  resolveRun(idOrLatest: string): LoadRunReport {
    const report = this.runStore.getReport(idOrLatest || 'latest');
    if (!report) {
      throw new AppError(
        'NOT_FOUND',
        idOrLatest === 'latest'
          ? 'No test runs found in local storage. Run a scenario first with: stresslab run <file>'
          : `Test run "${idOrLatest}" not found.`,
      );
    }
    return report;
  }

  render(report: LoadRunReport, format: ReportFormat): string {
    if (format === 'html') return renderHtmlReport(report);
    if (format === 'json') return renderJsonReport(report);
    if (format === 'csv') return renderCsvReports(report).summary;
    throw new AppError('VALIDATION_ERROR', `Unsupported report format: ${String(format)}`);
  }

  export(report: LoadRunReport, format: ReportFormat, outPath?: string): ExportPaths {
    const baseDir = outPath ? parse(outPath).dir || '.' : this.defaultReportsDir;
    ensureDir(baseDir);
    const stamp = report.startedAt.replace(/[:.]/g, '-');
    const defaultBase = `${report.scenarioName.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}-${report.id.slice(0, 8)}`;

    if (format === 'csv') {
      const bundle = renderCsvReports(report);
      const primary = outPath ?? join(this.defaultReportsDir, `${defaultBase}.csv`);
      const stem = parse(primary).name;
      const dir = parse(primary).dir || '.';
      const tsPath = join(dir, `${stem}-timeseries.csv`);
      const epPath = join(dir, `${stem}-endpoints.csv`);
      atomicWriteFileSync(primary, bundle.summary);
      atomicWriteFileSync(tsPath, bundle.timeseries);
      atomicWriteFileSync(epPath, bundle.endpoints);
      return { primary, additional: [tsPath, epPath] };
    }

    const primary =
      outPath ?? join(this.defaultReportsDir, `${defaultBase}.${format === 'html' ? 'html' : 'json'}`);
    atomicWriteFileSync(primary, this.render(report, format));
    return { primary, additional: [] };
  }
}
