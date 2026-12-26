# STRESSLAB Threat Model

## 1. Purpose and Scope

STRESSLAB generates HTTP traffic and load against operator-specified targets. Because a load generator is inherently capable of denying service if misdirected, safety and abuse prevention are primary security boundaries — alongside protecting the machine running STRESSLAB from untrusted server responses and malicious imported configuration files.

**STRESSLAB is designed for authorized performance testing only.**

### Assets to protect

1. **Third-party and private-network services** (accidental or unauthorized DoS, internal network scanning, cloud metadata exfiltration via redirects).
2. **The operator's host** (arbitrary code/command execution via malicious YAML/JSON/Postman files or server responses; memory exhaustion; disk exhaustion).
3. **Operator credentials and secrets** (Authorization headers, API keys, cookies, environment secrets) leaking into terminal scrollback, reports, SQLite history, or exported collections.

### In-scope attackers / threat scenarios

- A user or script accidentally launches a load test without explicit confirmation or against private IPs.
- A remote server responds with a redirect to `http://169.254.169.254/latest/meta-data/` (cloud metadata) or `http://127.0.0.1:...` (internal pivot).
- A hostname resolves to a public IP during pre-check but to `127.0.0.1` at connect time (DNS rebinding / TOCTOU).
- An operator imports an untrusted Postman collection or scenario file containing embedded JavaScript (`pm.*`, shell commands, or YAML/JS injection).
- A malicious target returns HTML/JavaScript payloads in response bodies or error strings that get embedded into the HTML report, or returns an unbounded multi-gigabyte response body to exhaust generator RAM.
- Secrets passed via environment variables or CLI flags appear in reports, request history, or exported files and get committed to Git or shared publicly.

### Out of scope / explicit non-goals

- Multi-host or distributed load coordination ("No distributed attack functionality").
- **No stealth features. No IP rotation. No proxy rotation for evasion. No CAPTCHA bypass.** Any PR introducing these is rejected by project policy.
- Protecting a target from intentional misuse by an operator who controls the host OS and could rewrite any open-source tool's limits (technical controls prevent accidents and raise the bar, they do not replace authorization agreements).
- Remote configuration fetched from a URL that executes local commands: **remote configuration fetching and local command execution do not exist** in STRESSLAB.

## 2. Mitigations Implemented in Code

| Threat | Mitigation | Code location |
| --- | --- | --- |
| Unconfirmed load testing | Explicit `--yes-authorized`, interactive TTY confirmation, or `authorization.confirmed: true` required. `-y` deliberately excluded from authorization policy. Non-interactive missing confirmation exits `3` before sending traffic. | `src/cli/commands/run.ts`, `src/cli/prompts/interactive.ts` |
| Accidental private/loopback/internal load | Loopback, RFC1918, link-local, CGNAT, IPv6 ULA blocked by default. Must opt in with `--allow-private` or `safety.allow_private_targets`. | `src/http/safety-guard.ts` |
| Cloud metadata theft via direct URL or redirect | Hard-blocked IP set (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `fd00:ec2::254`) **ignores `allowPrivate`**. Redirect loop validates every hop via `resolveAndValidateHost` before requesting it; blocked hop returns `redirect_blocked`/`safety_blocked` and never connects. | `src/http/safety-guard.ts`, `src/http/client.ts` |
| DNS rebinding (TOCTOU between check and connect) | Custom Undici `connect.lookup` (`createGuardedLookup`) re-validates resolved IPs against policy on every socket connection. | `src/http/safety-guard.ts`, `src/http/client.ts` |
| Redirect credential leakage to another origin | Cross-origin redirect comparison strips `Authorization`, `Cookie`, and `Proxy-Authorization`. | `src/http/client.ts` |
| Embedded JS in Postman collections or scripts | Postman `event`/script arrays are never evaluated or passed to `vm`/`eval`/`Function`. Scripts are skipped with warnings. File-upload paths in Postman `formdata` are skipped (never read from disk). | `src/application/collection-service.ts` |
| Code execution via scenario YAML/JSON | Strict Zod schema validation; YAML parsed with `yaml` package `parse` (no custom tags or JS types); variables interpolated as strings only; no `eval`, `vm`, `Function`, or `child_process` execution of scenario values. Scenario size capped at 2 MB. | `src/scenarios/schema.ts`, `src/scenarios/loader.ts`, `src/scenarios/variables.ts` |
| Oversized JSON / Zod memory exhaustion (GHSA-mrhx-c7xc-m3w5 class) | Zod upgraded to `>=4.6.7` (patched release). Scenario files capped at 2 MB before parsing; collection imports capped at 10 MB; assertions capped at 50/step, steps at 200/scenario, regex/identifier lengths bounded. | `package.json`, `src/scenarios/loader.ts`, `src/cli/commands/collection.ts` |
| Unbounded response body memory growth | Bounded stream reader stops reading and calls `res.body.destroy()` once accumulated bytes exceed `max_response_bytes` (default 10 MB); sets `bodyTruncated: true`. | `src/http/client.ts` |
| Unbounded arrival queue under backpressure | Open model never queues excess due arrivals — drops and counts them (`droppedArrivals`) when in-flight workflows reach `users.target`. | `src/engine/runner.ts` |
| Unbounded raw latency sample retention | Fixed-size 5120-bin histogram (~20 KB), fixed-capacity time-series ring buffer, endpoint label cardinality cap with `__other_endpoints__` overflow bucket. | `src/metrics/histogram.ts`, `src/metrics/time-series.ts`, `src/metrics/collector.ts` |
| Runaway load causing accidental overload | Hard ceilings (10k users, 20k RPS, 4h duration, 120s timeout) and lower configurable caps (default 1000 users / 2000 RPS / 1h). Minimum duration 100ms. | `src/engine/safety-limits.ts` |
| Loss of control during runaway run | Graceful SIGINT drain + force-abort on second SIGINT; cross-process `stresslab stop` sentinel file checked every 200ms; generator RSS ceiling abort (`generator.max_rss_mb`); per-request timeout. | `src/engine/runner.ts`, `src/cli/commands/workspace.ts` |
| Secrets in logs/reports/history/exports | `redactHeaders` masks auth/cookie/token keys; secret env values and bearer/basic credentials replaced with `[REDACTED]` in printed/history response bodies; sensitive URL query params masked; config stored in reports redacted via `redactUnknown`; exports strip secrets unless `--include-secrets`. Atomic DB writes with file mode `0o600`. | `src/config/redaction.ts`, `src/application/request-service.ts`, `src/cli/output/formatter.ts`, `src/storage/database.ts` |
| Stored XSS in HTML reports | Every dynamic string inserted into HTML goes through `escapeHtml`; charts are inline static SVG built from numeric aggregates only (no scripts from server data). No external scripts/CDNs loaded. | `src/reporting/html.ts` |
| Supply-chain / CI compromise | Actions pinned to immutable commit SHAs with least-privilege `permissions: contents: read`; frozen `npm ci` in CI; Dependabot configured; runtime deps are pure JS/WASM with zero native build scripts (`sql.js`, `undici`, `zod`, `chalk`, `commander`, `ora`, `yaml`, `@clack/prompts`). | `.github/workflows/ci.yml`, `.github/dependabot.yml` |

## 3. Residual Risks and Honest Limitations

1. **Authorized flag can still be misused intentionally:** `--yes-authorized` is a non-interactive flag designed for CI; it proves the operator typed a flag, not legal ownership. Operators are responsible for obtaining written authorization before testing any system they do not own.
2. **Private-network opt-in broadens reach:** When `--allow-private` is enabled, STRESSLAB can reach loopback and LAN services (by explicit operator choice). Cloud metadata endpoints remain hard-blocked regardless, though exotic internal metadata proxies or link-local ranges not in the hard-block list could still be reachable once private mode is enabled — use private opt-in only on networks you own.
3. **IPv4-mapped IPv6 / alternate IP encodings:** Node's URL parser normalizes integer/octal/hex IPv4 literals (e.g. `http://2130706433/` -> `127.0.0.1`) before `net.isIP` / `dns.lookup` checks, and `isPrivateOrLocalIp` checks canonical addresses. Custom exotic IP representations not parsed by WHATWG URL or `dns.lookup` do not reach sockets.
4. **Shared-workspace concurrent CLI processes:** SQLite WASM snapshot writes are atomic at the file level, but two concurrent `stresslab run` processes in the same workspace directory are last-writer-wins for DB persistence (traffic metrics themselves are unaffected). `stresslab stop` intentionally works cross-process via the filesystem marker.
5. **Generator saturation affects measurement accuracy:** If the generator itself saturates CPU or event loop, measured latency and RPS reflect generator constraints. STRESSLAB surfaces generator metrics and warnings to make this visible, but operators must interpret them.

## 4. Reporting a Vulnerability

See [SECURITY.md](SECURITY.md). Do not open public issues for exploitable safety-bypass vulnerabilities; use GitHub private vulnerability reporting.
