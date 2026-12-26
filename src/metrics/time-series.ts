export interface TimeSeriesPoint {
  /** Epoch seconds of the bucket start. */
  second: number;
  requests: number;
  errors: number;
  bytes: number;
  avgLatencyMs: number | null;
  maxLatencyMs: number | null;
  rps: number;
}

interface MutableBucket {
  second: number;
  requests: number;
  errors: number;
  bytes: number;
  totalLatencyMs: number;
  maxLatencyMs: number;
}

export class TimeSeriesBuffer {
  private readonly slots: MutableBucket[];
  private cursor = 0;

  constructor(readonly capacity: number) {
    const cap = Math.max(1, capacity);
    this.slots = Array.from({ length: cap }, () => ({
      second: 0,
      requests: 0,
      errors: 0,
      bytes: 0,
      totalLatencyMs: 0,
      maxLatencyMs: 0,
    }));
  }

  record(epochMs: number, latencyMs: number | null, isError: boolean, bytes: number): void {
    const sec = Math.floor(epochMs / 1000);
    const current = this.slots[this.cursor];
    if (current.second !== sec) {
      this.cursor = (this.cursor + 1) % this.slots.length;
      const slot = this.slots[this.cursor];
      slot.second = sec;
      slot.requests = 0;
      slot.errors = 0;
      slot.bytes = 0;
      slot.totalLatencyMs = 0;
      slot.maxLatencyMs = 0;
    }
    const slot = this.slots[this.cursor];
    slot.requests += 1;
    if (isError) slot.errors += 1;
    slot.bytes += bytes;
    if (latencyMs !== null) {
      slot.totalLatencyMs += latencyMs;
      if (latencyMs > slot.maxLatencyMs) slot.maxLatencyMs = latencyMs;
    }
  }

  points(): TimeSeriesPoint[] {
    return this.slots
      .filter((s) => s.requests > 0)
      .sort((a, b) => a.second - b.second)
      .map((s) => ({
        second: s.second,
        requests: s.requests,
        errors: s.errors,
        bytes: s.bytes,
        avgLatencyMs:
          s.requests > 0 && s.totalLatencyMs > 0
            ? Math.round((s.totalLatencyMs / s.requests) * 100) / 100
            : null,
        maxLatencyMs: s.maxLatencyMs > 0 ? Math.round(s.maxLatencyMs * 100) / 100 : null,
        rps: s.requests,
      }));
  }
}
