# Scenario Schema Specification (Version 0.1.0)

Validated by `ScenarioFileSchema` in `src/scenarios/schema.ts` (Zod v4, strict object keys). All duration strings are parsed by `parseDurationMs` (`ms`, `s`, `m`, `h`; numeric values mean seconds).

## Top-Level Fields

| Key | Type | Required / Default | Constraints & Meaning |
| --- | --- | --- | --- |
| `name` | string | **Required** | 1–120 chars |
| `target` | string (URL) | **Required** | Valid `http:`/`https:` URL, max 2048 chars, no embedded credentials (`user:pass@`) |
| `mode` | enum | `'load'` | `load`, `stress`, `spike`, `soak`, `smoke` |
| `environment` | string | none | Name of saved local environment loaded at run time (overridden by CLI `--env`) |
| `variables` | record<string, string\|number\|boolean> | `{}` | Base interpolation variables |
| `authorization` | object | `{ confirmed: false }` | `confirmed` boolean — setting `true` confirms you are authorized to load-test `target` (same weight as `--yes-authorized`) |
| `scheduling` | `'closed'` \| `'open'` | `'open'` if `rate` set, else `'closed'` | Explicit scheduling model selection |
| `rate` | positive number | none | Target request rate (RPS) at peak users; setting it defaults scheduling to open arrival-rate model |
| `scenario` | object | see below | Load profile settings |
| `requests` | array of Step | **Required** (1–200 items) | Sequential workflow steps |
| `thresholds` | object | none (no thresholds evaluated) | End-of-run SLO gates |
| `retry` | object | `{ count: 0, backoff_ms: 200, on: ['timeout','connection'] }` | Bounded retry policy |
| `safety` | object | defaults below | Per-scenario safety settings |
| `http` | object | defaults below | HTTP transport settings for the run |
| `generator` | object | `{ max_rss_mb: 1536 }` | Generator process resource guard |

## `scenario` Object

| Key | Type | Default | Notes |
| --- | --- | --- | --- |
| `duration` | duration string or positive number | mode/default value | **Total wall-clock duration** including ramp_up and ramp_down |
| `users` | object | defaults | `start` (int 0–10000, default 1), `target` (int 1–10000, default 10), `ramp_up` (duration), `ramp_down` (duration). `ramp_up + ramp_down <= duration` enforced |
| `iterations` | positive int | none | Optional total iteration cap (max 100,000,000) |
| `think_time` | duration string or non-negative int (ms) | 0 | Default pause between workflow steps/iterations (max 60,000 ms when numeric ms) |
| `stress_steps` | int | 5 | 2–20 escalation steps for `mode: stress` |
| `spike_duration` | duration | 25% of `T` (capped at 70% of `T`) | Hold duration of `mode: spike` surge |

## `requests[]` Step Object

| Key | Type | Required / Default | Notes |
| --- | --- | --- | --- |
| `name` | string | `<METHOD> <path>` default | 1–120 chars |
| `method` | enum | `'GET'` | `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS` |
| `path` | string | **Required** | 1–4096 chars; appended to `target` base URL (also supports full URLs on same origin or relative paths — resolved safely) |
| `headers` | record<string, string> | `{}` | Supports `{{var}}` interpolation |
| `query` | record<string, string \| string[]> | `{}` | Repeated values supported |
| `json` | any JSON value | none | JSON body (`Content-Type: application/json`) — mutually exclusive with `body`, `form`, `multipart` |
| `body` | string | none | Raw text body (pair with `content_type` if needed) |
| `content_type` | string | auto by body kind | Max 128 chars |
| `form` | record<string, string> | none | URL-encoded form body |
| `multipart` | array of `{ name, value, filename?, content_type? }` | none | Multipart fields (text values; encode file content as base64 in custom client scripts — scenario YAML reads string values as given) |
| `auth` | discriminated union | none | `{ type: 'bearer', token }`, `{ type: 'basic', username, password }`, or `{ type: 'apiKey', key, value, in: 'header'\|'query' }` |
| `assertions` | array of Assertion | `[]` (max 50) | See assertion table below |
| `extract` | array of Extractor | `[]` (max 30) | `{ name (identifier [A-Za-z_][A-Za-z0-9_]*), from: 'json'\|'header', path, optional (default false) }` |
| `think_time` | duration | run default | Per-step think time override |
| `timeout_ms` | int 50–120000 | run `http.timeout_ms` | Per-step timeout override |

## `assertions[]` Objects (discriminated by `type`)

| `type` | Additional fields | Semantics |
| --- | --- | --- |
| `status` | `expected`: int or non-empty int array | Status equals value, or is in array |
| `bodyContains` | `value`: string (1–4096) | Response body contains substring |
| `jsonPath` | `path` (1–256), `operator` (`eq`\|`neq`\|`exists`\|`gt`\|`gte`\|`lt`\|`lte`\|`contains`, default `eq`), `expected` | Evaluates JSON path (`$.a[0].b`, `$["k"]`) and applies operator |
| `responseTime` | `belowMs` positive number | Total duration `<= belowMs` |
| `header` | `name` (1–128), `equals?` string, `contains?` string | Checks header value (at least one of `equals`/`contains` or presence check) |
| `schema` | `schema` JsonSchemaLite object | Fields: `type` (`object`, `array`, `string`, `number`, `boolean`, `null`, `integer`), `required` string[], `properties` record, `items` schema, `enum` values (≤200), `minimum`, `maximum`, `minLength`, `maxLength` |

## `thresholds` Object

| Key | Type | Pass condition (evaluated at end of run) |
| --- | --- | --- |
| `http_req_failed` | `'1%'` string or number ratio (0..1) | `failedRequests / totalRequests <= threshold` (`totalRequests > 0` required) |
| `p50` / `p90` / `p95` / `p99` / `avg` | duration (`'500ms'`) or positive number (ms) | Percentile/mean `<= threshold` and sample exists |
| `min_rps` | positive number | Achieved `rps >= min_rps` |

Any failed threshold sets `report.status = 'threshold_failed'` and CLI exit code `2`. Thresholds are evaluated after graceful drain completes (not mid-run).

## `safety`, `http`, and `generator` Objects

- `safety`:
  - `allow_private` (boolean, default `false`) — permits private/loopback IPs for this scenario (cloud metadata IPs remain hard-blocked).
  - `max_users` (int 1–10000, optional) and `max_rps` (int 1–20000, optional) — tighter scenario-local caps. Config file caps and hard `ABSOLUTE_LIMITS` (10,000 users, 20,000 RPS, 4h duration) still apply.
- `http`:
  - `timeout_ms` (int 50–120000, default 30000)
  - `keep_alive` (boolean, default `true`)
  - `follow_redirects` (boolean, default `true`)
- `generator`:
  - `max_rss_mb` (int 64–32768, default 1536) — exceeding this RSS ceiling stops the run with status `emergency_stopped` (exit code `4`).

## CLI Overrides (`stresslab run`)

CLI overrides are applied **after** strict file parsing (`parseScenarioObject` + overrides validated through the same schema builder in `loader.ts`):

`--users <n>`, `--duration <d>`, `--rps <n>`, `--mode <mode>`, `--env <name>`, `--think-time <ms>`, `--allow-private` (sets `safety.allow_private: true`), `--set key=value` (merged into run-time variables without mutating scenario file).

Example inspection without running traffic:

```bash
stresslab scenario validate scenarios/smoke.yaml --json
```
