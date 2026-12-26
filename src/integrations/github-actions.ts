import { readFileSync } from 'node:fs';
import type { LoadRunReport } from '../reporting/model.js';
import { fmtNum } from './format-helpers.js';

// Immutable commit SHAs resolved from upstream release tags.
export const ACTION_SHAS = {
  checkout: { sha: '11d5960a326750d5838078e36cf38b85af677262', ref: 'v4' },
  setupNode: { sha: '49933ea5288caeca8642d1e84afbd3f7d6820020', ref: 'v4' },
  uploadArtifact: { sha: 'ea165f8d65b6e75b540449e92b4886f43607fa02', ref: 'v4' },
} as const;

export function generateCiWorkflow(options?: { scenarioPath?: string; nodeVersion?: string }): string {
  const scenarioPath = options?.scenarioPath ?? 'scenarios/smoke.yaml';
  const nodeVersion = options?.nodeVersion ?? '20';
  return `name: stresslab-performance-gate

on:
  workflow_dispatch:
  pull_request:
    paths:
      - '${scenarioPath}'
      - 'package.json'
      - 'package-lock.json'

permissions:
  contents: read

concurrency:
  group: stresslab-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  smoke:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - name: Checkout repository
        uses: actions/checkout@${ACTION_SHAS.checkout.sha} # ${ACTION_SHAS.checkout.ref}

      - name: Set up Node.js
        uses: actions/setup-node@${ACTION_SHAS.setupNode.sha} # ${ACTION_SHAS.setupNode.ref}
        with:
          node-version: '${nodeVersion}'
          cache: 'npm'

      - name: Install STRESSLAB and build
        run: |
          npm ci
          npm run build
          npm test

      # IMPORTANT: Point STRESSLAB_SCENARIO at a staging target you own, or run
      # this gate against a local fixture server started in a preceding step.
      # Never run unauthenticated load tests against public third-party URLs.
      - name: Run STRESSLAB scenario
        env:
          STRESSLAB_SCENARIO: \${{ vars.STRESSLAB_SCENARIO || '${scenarioPath}' }}
        run: |
          node dist/cli.js run "$STRESSLAB_SCENARIO" --yes-authorized --non-interactive --format html,json,csv

      - name: Append summary to job summary
        if: always()
        run: |
          node dist/cli.js ci summary latest >> "$GITHUB_STEP_SUMMARY" || true

      - name: Upload STRESSLAB reports
        if: always()
        uses: actions/upload-artifact@${ACTION_SHAS.uploadArtifact.sha} # ${ACTION_SHAS.uploadArtifact.ref}
        with:
          name: stresslab-report
          path: .stresslab/reports/*
          if-no-files-found: warn
          retention-days: 14
`;
}

export function renderMarkdownSummary(report: LoadRunReport): string {
  const m = report.metrics;
  const l = m.latencyMs;
  const statusIcon = report.status === 'completed' ? 'PASS' : 'FAIL';
  const lines = [
    `### STRESSLAB — ${escapeMd(report.scenarioName)} (${statusIcon}: ${report.status})`,
    '',
    `- **Target:** \`${escapeMd(report.target)}\``,
    `- **Mode:** ${report.mode} (${report.schedulingModel})`,
    `- **Duration:** ${fmtNum(report.durationMs / 1000)} s`,
    `- **Total requests:** ${m.totalRequests} (success ${m.successRequests}, failed ${m.failedRequests}, cancelled ${m.cancelledRequests})`,
    `- **Achieved RPS:** ${m.rps} req/s`,
    `- **Latency (ms):** p50=${l.p50 ?? 'n/a'}, p90=${l.p90 ?? 'n/a'}, p95=${l.p95 ?? 'n/a'}, p99=${l.p99 ?? 'n/a'}, max=${l.max ?? 'n/a'}`,
    '',
  ];
  if (report.thresholds.length) {
    lines.push('| Threshold | Target | Actual | Result |', '|---|---|---|---|');
    for (const t of report.thresholds) {
      lines.push(
        `| ${escapeMd(t.name)} | ${escapeMd(t.target)} | ${escapeMd(t.actual)} | ${t.passed ? 'PASS' : 'FAIL'} |`,
      );
    }
    lines.push('');
  }
  if (report.warnings.length) {
    lines.push('**Warnings:**', ...report.warnings.map((w) => `- ${escapeMd(w)}`), '');
  }
  return lines.join('\n') + '\n';
}

export function readJsonReportFile(path: string): LoadRunReport {
  return JSON.parse(readFileSync(path, 'utf8')) as LoadRunReport;
}

function escapeMd(text: string): string {
  return text
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, "'")
    .replace(/[\r\n]+/g, ' ');
}
