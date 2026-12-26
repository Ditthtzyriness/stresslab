# Security Policy

## Authorized Use Only

STRESSLAB is a performance-testing tool for systems **you own or have explicit permission to test**. Using STRESSLAB against third-party infrastructure without authorization may violate laws and terms of service.

Hard policy boundaries of this project:

- No stealth features.
- No IP rotation.
- No proxy rotation for evasion.
- No CAPTCHA bypass.
- No distributed attack functionality.

Pull requests or issues requesting these features will be closed and not merged.

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes (initial release line) |

## Reporting a Vulnerability

If you discover a security vulnerability in STRESSLAB (for example: SSRF safety bypass to cloud metadata or loopback when not opted in, secret leakage into redacted reports/exports, arbitrary script execution from Postman imports, HTML report script injection, or path traversal in report exports):

1. **Use GitHub Private Vulnerability Reporting** on the repository (`Security` tab -> `Report a vulnerability`), if enabled on the repository.
2. Otherwise, open a **minimal public issue asking the maintainer to enable private reporting**, **without** disclosing exploit details publicly.

Please include:

- Affected version (`stresslab version` output) and runtime/OS.
- Reproduction steps using **only** a local fixture server you run on `127.0.0.1` — never attach real credentials or third-party target data.
- Expected safety boundary vs. observed behavior.

### Response targets (best-effort, maintainer-led project)

- Initial acknowledgment: within 72 hours.
- Triage and severity assessment: within 7 days.
- Fix for confirmed high-severity safety/secret-leak vulnerabilities: prioritized before new feature work, with a patch release under Semantic Versioning.

## Handling Secrets Safely

- Never commit `.env` files, exported collections/environments created with `--include-secrets`, or `.stresslab/` databases containing real test history. `stresslab init` adds `.stresslab/` and `.env*` to `.gitignore` automatically.
- Pass tokens via environment variables (`--bearer "{{api_token}}" --env <env-name>`) or `{{env:VAR}}` references rather than hardcoding them in shared YAML files.
- When filing bug reports, sanitize URLs and payloads (`stresslab` masks secret headers and known secret values automatically, but review pasted output yourself).
