import type { GeneratorMetrics } from '../metrics/generator-monitor.js';
import type { MetricsSnapshot } from '../metrics/collector.js';

export type RunStatus = 'completed' | 'threshold_failed' | 'interrupted' | 'emergency_stopped' | 'failed';

export interface ThresholdResult {
  name: string;
  target: string;
  actual: string;
  passed: boolean;
  detail: string;
}

export interface LoadRunReport {
  schemaVersion: 1;
  id: string;
  scenarioName: string;
  mode: string;
  target: string;
  targetHost: string;
  status: RunStatus;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  schedulingModel: 'closed-virtual-users' | 'open-arrival-rate';
  configuration: Record<string, unknown>;
  metrics: MetricsSnapshot;
  generator: GeneratorMetrics;
  thresholds: ThresholdResult[];
  warnings: string[];
  scheduler: {
    droppedArrivals: number;
    maxSchedulerLagMs: number;
    backpressureEvents: number;
  };
  saturationAssessment: {
    verdict:
      'healthy' | 'target-saturation-suspected' | 'generator-saturation-suspected' | 'mixed-or-inconclusive';
    explanation: string;
  };
}
