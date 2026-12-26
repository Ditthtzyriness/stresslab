# STRESSLAB

> **Test Your Limits. Understand Your Performance.**

STRESSLAB is a TypeScript / Node.js API client and load-testing tool built for **Linux** and **Android Termux**. It combines single-request HTTP inspection, Postman-compatible collections and environments, declarative YAML/JSON workflows, concurrent load generation (closed virtual-user and open arrival-rate models), bounded-memory percentile metrics, and offline HTML/JSON/CSV reporting in a single local-first CLI.

**STRESSLAB is designed for authorized performance testing only.** Load generation requires an explicit target-authorization confirmation, enforces conservative default safety caps, blocks private/loopback network targets unless explicitly opted in, and hard-blocks cloud metadata endpoints on every request and redirect hop.

---

## 1. Feature Overview

- **HTTP API client**: `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`; custom headers, repeated query params, JSON, text, form-urlencoded, multipart (text + file fields with 5 MB/file cap); Basic, Bearer, and API-key auth; keep-alive pooling; per-request timeout; bounded response body buffering (10 MB default, truncated flag set); manual redirect following with per-hop safety validation; DNS/TTFB/total timing; local request history with redacted credentials.
- **Collections & environments**: nested folders, save/export/run requests, Postman Collection v2 / v2.1 import & export validated by Zod, Postman environment import. **Imported scripts are never executed.** Export strips auth secrets unless `--include-secrets` is explicitly passed.
- **Load engine**: real concurrent workflows with no OS process per virtual user; closed virtual-user scheduling (default) and open arrival-rate scheduling with non-queuing backpressure (excess due arrivals are dropped and counted, never accumulated into an unbounded queue).
- **Five test modes**: `smoke`, `load`, `stress`, `spike`, `soak`, each with deterministic piecewise-linear stage timelines.
- **Scenario workflows**: multi-step sequential workflows, `{{variable}}` interpolation, dynamic placeholders (`{{$uuid}}`, `{{$timestamp}}`, `{{$timestampIso}}`, `{{$randomInt}}`, `{{env:NAME}}`), JSON/header extractors, think time, bounded retries (0–5 with exponential backoff + jitter), and six assertion types. **Scenario YAML/JSON is data, never executed as JavaScript.**
- **Metrics**: total/successful/failed/cancelled requests, achieved RPS, throughput bytes/s, min/avg/max plus P50/P90/P95/P99 from a bounded-memory log-linear histogram (~20 KB fixed array per series), status distribution, mutually exclusive error breakdown, response-size stats, per-endpoint aggregates (cardinality capped), time-series ring buffer, and generator RSS/CPU/event-loop delay monitoring.
- **Reports**: self-contained HTML (13 sections with inline SVG charts and zero external network calls), JSON, and CSV (summary, timeseries, endpoints). Unavailable metrics are labeled `Not available` or `null` — never fabricated.
- **Persistence**: SQLite via `sql.js` (SQLite compiled to WebAssembly) with non-destructive `user_version` migrations and atomic file persistence. **Zero native Node addons.**

## 2. Verified vs. Unverified Status (Honesty Statement)

| Area | Status | Evidence |
| --- | --- | --- |
| Linux x86_64, Node.js 20.20.2 | **Verified** | 45 automated unit/integration/E2E tests run against local fixture servers; `npm run typecheck`, `npm run lint`, `npm run format:check`, `tsup` build, `tsc` fallback build, and `npm audit --omit=dev` (0 vulnerabilities) all pass. |
| HTTP client safety (private IP block, DNS rebinding guard, metadata redirect block, secret redaction) | **Verified** | Automated unit/integration/E2E tests, including redirect-to-metadata blocking and Postman script non-execution. |
| Closed & open load scheduling, backpressure drop counting, threshold exit codes, SIGINT (130) and cross-process emergency stop (4) | **Verified** | Integration tests + E2E child-process tests against local loopback servers. |
| SQLite WASM persistence (`sql.js`) | **Verified** | Tested on Linux; schema migration `user_version` applied non-destructively; files persisted atomically. |
| **Physical Android / Termux execution** | **UNVERIFIED on physical hardware** | The architecture deliberately avoids native addons (uses `sql.js` WASM and pure-JS TypeScript `tsc` build fallback `npm run build:tsc`), but **no physical Android device was available in the build/CI environment**. Run `stresslab doctor` on your Termux device to verify SQLite WASM, storage writability, and `perf_hooks` event-loop monitoring. |

## 3. Requirements

- **Node.js** `>= 20.11.0` (tested on Node 20.20.2; CI matrix covers Node 20 and 22 on `ubuntu-latest`).
- **npm** (ships with Node).
- Linux or Android Termux (see Section 5 for Termux caveats).
- No Docker, Redis, Kubernetes, VPS, or external database is required. Everything runs locally.

## 4. Installation (Linux)

STRESSLAB is not published to the public npm registry under a reserved name yet — install directly from source or GitHub.

### From a cloned repository (developer install)

```bash
git clone https://github.com/Ditthtzyriness/stresslab.git
cd stresslab
npm ci
npm run build

# Use without global install:
node dist/cli.js --help

# Or install the `stresslab` binary globally (creates a symlink to dist/cli.js):
npm install -g .
stresslab version
```

### From a release archive / `.tgz` package

```bash
# Inside an unpacked source archive:
npm ci
npm run build
npm install -g .
```

### Running `doctor`

Before load testing, verify runtime prerequisites:

```bash
stresslab doctor
# Optional connectivity probe against a URL you are authorized to test:
stresslab doctor --check-url https://your-staging-api.example.com/health
# Loopback probe (requires explicit private-network opt-in):
stresslab doctor --check-url http://127.0.0.1:8080/health --allow-private
```

## 5. Installation (Android Termux)

Termux uses Bionic libc rather than glibc, so prebuilt native npm addons or glibc-linked `esbuild` binaries can fail to execute. STRESSLAB mitigates this by:

1. Using **`sql.js`** (SQLite WASM) instead of `better-sqlite3` or `node:sqlite` — no C/C++ compilation on Android.
2. Shipping a **pure-JavaScript `tsc` build fallback** (`npm run build:tsc`) that needs neither `esbuild` nor native binaries and outputs runnable Node ESM into `dist/` (including `dist/cli.js` with its `#!/usr/bin/env node` shebang and `dist/index.js`).

Install steps on Termux:

```bash
pkg update
pkg install nodejs-lts git   # or `pkg install nodejs` (>= 20.11)
node --version

git clone https://github.com/Ditthtzyriness/stresslab.git
cd stresslab
npm ci --ignore-scripts   # skip esbuild postinstall binary download/setup if needed
npm run build:tsc         # pure TypeScript compiler build — no esbuild binary required

# Verify WASM SQLite, storage writability, and event-loop monitor on your device:
node dist/cli.js doctor
node dist/cli.js init --dir ~/stresslab-work
node dist/cli.js version

# Optional global link (npm links dist/cli.js):
npm install -g --ignore-scripts .
stresslab version
```

If `npm run build` (tsup/esbuild) runs on your Termux build, you can use it too — `npm run build:tsc` is the guaranteed native-addon-free path. See [docs/guides/termux.md](docs/guides/termux.md) for details and limitations (shared mobile Wi-Fi, Doze/battery throttling, thermal throttling, file descriptors, and generator saturation interpretation).

## 6. Quick Start

```bash
# 1. Initialize a workspace (creates config, starter scenario, environments/local.json, .gitignore)
stresslab init --dir ./my-api-tests --target http://127.0.0.1:3000
cd my-api-tests

# 2. Single HTTP request (private targets need --allow-private)
stresslab request GET http://127.0.0.1:3000/health --allow-private --expect-status 200

# 3. Run the starter smoke scenario — requires BOTH authorization and private-network opt-in for loopback
stresslab run scenarios/smoke.yaml --allow-private --yes-authorized

# 4. Inspect and export the saved report offline
stresslab report latest
stresslab report export latest --format html
stresslab report export latest --format csv
```

`stresslab init` writes `stresslab.config.yaml` with `allow_private_targets: false` by default — even inside an initialized workspace, loopback/private targets require `--allow-private` (or `safety.allow_private: true` in the scenario, or `safety.allow_private_targets: true` in config).

## 7. CLI Reference

Global options (accepted before or after subcommands):

| Option | Meaning |
| --- | --- |
| `-w, --workspace <dir>` | Workspace root containing `stresslab.config.yaml` and `.stresslab/` (default: current directory) |
| `--json` | Emit machine-readable JSON on stdout (disables spinners and tables) |
| `-q, --quiet` | Minimal terminal output |
| `--non-interactive` | Disable all prompts; missing confirmation fails with exit code `3` |
| `--no-color` | Disable ANSI color output (also respects `NO_COLOR`) |
| `-y, --yes` | Confirm **local destructive actions only** (e.g. `env delete`, `history --clear`). **Never authorizes load tests.** |
| `-V, --version` / `version` | Print version |

Commands (every command below is implemented and covered by E2E or integration tests):

| Command | Description |
| --- | --- |
| `stresslab init [--dir <dir>] [--target <url>] [--force]` | Initialize workspace config, `scenarios/smoke.yaml`, `environments/local.json`, `.gitignore` protection |
| `stresslab request <METHOD> <url> [flags]` | Send one HTTP request, inspect timing/headers/body, run assertions |
| `stresslab collection list` / `show <name>` | List or inspect saved collections |
| `stresslab collection new <name>` | Create an empty collection |
| `stresslab collection add <col> <method> <url> --name <name> [--folder A/B]` | Add request into nested folders (auto-created) |
| `stresslab collection import <file> [--name <n>]` | Import Postman v2/v2.1 JSON or native STRESSLAB JSON/YAML |
| `stresslab collection export <name> [--out f] [--include-secrets]` | Export Postman v2.1 JSON (secrets stripped by default) |
| `stresslab collection run <col> <path/to/req>` | Execute a saved request (`Folder/Request` or request name) |
| `stresslab env list` / `create <name>` | List environments (values hidden) or create one |
| `stresslab env set <name> <key> <value> [--secret]` | Set variable (auto-detects secret-like keys such as `token`, `password`, `api_key`) |
| `stresslab env get <name> <key> [--reveal]` | Print variable (`[REDACTED]` for secrets unless `--reveal`) |
| `stresslab env import <file> [--name n]` | Import Postman environment JSON or flat key/value JSON/YAML |
| `stresslab env export <name> [--out f] [--include-secrets]` | Export environment (secret values blank by default) |
| `stresslab env delete <name> [--yes]` | Delete environment (`--yes` required non-interactively) |
| `stresslab scenario new [--name n --target u --out f]` | Interactive scenario builder, or non-interactive with `--name` + `--target` |
| `stresslab scenario validate <file>` | Strict Zod validation + normalized summary |
| `stresslab scenario save <file>` / `list` | Store or list scenario metadata in local SQLite |
| `stresslab run <scenario.yaml>` | Run scenario; flags: `--users`, `--duration`, `--rps`, `--mode`, `--env`, `--set K=V`, `--think-time`, `--allow-private`, `--yes-authorized`, `--format html,json,csv`, `--out-dir`, `--quiet-run` |
| `stresslab report list` / `latest` / `show <id>` | List runs, show latest or specific run summary |
| `stresslab report export <id\|latest> --format html\|json\|csv [--out path]` | Offline export without re-running traffic |
| `stresslab history [--limit n --method m --status code]` | HTTP request history |
| `stresslab history --runs` / `--clear --yes` | Load-test run history, or clear HTTP history |
| `stresslab stop` | Write emergency-stop marker; active runs in the workspace halt within ~250 ms and exit `4` |
| `stresslab doctor [--check-url u --allow-private]` | Diagnostics for Node, SQLite WASM, storage write, platform, event-loop monitor |
| `stresslab version` | Version and runtime details |
| `stresslab ci workflow [--out .github/workflows/stresslab.yml]` | Generate a consumer GitHub Actions load-gate workflow with SHA-pinned actions |
| `stresslab ci summary [id] [--report-file f.json]` | Render Markdown summary for `$GITHUB_STEP_SUMMARY` |

### `request` flags

`-H/--header "K: V"`, `-q/--query K=V`, `-d/--data 'raw or @file.json'`, `--json-body '{"a":1}'`, `--form K=V`, `--multipart 'field=v|file=@path'`, `--content-type`, `--auth-basic user:pass`, `--bearer token`, `--timeout <ms>`, `--max-redirects <n>`, `--no-redirect`, `--no-keep-alive`, `--env <name>`, `--set K=V`, `--allow-private`, `--expect-status <code>`, `--assert-contains <text>`, `--max-display <chars>`, `--no-history`.

## 8. HTTP Client, Redirects, and Collections

- **Redirects**: followed manually (default max 5, configurable per request or `--no-redirect`). Each redirect hop re-runs full DNS/private-IP validation before connecting. Cross-origin redirects strip `Authorization`, `Cookie`, and `Proxy-Authorization` headers. 301/302/303 convert non-GET bodies appropriately per HTTP semantics.
- **Timeouts and cancellation**: combined connect/TLS/header/body timeout using `AbortSignal` composition; Ctrl+C interrupts active work. Timeouts are counted in `timeoutCount` and `errorBreakdown.timeout` — never silently folded into latency percentiles.
- **Response size cap**: bodies exceeding `http.max_response_bytes` (default 10 MB) are destroyed mid-stream and flagged `bodyTruncated: true` so memory stays bounded.
- **Postman import**: Zod-validated; unknown/malformed structures produce readable issue paths. Collection `event` scripts (`prerequest` / `test`) and request scripts are counted and skipped with a warning — **no script sandbox or JS evaluation exists in the codebase**. `formdata` fields of type `file` are skipped with a warning (Postman local file paths on someone else's machine are never read automatically).

## 9. Environments, Variables, and Secret Redaction

Variables resolve in URL, headers, query, body fields, auth fields, and step paths using `{{name}}` syntax (max expansion depth 4 and max 64 KB expanded string, protecting against runaway recursive references).

Precedence (lowest → highest):
1. `variables:` block in scenario YAML
2. Environment record (`--env <name>` or `environment:` in scenario)
3. CLI `--set key=value` (for `request` and `run`)
4. Built-in dynamic tokens: `{{$uuid}}`, `{{$timestamp}}` (epoch ms), `{{$timestampIso}}`, `{{$randomInt}}`, plus `{{env:OS_VAR}}` read from `process.env`.

**Redaction rules:**
- Header names matching `authorization`, `cookie`, `set-cookie`, `proxy-authorization`, `x-api-key`, `x-auth-token`, or regex patterns such as `token`, `password`, `secret`, `api_key` are replaced with `[REDACTED]` in terminal output and request history.
- Values of secret environment variables and explicit bearer/basic credentials are stripped from printed response bodies and history previews when echoed back by the target.
- URL userinfo (`user:pass@`) is blocked entirely; sensitive query parameter values (`?token=...`, `?api_key=...`) are masked as `[REDACTED]` in displayed/history URLs.
- Exporting collections or environments strips secret values by default; `--include-secrets` prints an explicit warning.
- Reports store only the redacted configuration summary — never raw request credentials.

## 10. Scenarios and Test Modes

Minimal scenario:

```yaml
name: website-performance
target: https://staging.example.com
mode: load
scenario:
  duration: 120s # TOTAL wall-clock budget, including ramp_up and ramp_down
  users:
    start: 5
    target: 50
    ramp_up: 30s
    ramp_down: 15s
requests:
  - name: home
    method: GET
    path: /
    assertions:
      - type: status
        expected: 200
thresholds:
  http_req_failed: '1%'
  p95: 500ms
```

`scenario.duration` is the **total wall-clock duration**. `ramp_up + ramp_down <= duration` is validated. Numeric durations are seconds; strings accept `ms`, `s`, `m`, `h` and compound forms like `'1m 30s'`.

Modes (see [docs/guides/scenarios.md](docs/guides/scenarios.md) for exact stage semantics):

| Mode | Purpose | Stage profile within `duration` |
| --- | --- | --- |
| `smoke` | Brief low-user pre-flight sanity check | `ramp-up` (`start -> target` over `ramp_up`), `steady-state` hold, `ramp-down` |
| `load` | Expected steady-state production profile | Same `ramp-up` / `steady-state` / `ramp-down` shape sized for expected traffic |
| `stress` | Progressive escalation to find breaking points | `stress_steps` (default 5, 2–20) escalating step segments up to `target`, then `stress-ramp-down` |
| `spike` | Sudden surge then recovery | `pre-spike-baseline` at `start`, sharp `spike-rise` over `riseMs`, `spike-hold` at `target` (`spike_duration`), `spike-recovery` back to `start` |
| `soak` | Long-duration stability / leak detection | `ramp-up` / long `steady-state` / `ramp-down`; adds first-vs-last-quarter mean latency degradation hint (>30% and ≥20 ms rise) |

Thresholds: `http_req_failed` (`'1%'` or ratio `0.01`), `p50`, `p90`, `p95`, `p99`, `avg` (`'500ms'` or ms number), `min_rps` (positive number). Thresholds evaluate at the end of the run; failed thresholds set report status `threshold_failed` and CLI exit code `2`. Note: thresholds with zero completed responses or zero requests fail closed (`passed: false`) rather than silently passing.

## 11. Scheduling Semantics and Backpressure

STRESSLAB distinguishes **virtual users**, **concurrency**, and **request rate (RPS)** explicitly:

- **Virtual users (VUs)**: logical worker slots (`0 .. targetUsers-1`). There is **no process or thread per VU** — VUs are concurrent async tasks sharing Node's event loop and an Undici connection pool.
- **Concurrency**: number of HTTP workflows currently executing. In the **closed model** (`scheduling: 'closed'`, default when `rate` is not set), pre-spawned workers `id < sampleTargetUsers(t)` start new sequential workflows; workers above the current ramp level finish their current iteration and sleep-park (50 ms) rather than exiting. Maximum in-flight workflows never exceed active target users.
- **Open arrival-rate model** (`rate: <rps>` or `scheduling: open`): a scheduler computes due arrivals from the trapezoidal integral of target RPS over piecewise-linear stages (`expectedArrivalsAt`). Target RPS scales proportionally to the user stage ratio during ramps. Each workflow attempt's in-flight cap is `users.target`.
- **Backpressure (open model)**: if in-flight workflows are at `users.target` when an arrival is due, that arrival is **dropped immediately** and counted in `scheduler.droppedArrivals`, `backpressureEvents` (via lag accounting), and report warnings. **Arrivals are never queued unboundedly.** Achieved RPS therefore reflects actual completed/attempted requests, not nominal configured RPS — always inspect `scheduler.droppedArrivals` alongside `rps`.
- **Think time**: configured `scenario.think_time` (or per-step `think_time`) is awaited between steps/iterations with abort-aware sleep.
- **Retries**: `retry.count` (0–5) with `backoff_ms` exponential backoff and jitter on `timeout`, `connection`, `http_5xx`, or `assertion_failed`. Each HTTP attempt is recorded in metrics; workflow-level completion is tracked separately in engine diagnostics.

Full scheduling math is documented in [ARCHITECTURE.md](ARCHITECTURE.md) and [docs/specifications/exit-codes-and-metrics.md](docs/specifications/exit-codes-and-metrics.md).

## 12. Metrics and Percentile Methodology

- **Per-request accounting**: `totalRequests` counts **HTTP attempts**. `successRequests` = transport succeeded, status `< 400`, and all assertions passed. `failedRequests` = everything else. `cancelledRequests` (aborted by stop/timeout signal cancellation outside timeout classification) are tracked separately and excluded from `totalRequests` so `success + failed == total` always holds.
- **Error breakdown**: mutually exclusive primary categories (`timeout`, `dns`, `tls`, `connection`, `safety_blocked`, `http_error`, `assertion_failed`, `other`) summing exactly to `failedRequests`.
- **Latency samples**: recorded for HTTP responses received (including HTTP 4xx/5xx responses, since server response latency is a real measurement). Pure network timeouts without an HTTP response have `responseDurationMs: null` and are reported in `timeoutCount` / error breakdown rather than skewing percentiles. `latencySampleCount` shows the exact sample population; when zero, percentiles are `null` (`Not available` in HTML).
- **Bounded-memory percentiles**: `LatencyHistogram` uses a fixed `Uint32Array` of **5120 bins (~20 KB per series)** — linear `0.1 ms` buckets up to `102.4 ms`, then `256` logarithmic sub-buckets per power-of-two octave thereafter. Quantile estimation uses the empirical rank `ceil(p/100 * N)` over bins and returns the clamped bin midpoint (`minMs`/`maxMs` are exact; `mean` is exact running sum / count). Relative error inside a bucket is bounded by roughly ~0.4% of the measured value for buckets above the linear range. Raw per-request samples are **never** retained in an ever-growing array.
- **Generator self-monitoring**: `GeneratorMonitor` samples RSS (`process.memoryUsage().rss`), CPU utilization percentage of one core (`process.cpuUsage()` delta over wall time), and event-loop delay P95/max via `perf_hooks.monitorEventLoopDelay` (where supported). When a metric is unavailable on a runtime, it is reported as `null` / `Not available` with a generator warning.
- **Saturation assessment**: reports `target-saturation-suspected`, `generator-saturation-suspected`, `mixed-or-inconclusive`, or `healthy` based on generator event-loop lag, CPU, failure ratios, and scheduler lag — heuristic guidance clearly labeled as assessment, not ground truth. See the metrics spec for exact rules.

## 13. Assertions

| Type | Example | Behavior |
| --- | --- | --- |
| `status` | `{ type: status, expected: 200 }` or `expected: [200, 204]` | Exact or set match on HTTP status |
| `bodyContains` | `{ type: bodyContains, value: "ok" }` | Substring check on response body |
| `jsonPath` | `{ type: jsonPath, path: $.user.id, operator: exists }` | JSON path (`$.a[0].b` or `$["key"]`); operators `eq`, `neq`, `exists`, `gt`, `gte`, `lt`, `lte`, `contains` |
| `responseTime` | `{ type: responseTime, belowMs: 300 }` | Total request duration strictly below `belowMs` |
| `header` | `{ type: header, name: content-type, contains: application/json }` | Header presence, `equals`, or `contains` (case-insensitive header name) |
| `schema` | `{ type: schema, schema: { type: object, required: [id], properties: { id: { type: integer } } } }` | Built-in JSON-Schema-lite subset (`type`, `required`, `properties`, `items`, `enum`, `minimum`, `maximum`, `minLength`, `maxLength`) |

Every assertion returns a readable pass/fail message (e.g., expected vs. actual status, JSON path evaluated value, missing header). Assertion failures mark the request as failed and contribute to `assertionFailureCount` and `assertion` error breakdown.

## 14. Reports and Storage

Every `stresslab run` saves the full report into SQLite and exports files to `.stresslab/reports/` by default:

- **HTML** (`report.export latest --format html`): 13 sections — overview, configuration (redacted), target info, total requests & throughput, success/failure rates, latency distribution summary & bucket histogram chart, P50/P90/P95/P99 percentiles, RPS time-series chart, HTTP status distribution, error breakdown, generator resource usage (RSS, CPU, event-loop delay), threshold evaluation, and warnings + saturation assessment. All interpolated strings are HTML-escaped (`&`, `<`, `>`, `"`, `'`) to prevent stored XSS when viewing reports from untrusted server bodies.
- **JSON**: complete `LoadRunReport` object (`schemaVersion: 1`).
- **CSV**: three CSV files (`...-summary.csv`, `...-timeseries.csv`, `...-endpoints.csv`) with RFC-style quote escaping.

SQLite database lives at `<workspace>/.stresslab/stresslab.db` (override via `storage.directory` in `stresslab.config.yaml` or `STRESSLAB_STORAGE_DIR`). Tables: `environments`, `collections`, `collection_nodes`, `scenarios`, `test_runs` (aggregate columns plus full `report_json`), `http_history`, `preferences`, with `user_version` migrations. Writes go to an in-memory WASM SQLite image and are flushed atomically (temp file + `rename`, mode `0600`) via `db.persist()` after mutations. History and run tables are pruned to configured retention caps (`max_history_entries` default 1000, `max_run_records` default 500). `stresslab init` automatically adds `.stresslab/` and `.env*` to `.gitignore`.

## 15. Configuration

`stresslab.config.yaml` (or `.yml` / `.json`) in the workspace root, merged with strict Zod defaults. Environment variable overrides: `STRESSLAB_STORAGE_DIR`, `STRESSLAB_TIMEOUT_MS`, `STRESSLAB_ALLOW_PRIVATE=true`. A `.env` file is **never** auto-loaded or required (prevents surprising secret injection). Use `{{env:VAR}}` to reference shell-exported environment variables explicitly.

```yaml
storage:
  directory: .stresslab
  max_history_entries: 1000
  max_run_records: 500
safety:
  allow_private_targets: false
  max_users_cap: 1000        # configurable safety cap; absolute ceiling is 10,000
  max_rps_cap: 2000          # configurable RPS cap for open model; absolute ceiling is 20,000
  max_duration_seconds: 3600 # configurable duration cap; absolute ceiling is 4 hours (14,400s)
http:
  timeout_ms: 30000
  max_response_bytes: 10485760
  max_redirects: 5
  keep_alive: true
engine:
  max_endpoint_labels: 100
  timeseries_max_windows: 7200
  max_generator_rss_mb: 1536
  event_loop_lag_warn_ms: 50
```

## 16. Safety and Security Boundaries

- **Explicit load authorization**: `stresslab run` refuses to send load unless `--yes-authorized`, interactive TTY confirmation, or `authorization.confirmed: true` in the scenario is present. Generic `-y` is deliberately **not** accepted.
- **Private network restrictions by default**: loopback (`127.0.0.0/8`, `::1`), RFC1918 private ranges, link-local (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64.0.0/10`), and IPv6 ULA (`fc00::/7`) are blocked unless `allow_private` is explicitly enabled. Enforcement happens both at preflight (`resolveAndValidateHost`) and at socket connect time via a custom guarded `dns.lookup` (defending against DNS rebinding TOCTOU).
- **Cloud metadata hard-block**: `169.254.169.254`, `169.254.170.2`, `100.100.100.200`, and `fd00:ec2::254` are blocked **even when `allow_private` is enabled** — including on redirect hops.
- **Limits**: hard ceilings of 10,000 VUs, 20,000 target RPS, 4 hours duration, 120s per-request timeout; soft caps default to 1,000 users, 2,000 RPS, and 1 hour.
- **Emergency controls**: Ctrl+C (first SIGINT drains gracefully, second aborts in-flight requests), `stresslab stop` sentinel file (cross-process), and generator memory ceiling stop (`generator.max_rss_mb`).
- **Explicit non-goals (never implemented)**: **No stealth features. No IP rotation. No proxy rotation for evasion. No CAPTCHA bypass. No distributed attack functionality.** No remote configuration execution of local commands. See [THREAT_MODEL.md](THREAT_MODEL.md) and [SECURITY.md](SECURITY.md).

## 17. CI/CD Integration and Exit Codes

Automated CI tests **never** target public websites — all tests use local `127.0.0.1` ephemeral servers.

Exit codes:

| Code | Meaning |
| --- | --- |
| `0` | Success (load completed with thresholds passed, or request assertions passed) |
| `1` | Runtime, configuration, validation, HTTP network error, or failed single-request transport |
| `2` | Threshold failure (`stresslab run`) or assertion failure (`stresslab request` / `collection run`) |
| `3` | Safety refusal (`AUTHORIZATION_REQUIRED`, `PRIVATE_NETWORK_BLOCKED`, `SAFETY_REFUSED`, or mid-run safety stop) |
| `4` | Emergency stop (sentinel file or generator memory limit) |
| `130` | Interrupted by SIGINT (Ctrl+C) |

Repository CI (`.github/workflows/ci.yml`) runs on Node 20 and 22 with `permissions: contents: read`, actions pinned to full immutable commit SHAs, Dependabot version-update auto-PRs disabled by policy (`open-pull-requests-limit: 0` — manual dependency review), `npm ci`, `npm audit --omit=dev --audit-level=high`, typecheck, ESLint type-checked rules, Prettier check, unit + integration tests, tsup production build, E2E CLI tests, and the pure-JS `npm run build:tsc` fallback smoke check.

> **Note on workflow file placement in the GitHub mirror:** Some GitHub OAuth tokens do not include the `workflow` scope required to write `.github/workflows/*` via API. This repository mirrors the identical CI file at `ci/github-actions.yml` so it is always reviewable on GitHub. If you clone the GitHub repo and `.github/workflows/ci.yml` is absent, restore it locally with `mkdir -p .github/workflows && cp ci/github-actions.yml .github/workflows/ci.yml` and commit/push it with a Git credential that has `workflow` scope. (The downloadable source archive and npm tarball include `.github/workflows/ci.yml` in place.)

To gate your own service in GitHub Actions, run `stresslab ci workflow --out .github/workflows/stresslab.yml`, point it at a staging URL or local fixture you own, and use `--yes-authorized` in the non-interactive CI step. When `GITHUB_STEP_SUMMARY` is set, `stresslab run` appends a Markdown summary automatically. Details in [docs/guides/ci-cd.md](docs/guides/ci-cd.md).

## 18. Development, Known Limitations, and Roadmap

### Development commands

```bash
npm ci
npm run typecheck     # strict tsc --noEmit
npm run lint          # ESLint flat config with typescript-eslint recommendedTypeChecked
npm run format:check  # Prettier
npm run test:unit
npm run test:integration
npm run build         # tsup ESM bundle + d.ts (externalizes npm dependencies, so sql.js WASM stays external)
npm run test:e2e      # spawns built dist/cli.js against local fixture child process
npm run build:tsc     # clean pure-tsc build into dist/ (same dist/cli.js & dist/index.js layout)
npm run check         # typecheck + lint + format:check + test + build
npm audit --omit=dev  # 0 vulnerabilities at release time
```

Architecture layout and module boundaries are documented in [ARCHITECTURE.md](ARCHITECTURE.md). Contribution rules and Conventional Commits + semver policy are in [CONTRIBUTING.md](CONTRIBUTING.md). Release notes are in [CHANGELOG.md](CHANGELOG.md).

### Known limitations

1. **Physical Termux execution unverified** — engineered and architected for Termux (WASM SQLite, zero runtime native addons, `tsc` fallback), but only Linux x86_64 execution is verified in this environment. Event-loop delay and CPU monitoring depend on `perf_hooks` support on the device's Node build; when unsupported they report `Not available`.
2. **Generator ceiling**: STRESSLAB is a single-process async generator. Very high RPS targets (tens of thousands/s with heavy TLS and large bodies) may saturate the generator CPU or event loop before the target; use the generator saturation indicators and conservative ramp caps.
3. **WASM SQLite persistence model**: `sql.js` keeps the working database in memory and writes the file atomically on flush. Tables are pruned by retention limits (default ≤1,000 history rows, ≤500 run summaries, report JSON blobs stored per retained run) to bound memory. Do not run multiple `stresslab` CLI processes writing to the *same workspace* concurrently — last writer's snapshot wins (the emergency-stop sentinel file itself is safe cross-process).
4. **Percentile resolution**: histogram buckets below `102.4 ms` are `0.1 ms` wide and above that use ~0.4% logarithmic spacing — percentile values are exact bucket-midpoint estimates (clamped to exact min/max), not raw sample order-statistics. This is a deliberate memory-bounded trade-off for long soak tests.
5. **JSON Schema subset**: `schema` assertions implement the documented `JsonSchemaLite` subset, not full JSON Schema draft 2020-12 (`$ref`, `oneOf`, etc. are intentionally unsupported).
6. **Postman compatibility scope**: Postman Collection v2/v2.1 items, nested folders, basic/bearer/apikey auth, headers, query, raw/urlencoded/formdata bodies, and variables are imported. Scripts, local file uploads, and Postman cloud-specific features are skipped with warnings (never executed).
