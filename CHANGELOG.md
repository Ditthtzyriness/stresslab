# Changelog

All notable changes to STRESSLAB are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) and [Conventional Commits](https://www.conventionalcommits.org/).

## [Unreleased]

## [0.1.0] - 2026-12-26

Initial production-oriented release of STRESSLAB (`Test Your Limits. Understand Your Performance.`).

### Added

- **HTTP API client** (`stresslab request`): all standard methods (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`), headers, repeated query params, JSON/text/form-urlencoded/multipart bodies, Basic/Bearer/API-key auth, keep-alive pooling, timeouts, bounded response body buffering with truncation flag, manual redirect following with per-hop DNS/IP validation, cross-origin credential stripping, error classification, timing breakdowns, and local request history.
- **Collections and environments**: nested folders, save/run/export requests, Postman Collection v2/v2.1 Zod-validated import and export, Postman environment import. Imported scripts are never executed and local `formdata` file paths are skipped. Exports strip secrets by default (`--include-secrets` opt-in with warning).
- **Load engine**: closed virtual-user scheduling and open arrival-rate pacing via trapezoidal integration, non-queuing backpressure (excess due arrivals dropped and counted, never queued), bounded retries with exponential backoff and jitter, think time, keep-alive, graceful drain, and cancellation.
- **Five test modes**: `smoke`, `load`, `stress`, `spike`, and `soak` with deterministic piecewise-linear stage timelines.
- **Declarative scenarios**: strict Zod-validated YAML/JSON (`.strict()` keys, never evaluated as JS), multi-step workflows, `{{variable}}` interpolation with recursion/size guards, JSON/header extractors, dynamic tokens (`{{$uuid}}`, `{{$timestamp}}`, `{{$timestampIso}}`, `{{$randomInt}}`, `{{env:VAR}}`), and six assertion types (`status`, `bodyContains`, `jsonPath`, `responseTime`, `header`, `schema`).
- **Bounded-memory metrics**: fixed 5120-bin log-linear histogram (~20 KB per series), exact min/max/mean, status distribution, mutually exclusive error breakdown summing to `failedRequests`, response size stats, cardinality-capped endpoint metrics, time-series ring buffer, and generator RSS/CPU/event-loop delay monitoring with saturation heuristics (`healthy`, `target-saturation-suspected`, `generator-saturation-suspected`, `mixed-or-inconclusive`). Unavailable metrics reported as `null` / `Not available`.
- **Reports**: self-contained offline HTML report (13 numbered sections, inline SVG charts, HTML-escaped strings, zero external network calls), full JSON report (`LoadRunReport`), and CSV exports (summary, timeseries, endpoints). Stored in SQLite and exportable offline via `report latest` and `report export`.
- **Safety and security boundaries**: explicit load authorization (`--yes-authorized`, interactive TTY confirmation, or `authorization.confirmed: true`; generic `-y` explicitly excluded), private/loopback/CGNAT/link-local/IPv6 ULA blocking by default (`--allow-private` opt-in), unconditional hard-block of cloud metadata IPs even with `allowPrivate`, guarded socket `dns.lookup` against DNS rebinding, safety caps (soft defaults 1000 VUs / 2000 RPS / 1h; hard ceilings 10,000 VUs / 20,000 RPS / 4h), cross-process `stresslab stop` sentinel, generator RSS ceiling stop, and comprehensive secret redaction in terminal output, history, exports, and reports. Includes `THREAT_MODEL.md` and `SECURITY.md`.
- **Persistence**: SQLite via `sql.js` (WASM, zero native Node addons), non-destructive `PRAGMA user_version` migrations, atomic temp-file + rename persistence with `0o600` permissions, and retention pruning.
- **CLI and DX**: `init`, `request`, `collection`, `env`, `scenario`, `run`, `stop`, `report`, `history`, `doctor`, `ci workflow`, `ci summary`, and `version`; `--workspace`, `--json`, `--quiet`, `--non-interactive`, `--no-color`, and `-y/--yes` global options; deterministic exit codes `0`, `1`, `2`, `3`, `4`, `130`.
- **Build and Termux readiness**: dual `tsup` and pure-JavaScript `tsc` (`npm run build:tsc`) builds emitting identical `dist/cli.js` and `dist/index.js` entry paths; zero runtime native addons.
- **Testing and CI**: 45 unit, integration, and end-to-end tests running exclusively against local `127.0.0.1` fixture servers; ESLint type-checked flat config, Prettier, strict TypeScript typecheck, GitHub Actions CI definition (`permissions: contents: read`, SHA-pinned actions, Node 20/22 matrix), and Dependabot configuration.
