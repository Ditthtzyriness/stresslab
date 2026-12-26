# STRESSLAB Architecture

STRESSLAB uses a **modular monolith** in TypeScript (strict mode, `NodeNext` ESM with explicit `.js` relative import extensions so both `tsup` and plain `tsc` emit directly runnable Node ESM). It follows Clean Architecture layering and SOLID principles pragmatically — small single-responsibility modules, dependency injection via constructor ports/factories, and no speculative framework abstractions.

## 1. Layered Module Map

```
src/
  cli.ts                      # Entry point: shebang, EPIPE handling, calls runCli
  index.ts                    # Public library exports (73+ named exports)
  cli/                        # Interface adapter: Commander program, commands, prompts, Output formatter
    program.ts                # Global flags, exitOverride, AppError/ZodError -> exit code mapping
    context.ts                # CliContext composition root (lazy DB, services, HttpClient pool tracking)
    commands/                 # request, collection, env, scenario, run/report/history, workspace
    output/formatter.ts       # chalk tables, ora spinner, redacted single-result and run summary printing
    prompts/interactive.ts    # @clack/prompts wrappers; authorization prompts with PromptPolicy
  core/                       # Cross-cutting primitives with zero domain knowledge
    errors.ts                 # AppError + AppErrorCode -> ExitCode mapping
    events.ts                 # TypedEventBus
    lifecycle.ts              # RunScope (AbortController + reason + cleanup stack), abortable sleep()
    fs-utils.ts               # Atomic writes (tmp + rename), ensureDir, sha256Hex, maskPathHome
    version.ts                # Version lookup from package.json (works in tsup flat dist & tsc nested dist)
  config/
    schema.ts                 # Zod AppConfigSchema with defaults & .prefault({}), config file loading
    redaction.ts              # isSecretKey, redactHeaders, redactSecretsInText, redactUnknown, redactUrlForDisplay
  http/
    types.ts                  # HttpRequestSpec, BodySpec, AuthSpec, HttpResult discriminated union
    classify.ts               # Error cause-chain classification (timeout, dns, connection, tls, safety_blocked...)
    auth.ts                   # applyAuth (basic/bearer/apiKey)
    body.ts                   # buildBody (json, text, form-urlencoded, multipart FormData)
    safety-guard.ts           # parseHttpUrl, IP classification, DNS resolution + policy, guarded dns.lookup
    client.ts                 # HttpClient on Undici Agent pool (keep-alive, manual redirects, bounded body read)
  application/                # Use-case orchestration between domain and ports
    request-service.ts        # Interpolation, auth interpolation, secret capture, history persistence
    collection-service.ts     # Collection CRUD, folder path creation, Postman v2/v2.1 Zod import/export
    environment-service.ts    # Environment variables, secret marking, Postman env import, safe export
  scenarios/
    duration.ts               # parseDurationMs ('1m 30s', '250ms', numeric seconds), formatDurationMs
    schema.ts                 # Strict Zod ScenarioFileSchema (all nested objects .strict())
    loader.ts                 # File loading (<=2 MB), normalization to camelCase ScenarioSpec, overrides
    modes.ts                  # buildStageTimeline, sampleTargetUsers, sampleTargetRps, expectedArrivalsAt
    variables.ts              # interpolate, interpolateDeep (depth 4, 64 KB cap), applyExtractors
  engine/
    runner.ts                 # LoadTestRunner: closed & open scheduling loops, drain, signals, stop sentinel
    executor.ts               # Step request building, bounded retries with backoff+jitter, per-attempt metrics
    safety-limits.ts          # ABSOLUTE_LIMITS + configurable cap enforcement
    thresholds.ts             # evaluateThresholds -> ThresholdResult[]
  metrics/
    histogram.ts              # LatencyHistogram (fixed 5120-bin log-linear Uint32Array)
    time-series.ts            # TimeSeriesBuffer ring buffer (fixed capacity)
    collector.ts              # MetricsCollector (per-endpoint maps with cardinality cap + __other_endpoints__)
    generator-monitor.ts      # GeneratorMonitor (RSS, CPU delta, perf_hooks.monitorEventLoopDelay)
  assertions/
    engine.ts                 # AssertionSchema Zod union, evaluateAssertions, JSONPath parser, schema-lite
  storage/
    migrations.ts             # Versioned SQL migrations applied inside transaction via user_version
    database.ts               # SqliteDatabase wrapper over sql.js WASM, dirty flag, atomic persist(), stmt.free()
    ports.ts                  # Repository interfaces (EnvironmentStore, CollectionStore, RunStore, etc.)
    repositories.ts           # Sqlite*Repository implementations
  reporting/
    model.ts                  # LoadRunReport contract
    html.ts                   # Self-contained 13-section HTML report with inline SVG & escapeHtml
    json.ts                   # JSON serializer
    csv.ts                    # Summary, timeseries, endpoints CSV bundle
    service.ts                # ReportService: resolveRun('latest'|id), offline export, atomic writes
  integrations/
    github-actions.ts         # SHA-pinned workflow generator + Markdown job summary
    format-helpers.ts         # Number and byte formatters
```

## 2. Key Architectural Decisions

### ADR-1: `sql.js` (SQLite WASM) instead of native SQLite addons

**Context:** Android Termux uses Bionic libc; prebuilt `better-sqlite3` binaries target glibc and fail on Android, and compiling native addons on mobile requires SDK/NDK toolchains. Node 20 also lacks the built-in `node:sqlite` module (which only appeared experimentally in Node 22.5+).

**Decision:** Use `sql.js` with WASM binary located via `createRequire(import.meta.url).resolve('sql.js')` -> sibling `sql-wasm.wasm`. Zero native compilation on Linux and Termux. Trade-off: database lives in WASM memory while open; `SqliteDatabase` tracks a `dirty` flag and serializes with `db.export()` to an atomic temp-file + `rename` with mode `0o600`. Retention pruning on history and run tables bounds memory. Prepared statements are explicitly `.free()`d in `finally` blocks to avoid WASM memory leaks.

### ADR-2: Undici `HttpClient` with manual redirect loop and two-layer SSRF defense

**Context:** Load testing can be pointed at internal infrastructure by mistake, or tricked into hitting metadata endpoints via redirects or DNS rebinding.

**Decision:**
1. Synchronous preflight on every `send()` call validates URL scheme (`http:`/`https:` only), rejects URL userinfo, and checks literal IPs.
2. Before emitting load traffic, `LoadTestRunner` pre-validates `spec.target` via `resolveAndValidateHost`. Before requesting each manual redirect target, `HttpClient` explicitly calls `resolveAndValidateHost` (DNS resolution + validation of every returned address against `SafetyPolicy` — `allowPrivate` and hard-blocked metadata IPs). Redirect policy failures return error kind `redirect_blocked` / `safety_blocked` — the blocked redirect target is never requested.
3. A custom Undici `connect.lookup` function (`createGuardedLookup`) performs the same IP check **at socket connect time** on the exact address resolved for `connect()` (covering initial requests and redirects alike). This closes the TOCTOU gap where a hostname resolves safely during preflight but returns a private IP for the actual TCP connection (DNS rebinding). It handles Node's `all: true` (Happy Eyeballs `autoSelectFamily`) callback signature by returning `[{ address, family }]`.
4. Cross-origin redirects strip `Authorization`, `Cookie`, and `Proxy-Authorization` headers. Cloud metadata IPs (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `fd00:ec2::254`) are **never** allowed even with `allowPrivate: true`.

### ADR-3: Bounded-memory log-linear histogram for latency percentiles

A 20-second soak test at 2,000 RPS produces 40 million requests. Keeping raw latency samples (`Float64Array` or JS `number[]`) would consume hundreds of MB to GBs per run and grow linearly with duration. `LatencyHistogram` instead maintains a fixed 5120-bin `Uint32Array` (~20 KB), exact min/max/sum/count, and computes quantiles via empirical rank `ceil(p/100 * N)`. Memory usage is **O(1)** in request count.

### ADR-4: Scheduling semantics — closed VU pool vs. open pacer without unbounded queue

- **Closed model:** `users.target` async workers are spawned once. At any time `t`, worker `id` runs a workflow iteration iff `id < sampleTargetUsers(spec, elapsedMs)`; otherwise it awaits a 50 ms cancellable sleep. This makes active concurrency track the configured user ramp deterministically while never exceeding peak user count. Per-worker variables persist across iterations; per-iteration state is isolated.
- **Open model:** A scheduler loop ticks (~20 ms or scaled to rate) and computes target cumulative arrivals via trapezoidal integration of `sampleTargetRps` over stage boundaries. Before starting a workflow task, it checks `inFlightWorkflows >= users.target`. If at cap, the due arrival is **dropped** and counted (`droppedArrivals`), with scheduler lag recorded in `maxSchedulerLagMs`. There is **no FIFO backlog queue** that could balloon memory or deliver a burst of stale requests long after the target time.
- **Graceful drain:** On normal duration end, open-model tasks already admitted get up to `gracefulDrainMs` (default 3,000 ms) to finish before `inFlightAbort` cancels stragglers. On SIGINT, admission stops and drain runs (`status: 'interrupted'`). On emergency stop sentinel or generator memory limit, in-flight work is aborted immediately (`status: 'emergency_stopped'`).

### ADR-5: Single source of truth for safety and exit codes

Safety caps are checked before any HTTP client sends traffic (`resolveSafetyLimits`), and mid-run safety violations trigger `RunScope.stop('safety_blocked')` plus `inFlightAbort`, adding a `Safety policy violation stopped the run: ...` warning. The CLI maps report status and warnings deterministically to exit codes (`0`, `1`, `2`, `3`, `4`, `130`). `-y` is scoped to local destructive confirmations only.

### ADR-6: Dual build outputs (`tsup` and `tsc`) with identical entry paths

`package.json` declares `"bin": { "stresslab": "dist/cli.js" }` and `"exports": { ".": "./dist/index.js" }`. Both build commands emit exactly those two entry paths:

- `npm run build` (default on Linux): `tsup` bundles project code into `dist/cli.js`, `dist/index.js`, and shared chunks, externalizing npm `dependencies` (so `sql.js` WASM is never inlined and `createRequire.resolve('sql.js')` finds `node_modules/sql.js`). Generates `.d.ts` declarations.
- `npm run build:tsc` (Termux fallback): `tsc -p tsconfig.build.json` compiles unbundled Node ESM modules preserving directory layout (`dist/cli.js` from `src/cli.ts`, `dist/index.js` from `src/index.ts`, and `dist/<module>/...`). No esbuild native binary is required. `getAppVersion()` probes both `../package.json` and `../../package.json` so version resolution works in either layout.

## 3. Error Handling and Cancellation Contract

- Expected domain/usage failures throw `AppError` with an explicit `AppErrorCode` and mapped exit code.
- Network/transport errors do not throw out of `HttpClient.send()`; they return `{ ok: false, error: { kind, code, message }, totalMs }` so load runs record failures as metrics instead of crashing workers. `safety_blocked` from `HttpClient.send()` triggers `onSafetyViolation` in `executeStep` (never retried) which stops the whole run cleanly.
- Cancellation uses standard `AbortSignal` (`AbortSignal.any` / composed controller signals for timeout + run abort). Cleanup (HTTP agents, timers, event listeners, signal handlers) runs in `finally` blocks, and report construction happens **after** the `try/finally` cleanup block so no exception can ever be swallowed by a `return` inside `finally`.

## 4. Testing Strategy

- **Unit tests** (`tests/unit/`): duration parsing, mode timelines and trapezoidal integration, variable interpolation depth/size caps, histogram quantiles and ring buffer bounds, error breakdown conservation, assertion types/JSONPath/schema-lite, SSRF IP ranges and metadata hard-blocks, SQLite WASM migrations/repositories, Postman import/export and script stripping, HTML escaping and CSV escaping.
- **Integration tests** (`tests/integration/`): `HttpClient` against a local `node:http` fixture (methods, bodies, auth, redirects, loopback/metadata redirect blocking), `LoadTestRunner` real concurrent closed load, multi-step login → extract → authenticated request workflow, open-model backpressure drop proof, threshold-failure status, sentinel emergency stop, private-target refusal.
- **E2E tests** (`tests/e2e/`): spawn the built `dist/cli.js` binary as a real OS child process against a local fixture HTTP server running in its own child process (so synchronous `spawnSync` never blocks the server event loop). Verifies exit codes 0/1/2/3/4/130, cross-process `stresslab stop`, direct SIGINT delivery, secret redaction in stdout and history, report generation on disk, Postman script non-execution.
