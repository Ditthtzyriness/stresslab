# Contributing to STRESSLAB

Thank you for contributing to STRESSLAB. This project values correctness, security boundaries, honest metrics, and verified claims over feature count.

## Non-Negotiable Project Boundaries

Pull requests that violate any of the following will not be merged:

1. **Authorized performance testing only.** Never add features intended for unauthorized load against third parties.
2. **No evasion or attack features.** Specifically: **no stealth features, no IP rotation, no proxy rotation for evasion, no CAPTCHA bypass, and no distributed attack functionality.**
3. **Never execute untrusted configuration as code.** Scenario YAML/JSON and imported Postman collections must never be passed to `eval`, `Function`, `vm`, `child_process`, or dynamic script sandboxes.
4. **Do not weaken default safety gates silently.** Private-network blocking, cloud-metadata hard-blocks, load authorization gates (`-y` never authorizes load), and hard safety ceilings are core contracts. Changes to them require explicit discussion, tests, and updates to `THREAT_MODEL.md`.
5. **Never fabricate metrics or claim unverified compatibility.** Unavailable measurements must be `null` / `Not available`, not `0` or invented numbers. Compatibility claims (especially Android Termux) must distinguish verified test evidence from design intent.
6. **Zero mandatory native Node addons** in runtime dependencies (Termux compatibility).
7. **Automated tests must never target public websites.** Use local `node:http` servers on `127.0.0.1` ephemeral ports only.

## Development Setup (Linux)

Requirements: Node.js `>= 20.11.0` (CI runs Node 20 and 22) and npm.

```bash
git clone https://github.com/Ditthtzyriness/stresslab.git
cd stresslab
npm ci
npm run build
node dist/cli.js doctor
```

### Android Termux development path

Because `tsup` depends on the native `esbuild` binary (which may not execute on Termux Bionic), use:

```bash
npm ci --ignore-scripts
npm run build:tsc
node dist/cli.js doctor
```

## Required Quality Gates Before Submitting a PR

All of these must pass locally:

```bash
npm run typecheck      # strict TypeScript (NodeNext ESM, .js extensions on relative imports)
npm run lint           # ESLint flat config, recommendedTypeChecked, no-explicit-any: error
npm run format:check   # Prettier (printWidth 110, singleQuote, trailingComma all)
npm run test:unit      # unit tests (tests/unit)
npm run test:integration  # HTTP client + load engine integration tests against local fixtures
npm run build          # tsup production build + d.ts into dist/
npm run test:e2e       # spawns built dist/cli.js against local fixture child process
npm run build:tsc      # fallback pure-tsc build check
npm run build          # restore tsup dist/ if you continue testing
npm audit --omit=dev   # production dependency audit (must be 0 high/critical advisories)
```

`npm run check` runs typecheck, lint, format:check, full tests, and build in one command.

## Architecture and Code Style

- **Modular monolith with Clean Architecture layering**: keep dependencies pointing inward (`cli/` and `integrations/` -> `application/` and `engine/` -> `http/`, `metrics/`, `assertions/`, `storage/` ports, `config/`, `core/`). Do not import CLI modules from engine or domain code.
- **ESM imports**: use explicit `.js` extensions on relative imports (`import { AppError } from '../core/errors.js'`) so `tsc` output runs natively under Node ESM.
- **Strong typing**: avoid `any`; prefer `unknown` with narrowing or Zod schemas at external boundaries. Use `import type` for type-only imports.
- **Error handling**: throw `AppError` with an appropriate `AppErrorCode` for expected user/config/safety failures so CLI exit codes stay deterministic. Transport failures inside `HttpClient.send()` return structured `HttpResult` failures rather than throwing.
- **Resource cleanup**: close timers, event listeners, HTTP `Agent` pools, and `sql.js` prepared statements (`.free()` in `finally` blocks). Never put `return` inside `finally`.
- **Bounded memory**: do not store unbounded arrays of per-request samples, queues of pending arrivals, or unbounded endpoint label maps. Use fixed-capacity histograms, ring buffers, cardinality caps, and non-queuing drop policies.
- **Database migrations**: add a new non-destructive migration step in `src/storage/migrations.ts` and bump `user_version`. Never rewrite applied migration SQL in place.
- **Formatting**: run `npx prettier --write <files>` on touched files before committing.

## Testing Expectations

- Add unit tests for new pure logic (assertions, metrics, duration parsing, redaction, validation).
- Add integration tests for HTTP or engine behavior against a local fixture (`tests/fixtures/http-server.ts` or local `127.0.0.1` server). Never use `spawnSync` against a fixture server hosted in the same Node process event loop — run the fixture server in its own child process for synchronous CLI tests.
- Add E2E tests when adding or changing CLI commands, flags, or exit codes.
- Update `README.md` and relevant files in `docs/` whenever behavior, defaults, exit codes, or flags change. Keep `ci/github-actions.yml` in sync with `.github/workflows/ci.yml`.

## Commit Messages and Versioning

Use [Conventional Commits](https://www.conventionalcommits.org/):

- `feat(engine): add ...` -> minor version bump
- `fix(http): handle ...` -> patch version bump
- `feat!:` or `BREAKING CHANGE:` footer -> major version bump (pre-1.0: breaking changes bump minor per project policy noted in PR)
- `docs:`, `test:`, `chore:`, `ci:`, `refactor:`, `perf:` -> no version bump on their own

Version numbers are managed with Semantic Versioning via `package.json` version bumps and a corresponding entry in `CHANGELOG.md` (`Keep a Changelog` format).

## Pull Request Process

1. Fork or branch from `main` (`feat/<short-topic>`, `fix/<short-topic>`).
2. Keep PRs focused on one logical change; avoid unrelated reformatting churn.
3. Fill out `.github/PULL_REQUEST_TEMPLATE.md`, list the exact verification commands you ran, and state honestly what you could not verify.
4. Ensure CI passes. Note: repository CI workflow lives at `.github/workflows/ci.yml` (and mirrored at `ci/github-actions.yml` in case OAuth `workflow` scope prevents API workflow file updates).

## Reporting Bugs and Security Issues

- Bugs: open an issue using `.github/ISSUE_TEMPLATE/bug_report.yml` with a minimal reproduction against a local fixture.
- Security vulnerabilities (SSRF guard bypass, secret redaction leak, script execution from imports, XSS in reports): follow [SECURITY.md](SECURITY.md) — do **not** post working exploit details publicly.
