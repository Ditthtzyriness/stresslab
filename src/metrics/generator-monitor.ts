import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { cpus } from 'node:os';

export interface GeneratorMetrics {
  peakRssMb: number;
  finalRssMb: number;
  peakHeapUsedMb: number;
  cpuPercentOneCore: number | null;
  cpuPercentMachine: number | null;
  cpuCores: number;
  eventLoopDelayMeanMs: number | null;
  eventLoopDelayP95Ms: number | null;
  eventLoopDelayMaxMs: number | null;
  eventLoopDelayAvailable: boolean;
  warnings: string[];
}

export class GeneratorMonitor {
  private readonly delayHist: IntervalHistogram;
  private readonly startCpu = process.cpuUsage();
  private readonly startHr = process.hrtime.bigint();
  private readonly warnings: string[] = [];
  private peakRssBytes = 0;
  private peakHeapBytes = 0;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly warnRssBytes: number;
  private readonly lagWarnMs: number;
  private readonly onMemoryLimit?: () => void;

  constructor(options: { maxRssMb: number; lagWarnMs: number; onMemoryLimit?: () => void }) {
    this.warnRssBytes = options.maxRssMb * 1024 * 1024;
    this.lagWarnMs = options.lagWarnMs;
    this.onMemoryLimit = options.onMemoryLimit;
    this.delayHist = monitorEventLoopDelay({ resolution: 20 });
    const mem = process.memoryUsage();
    this.peakRssBytes = mem.rss;
    this.peakHeapBytes = mem.heapUsed;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    try {
      this.delayHist.enable();
    } catch {
      this.warnings.push('Event loop delay monitor unavailable on this platform/runtime.');
    }
    this.sample();
    this.timer = setInterval(() => this.sample(), 1000);
    this.timer.unref();
  }

  stop(): GeneratorMetrics {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    try {
      this.delayHist.disable();
    } catch {
      // Ignore disable errors if unsupported.
    }
    this.sample();
    this.running = false;

    const elapsedSec = Number(process.hrtime.bigint() - this.startHr) / 1e9;
    const cpu = process.cpuUsage(this.startCpu);
    const cpuSeconds = (cpu.user + cpu.system) / 1e6;
    const cpuPercentOneCore = elapsedSec > 0.05 ? Math.round((cpuSeconds / elapsedSec) * 10_000) / 100 : null;
    const cores = Math.max(1, cpus().length);
    const cpuPercentMachine =
      cpuPercentOneCore !== null ? Math.round((cpuPercentOneCore / cores) * 100) / 100 : null;

    const elMean =
      this.delayHist.mean > 0 && Number.isFinite(this.delayHist.mean) ? nsToMs(this.delayHist.mean) : null;
    const elP95 = this.delayHist.percentile(95) > 0 ? nsToMs(this.delayHist.percentile(95)) : null;
    const elMax =
      this.delayHist.max > 0 && Number.isFinite(this.delayHist.max) ? nsToMs(this.delayHist.max) : null;

    if (elP95 !== null && elP95 > this.lagWarnMs) {
      this.warnings.push(
        `Generator event-loop delay p95 reached ${round1(elP95)} ms (threshold ${this.lagWarnMs} ms): load generator saturation is possible and measured client-side latencies may be inflated.`,
      );
    }

    return {
      peakRssMb: Math.round((this.peakRssBytes / (1024 * 1024)) * 100) / 100,
      finalRssMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 100) / 100,
      peakHeapUsedMb: Math.round((this.peakHeapBytes / (1024 * 1024)) * 100) / 100,
      cpuPercentOneCore,
      cpuPercentMachine,
      cpuCores: cores,
      eventLoopDelayMeanMs: elMean !== null ? round2Safe(elMean) : null,
      eventLoopDelayP95Ms: elP95 !== null ? round2Safe(elP95) : null,
      eventLoopDelayMaxMs: elMax !== null ? round2Safe(elMax) : null,
      eventLoopDelayAvailable: elMean !== null,
      warnings: [...this.warnings],
    };
  }

  private sample(): void {
    const mem = process.memoryUsage();
    if (mem.rss > this.peakRssBytes) this.peakRssBytes = mem.rss;
    if (mem.heapUsed > this.peakHeapBytes) this.peakHeapBytes = mem.heapUsed;
    if (mem.rss > this.warnRssBytes) {
      this.warnings.push(
        `Generator RSS exceeded configured safety limit (${Math.round(this.warnRssBytes / 1024 / 1024)} MB); triggering protective stop.`,
      );
      this.onMemoryLimit?.();
    }
  }
}

function nsToMs(ns: number): number {
  return Math.round((ns / 1e6) * 100) / 100;
}

function round2Safe(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
