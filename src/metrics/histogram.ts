/**
 * Bounded-memory log-linear latency histogram.
 *
 * Below 102.4 ms values are recorded in exact 0.1 ms buckets (1024 buckets).
 * Above that, each octave is split into 256 sub-buckets (~0.39% relative width).
 * Memory is a fixed Uint32Array of 5,120 buckets (~20 KB) regardless of sample count.
 */

const UNIT_MS = 0.1;
const LINEAR_BINS = 1024;
const LINEAR_MAX_UNITS = 1024; // 102.4 ms
const SUB_PER_OCTAVE = 256;
const MAX_BINS = LINEAR_BINS + 16 * SUB_PER_OCTAVE; // covers up to ~3.2 million seconds (~37 days) with room to spare

export class LatencyHistogram {
  private readonly bins = new Uint32Array(MAX_BINS);
  private count = 0;
  private sumMs = 0;
  private minMs = Number.POSITIVE_INFINITY;
  private maxMs = 0;

  record(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    const value = ms;
    const units = Math.max(1, Math.round(value / UNIT_MS));
    let bin: number;
    if (units < LINEAR_MAX_UNITS) {
      bin = Math.min(LINEAR_BINS - 1, units);
    } else {
      const octaveOffset = (Math.log2(units) - Math.log2(LINEAR_MAX_UNITS)) * SUB_PER_OCTAVE;
      bin = LINEAR_BINS + Math.floor(octaveOffset);
      if (bin >= MAX_BINS) bin = MAX_BINS - 1;
    }
    this.bins[bin] = (this.bins[bin] ?? 0) + 1;
    this.count += 1;
    this.sumMs += value;
    if (value < this.minMs) this.minMs = value;
    if (value > this.maxMs) this.maxMs = value;
  }

  get totalCount(): number {
    return this.count;
  }

  get byteSize(): number {
    return this.bins.byteLength;
  }

  percentile(p: number): number | null {
    if (this.count === 0) return null;
    const clamped = Math.max(0, Math.min(100, p));
    const target = Math.max(1, Math.ceil((clamped / 100) * this.count));
    let seen = 0;
    for (let i = 0; i < MAX_BINS; i++) {
      const n = this.bins[i] ?? 0;
      if (n === 0) continue;
      seen += n;
      if (seen >= target) {
        const lower = binLowerMs(i);
        const upper = binUpperMs(i);
        const midpoint = (lower + upper) / 2;
        return round2(Math.min(this.maxMs, Math.max(this.minMs, midpoint)));
      }
    }
    return round2(this.maxMs);
  }

  mean(): number | null {
    return this.count === 0 ? null : round2(this.sumMs / this.count);
  }

  summary(): LatencySummary {
    if (this.count === 0) {
      return { count: 0, min: null, max: null, mean: null, p50: null, p90: null, p95: null, p99: null };
    }
    return {
      count: this.count,
      min: round2(this.minMs),
      max: round2(this.maxMs),
      mean: this.mean(),
      p50: this.percentile(50),
      p90: this.percentile(90),
      p95: this.percentile(95),
      p99: this.percentile(99),
    };
  }

  distributionBars(topBuckets = 24): Array<{ label: string; fromMs: number; toMs: number; count: number }> {
    if (this.count === 0) return [];
    // Merge adjacent non-empty ranges into readable latency bands.
    const nonEmpty: Array<{ fromMs: number; toMs: number; count: number }> = [];
    for (let i = 0; i < MAX_BINS; i++) {
      const count = this.bins[i] ?? 0;
      if (count > 0) nonEmpty.push({ fromMs: binLowerMs(i), toMs: binUpperMs(i), count });
    }
    if (nonEmpty.length <= topBuckets) {
      return nonEmpty.map((b) => ({
        label: `${round2(b.fromMs)}–${round2(Math.max(b.toMs, b.fromMs))}ms`,
        fromMs: round2(b.fromMs),
        toMs: round2(Math.max(b.toMs, b.fromMs)),
        count: b.count,
      }));
    }
    // Bucket samples evenly by count rank for readable distribution chart.
    const merged: Array<{ label: string; fromMs: number; toMs: number; count: number }> = [];
    const perGroup = Math.ceil(nonEmpty.length / topBuckets);
    for (let i = 0; i < nonEmpty.length; i += perGroup) {
      const slice = nonEmpty.slice(i, i + perGroup);
      const count = slice.reduce((acc, s) => acc + s.count, 0);
      const fromMs = round2(slice[0].fromMs);
      const toMs = round2(Math.max(slice[slice.length - 1].toMs, fromMs));
      merged.push({ label: `${fromMs}–${toMs}ms`, fromMs, toMs, count });
    }
    return merged;
  }

  reset(): void {
    this.bins.fill(0);
    this.count = 0;
    this.sumMs = 0;
    this.minMs = Number.POSITIVE_INFINITY;
    this.maxMs = 0;
  }
}

function binLowerMs(bin: number): number {
  if (bin < LINEAR_BINS) return bin * UNIT_MS;
  const power = Math.log2(LINEAR_MAX_UNITS) + (bin - LINEAR_BINS) / SUB_PER_OCTAVE;
  return Math.pow(2, power) * UNIT_MS;
}

function binUpperMs(bin: number): number {
  if (bin < LINEAR_BINS) return (bin + 1) * UNIT_MS;
  const power = Math.log2(LINEAR_MAX_UNITS) + (bin - LINEAR_BINS + 1) / SUB_PER_OCTAVE;
  return Math.pow(2, power) * UNIT_MS;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface LatencySummary {
  count: number;
  min: number | null;
  max: number | null;
  mean: number | null;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
}
