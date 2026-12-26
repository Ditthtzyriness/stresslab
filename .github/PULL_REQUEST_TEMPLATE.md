## Summary

Describe what changed and why. Keep PRs focused.

## Conventional Commit title

Use one of: `feat:`, `fix:`, `refactor:`, `perf:`, `test:`, `docs:`, `chore:`, `ci:`, `build:`.

## Verification performed

- [ ] `npm run typecheck`
- [ ] `npm run lint`
- [ ] `npm run format:check`
- [ ] `npm run test:unit` and `npm run test:integration` (local fixtures only)
- [ ] `npm run build` and `npm run test:e2e` (if CLI behavior changed)
- [ ] `npm run build:tsc` fallback path (if build/storage/HTTP modules changed)
- [ ] `npm audit --omit=dev` reviewed

## Safety & security checklist

- [ ] No public third-party URLs were added to automated tests.
- [ ] No secrets, credentials, or `.env` files committed.
- [ ] No stealth, IP/proxy rotation for evasion, CAPTCHA bypass, or distributed attack capability added.
- [ ] New metrics are measured from real execution; unavailable metrics are labeled `Not available` / `null`.
- [ ] Documentation updated if user-visible behavior changed.
