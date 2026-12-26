# Safety and Security Model — Operator Reference

For the full threat analysis, trust boundaries, and residual risks, read the root-level [THREAT_MODEL.md](../../THREAT_MODEL.md). This page is the practical reference for what is allowed by default and how to explicitly opt in.

## Three Separate Gates

STRESSLAB separates three distinct authorizations so a user never accidentally combines them:

1. **Load-target authorization** (`stresslab run`):
   - Interactive TTY: prompts with target, mode, users, duration, and RPS summary. Default answer is **No**.
   - Non-interactive (CI, pipes, `--non-interactive`): requires `--yes-authorized` **or** `authorization.confirmed: true` in the scenario YAML.
   - **`-y` / `--yes` is NOT accepted here.** It only confirms local destructive actions (`env delete`, `history --clear`).
2. **Private/loopback network opt-in**:
   - Even with `--yes-authorized`, targets resolving to loopback, private, link-local, CGNAT, or IPv6 ULA addresses are refused with exit code `3` unless `--allow-private` is passed (or `safety.allow_private: true` in scenario / `safety.allow_private_targets: true` in config / `STRESSLAB_ALLOW_PRIVATE=true`).
   - Applies to **every** request too (`stresslab request http://127.0.0.1:...` requires `--allow-private`).
   - Single requests (`stresslab request`) do **not** require `--yes-authorized` because one HTTP request is normal client behavior — they only need private-network opt-in for non-public addresses.
3. **Destructive local action confirmation**:
   - `env delete <name>` and `history --clear` require interactive confirmation or `-y` (`--yes`). In non-interactive mode without `-y` they refuse/fail rather than deleting data.

## Unconditional Hard Blocks (Even With `--allow-private`)

The following cloud instance metadata endpoints can never be requested by STRESSLAB, and redirects pointing to them are blocked before any connection is attempted:

- `169.254.169.254` (AWS / GCP / Azure IPv4 instance metadata)
- `169.254.170.2` (ECS task metadata)
- `100.100.100.200` (Alibaba Cloud metadata)
- `fd00:ec2::254` (AWS IPv6 metadata)

## How Redirects Are Made Safe

Automatic redirect following never blindly passes a `Location:` URL to the HTTP transport:

1. Parse the `Location` header relative to the current URL (`new URL(location, currentUrl)`). Invalid URLs abort redirect following.
2. Enforce scheme allowlist (`http:`/`https:`) and reject credentials in URL.
3. Run full `resolveAndValidateHost(nextUrl, policy)` (DNS resolution + IP range checks) **before** issuing the request.
4. Strip `Authorization`, `Cookie`, and `Proxy-Authorization` when origin (`scheme + hostname + port`) changes.
5. Enforce redirect hop limit (default 5) and convert 301/302/303 non-GET redirects to bodyless GET per HTTP conventions.
6. The underlying Undici socket connection still passes through the guarded `lookup` callback, so DNS rebinding between step 3 and TCP connect is also caught.

## Load Caps (Hard Ceilings vs. Configurable Defaults)

| Limit | Hard ceiling (constant) | Default soft cap (configurable down or up to ceiling) |
| --- | --- | --- |
| Peak virtual users / max in-flight | 10,000 | 1,000 (`safety.max_users_cap`) |
| Target open-model RPS | 20,000 | 2,000 (`safety.max_rps_cap`) |
| Run duration | 4 hours (14,400s) | 1 hour (`safety.max_duration_seconds: 3600`) |
| Per-request timeout | 120,000 ms (min 50 ms) | 30,000 ms (`http.timeout_ms`) |
| Response body read buffer | 10 MB default (`http.max_response_bytes`) | Excess body stream destroyed, `bodyTruncated: true` |

Scenario `safety.max_users` and `safety.max_rps` let you set **tighter** per-scenario limits. Requested `users.target` above cap or `rate` above RPS cap fails fast with exit code `3` before sending traffic.

## Emergency Stop Mechanisms

- **Ctrl+C (SIGINT)**: First signal stops new admission and drains in-flight requests for up to 3 seconds before aborting stragglers, then saves report with status `interrupted` and exits `130`. Second signal aborts in-flight HTTP sockets immediately.
- **`stresslab stop`** (from a second terminal or script): Atomically writes `.stresslab/emergency-stop.flag` in the workspace. Every running generator in that workspace checks for this file every 200 ms, aborts admission and in-flight requests, saves a report with status `emergency_stopped`, and exits `4`.
  - Note: starting a new `stresslab run` removes a leftover stale marker at startup (and notes this in `warnings`), so clean up old markers or use fresh runs intentionally.
- **Generator memory ceiling**: If sampled RSS exceeds `generator.max_rss_mb` (default 1536 MB), the run stops with `emergency_stopped` (exit `4`) to protect the host from OOM.

## What STRESSLAB Refuses to Be

STRESSLAB intentionally contains **no**:

- Proxy chains, proxy rotation, or IP rotation / source-address spoofing.
- User-agent/cookie fingerprint spoofing for evasion, browser fingerprint stealth, or CAPTCHA-solving hooks.
- Distributed worker coordination, remote node agents, or C2-style job distribution.
- Remote script/plugin execution (`eval`, `Function`, `vm.runInThisContext`, `child_process.exec` from scenario/import data).
