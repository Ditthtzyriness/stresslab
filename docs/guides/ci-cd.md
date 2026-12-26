# CI/CD Integration

STRESSLAB is designed to run in CI pipelines non-interactively and fail the build with deterministic exit codes. It never auto-targets public websites: point CI jobs only at a **local fixture server started in the job** or at **your own staging environment** that you are authorized to load-test.

## Exit Codes for CI Gates

| Exit code | Meaning | Recommended CI action |
| --- | --- | --- |
| `0` | Passed (thresholds met / assertions passed) | Continue pipeline |
| `1` | Runtime, network, config, or validation error | Investigate job logs / target availability |
| `2` | `threshold_failed` (or request assertion failure) | **Performance regression gate failed** |
| `3` | Safety refusal (`AUTHORIZATION_REQUIRED`, private target blocked without opt-in, load cap exceeded, mid-run safety stop) | Fix safety flags/config — do not bypass caps blindly |
| `4` | Emergency stop (sentinel file or generator RSS limit) | Treat as failed/infra-aborted run |
| `130` | SIGINT / Ctrl+C interruption | Job cancelled |

Use `--non-interactive` (automatically enabled when stdin is not a TTY, but explicit is clearer) plus `--yes-authorized` on `stresslab run`. Generic `-y` will **not** satisfy target authorization.

## Repository Self-CI (`.github/workflows/ci.yml`)

The repository's own CI workflow:

- Triggers on pull requests and pushes to `main`.
- Sets top-level `permissions: contents: read` (least privilege) and concurrency cancellation.
- Pins every action to a full 40-character immutable commit SHA with the release tag in an inline comment (`actions/checkout@11d5960...`, `actions/setup-node@49933ea...`).
- Runs on Node `20` and `22`:
  - `npm ci` (frozen lockfile)
  - `npm audit --omit=dev --audit-level=high`
  - `npm run typecheck`
  - `npm run lint`
  - `npm run format:check`
  - `npm run test:unit` and `npm run test:integration` (local fixture servers only)
  - `npm run build` (tsup)
  - `npm run test:e2e` (spawns `dist/cli.js` against local fixture child server)
  - `npm run build:tsc` fallback build smoke test (`node dist/cli.js version` and `doctor`)
- Dependabot config (`.github/dependabot.yml`) is present with `open-pull-requests-limit: 0` — **automatic version-update pull requests are disabled** by repository policy. Dependency updates are done manually (`npm outdated` / `npm audit`) and verified against the full test suite.

## Consumer Performance-Gate Workflow

Generate a ready-to-customize workflow for your API repository:

```bash
stresslab ci workflow \
  --scenario scenarios/staging-smoke.yaml \
  --out .github/workflows/stresslab.yml
```

Review the generated file. By default the generator emits `stresslab-performance-gate` with:

- `workflow_dispatch` and `pull_request` triggers scoped to scenario/package file changes.
- `permissions: contents: read`.
- SHA-pinned `actions/checkout`, `actions/setup-node`, and `actions/upload-artifact`.
- `npm ci && npm run build && npm test` followed by a non-interactive run (`node dist/cli.js run "$STRESSLAB_SCENARIO" --yes-authorized --non-interactive --format html,json,csv`).
- Automatic Markdown summary appended to `$GITHUB_STEP_SUMMARY` (done by `stresslab run` when `GITHUB_STEP_SUMMARY` env var is present, and also available via `stresslab ci summary latest`).
- Upload of `.stresslab/reports/*` as a workflow artifact with 14-day retention.

### Targeting private/staging IP addresses from CI

If your staging environment resolves to a private RFC1918 or loopback IP, add `--allow-private` explicitly:

```bash
node dist/cli.js run scenarios/staging.yaml \
  --allow-private \
  --yes-authorized \
  --non-interactive \
  --format html,json,csv
```

### Passing secrets safely in CI

Do not hardcode tokens in scenario YAML committed to Git. Export a GitHub Actions secret into the job environment and reference it via `{{env:...}}` or an environment file created at runtime:

```yaml
# Scenario step:
# headers:
#   Authorization: Bearer {{env:STAGING_API_TOKEN}}
```

```bash
STAGING_API_TOKEN="${{ secrets.STAGING_API_TOKEN }}" \
  node dist/cli.js run scenarios/staging-smoke.yaml --yes-authorized --non-interactive
```

STRESSLAB masks known secret header values and configured secret environment variable values from terminal output and history, but still restrict CI logs to authorized viewers.

## Local Git Hooks / Pre-push Gate

`stresslab` works as a fast pre-merge smoke gate against a local fixture you spin up in a script:

```bash
# Example shell flow (requires your local API fixture running on 127.0.0.1:8080)
node dist/cli.js run scenarios/smoke.yaml \
  --allow-private --yes-authorized --non-interactive \
  --users 10 --duration 15s --format json
```
