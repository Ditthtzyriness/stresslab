# Exit Codes and Metrics Semantics

## Exit Codes (Exact Mapping)

Defined in `src/core/errors.ts` and `src/cli/commands/run.ts` / `request.ts`:

| Code | Symbolic name | Triggered by |
| --- | --- | --- |
| `0` | `OK` | `run` finished with `status: 'completed'` (all thresholds passed); or `request`/`collection run` transport succeeded and all assertions passed; informational commands succeeded. |
| `1` | `RUNTIME_ERROR` | Unhandled `AppError` codes mapped to runtime (`VALIDATION_ERROR`, `CONFIG_ERROR`, `NOT_FOUND`, `STORAGE_ERROR`, `HTTP_ERROR`, `IMPORT_ERROR`, `INTERNAL_ERROR`); Zod validation failure; Commander usage error (unknown flag/command, missing argument); single request transport failure (`result.ok === false` other than `safety_blocked`); `run` finished with `status: 'failed'` for non-safety reasons. |
| `2` | `THRESHOLD_FAILED` | `run` report `status === 'threshold_failed'` (at least one threshold failed); or single request / `collection run` transport succeeded (HTTP response received) but one or more assertions failed. |
| `3` | `SAFETY_REFUSED` | `AppError` code `SAFETY_REFUSED`, `AUTHORIZATION_REQUIRED` (missing `--yes-authorized` in non-interactive run or declined confirmation), or `PRIVATE_NETWORK_BLOCKED` (initial private target refusal); load cap violation (`resolveSafetyLimits`); `run` report `status === 'failed'` caused by a mid-run safety violation (`warnings` contains a safety-policy violation message). |
| `4` | `EMERGENCY_STOPPED` | `run` report `status === 'emergency_stopped'` — triggered by `stresslab stop` sentinel file or generator RSS exceeding `generator.max_rss_mb`. |
| `130` | `INTERRUPTED` | SIGINT/Ctrl+C received by the load runner (`status: 'interrupted'`), or `AppError` code `INTERRUPTED` (e.g. interactive prompt cancelled via Esc/Ctrl+C). |

Notes on single-request transport vs. HTTP status: for `stresslab request`, a received HTTP 500 with **no** `--expect-status` assertion and HTTP 200 behave identically in exit code (`0` unless an assertion fails), because inspecting error responses is a valid API client operation. Pass `--expect-status 200` (or scenario assertions) to enforce status checks.

## Metrics Semantics

### Counting model (`MetricsCollector`)

Each HTTP attempt produces one `AttemptRecord` (including each retry attempt):

- `totalRequests` = count of non-cancelled attempts (`successRequests + failedRequests`).
- `cancelledRequests` = attempts explicitly marked cancelled (tracked separately, excluded from `totalRequests` and from failure-rate denominators).
- **Successful attempt** (`successRequests` increment): `transportOk === true`, `status !== null && status < 400`, and `assertionsPassed === true`. So a 3xx response with redirects disabled counts as successful transport unless asserted otherwise; an HTTP 200 with a failing assertion counts as **failed**.
- **Failed attempt** (`failedRequests` increment): transport error (timeout/DNS/TLS/connection/other), HTTP status `>= 400`, or failed assertion.

### Error breakdown (mutually exclusive — sums exactly to `failedRequests`)

`ErrorBreakdown` fields (all numbers, always present):

| Key | What increments it |
| --- | --- |
| `timeout` | Transport failure with `errorKind === 'timeout'` |
| `dns` | Transport failure with `errorKind === 'dns'` |
| `tls` | Transport failure with `errorKind === 'tls'` |
| `connection` | Transport failure with `errorKind` in `connection_refused`, `connection_reset`, `connection` |
| `safety_blocked` | Transport failure with `errorKind` in `safety_blocked` or `redirect_blocked` |
| `assertion_failed` | Transport succeeded (`transportOk === true`) and `assertionsPassed === false` (checked before HTTP status bucket) |
| `http_error` | Transport succeeded, assertions passed, and `status >= 400` |
| `other` | Transport failure with unrecognized kind (e.g. `unknown`) or other unmatched failure |

`timeoutCount`, `dnsErrors`, `connectionErrors`, and `assertionFailureCount` are also exposed as convenience counters in the snapshot (`assertionFailureCount` equals `errorBreakdown.assertion_failed` because the `assertion_failed` branch precedes `http_error`; HTTP 4xx/5xx responses that also fail assertions are counted once under `assertion_failed`). The mutually exclusive sum `Object.values(errorBreakdown).reduce((a, b) => a + b, 0) === failedRequests` holds on every snapshot. Unit tests assert this conservation property.

### Rates, throughput, and timing

- `rps`: `round2(totalRequests / measuredWallSeconds)`, where `measuredWallSeconds = max(0.001, actualRunDurationMs / 1000)` (actual wall time of the run, not configured duration). Because it counts HTTP attempts including retries, compare `rps` alongside retry settings and `scheduler.droppedArrivals`.
- `targetThroughputBps`: bytes received (`sum(bytesReceived)` over transport-successful responses) divided by measured wall seconds (bytes/second).
- `latencyMs` (`min`, `max`, `mean`, `p50`, `p90`, `p95`, `p99`): computed over **HTTP response total durations** (`result.totalMs` for requests that received an HTTP response, regardless of status/assertions). Transport failures without an HTTP response have `responseDurationMs: null` and are not inserted into latency bins. `latencySampleCount` states the number of HTTP-response samples; when `latencySampleCount === 0`, all latency summary fields are `null` and rendered as `Not available` in HTML (never `0` presented as real).

### Histogram algorithm and accuracy

`LatencyHistogram` (`src/metrics/histogram.ts`):

- Fixed `Uint32Array` of 5120 bins (`byteLength` = 20,480 bytes).
- Bins `0..1023`: linear `0.1 ms` resolution covering `0` to `102.4 ms`.
- Remaining 4096 bins: `256` bins per power-of-two octave (`102.4 ms` onward), giving ≤ ~0.39% bucket width relative to the lower bucket bound.
- `percentile(p)`: finds smallest bin index `i` such that cumulative count `>= max(1, ceil((clamp(p,0,100)/100) * count))`, then returns `round2(clamp((lower_i + upper_i)/2, minMs, maxMs))`. Returning the bin midpoint clamped to exact observed min/max avoids out-of-range estimates.
- `min`, `max`, and `mean` (`sumMs / count`) are exact running aggregates, not histogram estimates.
- Overflow beyond the top bin upper bound accumulates in the last bin; `max` remains exact.

### Time series and endpoint cardinality

- `TimeSeriesBuffer` is a fixed-capacity ring buffer (`engine.timeseries_max_windows`, default 7200 windows at the collector's sampling interval — roughly 1 window/sec default, bounded even for multi-hour soak runs). Oldest points are overwritten deterministically once full.
- Endpoint label metrics cap distinct label keys at `engine.max_endpoint_labels` (default 100); additional distinct endpoints aggregate into a reserved `__other_endpoints__` label so map size never grows unboundedly from path parameters like `/users/<uuid>`.

### Generator metrics (`GeneratorMonitor`)

Sampled periodically during the run and summarized at stop:

- `peakRssMb`: maximum observed `process.memoryUsage().rss / 1024^2`.
- `cpuPercentOneCore`: total user+system CPU microseconds delta divided by wall-clock microseconds delta, multiplied by 100 (so `100` means 100% of one CPU core fully busy; multi-core Node/Undici work can exceed 100%).
- `eventLoopDelayP95Ms` and `eventLoopDelayMaxMs`: from `perf_hooks.monitorEventLoopDelay` histogram in nanoseconds converted to ms, when supported; otherwise `null` with an entry in `generator.warnings` (rendered as `Not available` in HTML).

### Saturation assessment verdicts (exact enum strings)

| `verdict` | Trigger conditions (simplified exact rules) |
| --- | --- |
| `generator-saturation-suspected` | Open model with configured `rate`: `achievedRps / rate < 0.8` AND generator event-loop P95 delay > max(50 ms, runDurationRatio × 40 ms). |
| `target-saturation-suspected` | Open model shortfall (`ratio < 0.8`) with target issues (`timeouts > 5` or failure rate > 5%) and low generator lag; OR outside open shortfall: target issues present while generator event-loop P95 lag is not elevated. |
| `mixed-or-inconclusive` | Both generator event-loop lag elevated AND target timeouts (>5) or failure rate (>5%) elevated (outside the two specific open-model cases above). |
| `healthy` | None of the above conditions triggered. |

Saturation verdicts are heuristic indicators — always confirm with target-side CPU/memory/database metrics.
