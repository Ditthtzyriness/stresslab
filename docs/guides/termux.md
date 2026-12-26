# Running STRESSLAB on Android Termux

## Honest Verification Status

STRESSLAB is **engineered for Android Termux**, but as of version `0.1.0` **physical Android / Termux hardware execution has not been verified by the maintainers or CI**. Automated verification was performed on Linux x86_64 (Node v20.20.2). Do not treat architectural compatibility as a substitute for testing on your own phone.

The design choices below specifically target Termux's constraints (Bionic libc, ARM64 `aarch64` / `arm` architectures, mobile storage restrictions, limited RAM, thermal throttling):

1. **SQLite via WebAssembly (`sql.js`)** — no `better-sqlite3` or native C++ addon compilation.
2. **Pure-JS build fallback (`npm run build:tsc`)** — `tsup` relies on `esbuild`'s native binary, which is distributed for glibc Linux and can fail to spawn on Termux Bionic. `tsc` is pure JavaScript and compiles directly to the same `dist/cli.js` and `dist/index.js` paths expected by `package.json`.
3. **Pure-JS runtime dependencies** — `undici`, `zod`, `commander`, `chalk`, `ora`, `yaml`, `@clack/prompts` are JavaScript; `sql.js` ships a prebuilt `.wasm` file (interpreted by V8, no native `.node` binary).

## Step-by-Step Install on Termux

```bash
# 1. Update packages and install Node.js (nodejs-lts is recommended; check >= 20.11)
pkg update && pkg upgrade
pkg install nodejs-lts git
node -v

# 2. Clone and install with lifecycle scripts disabled (skips esbuild postinstall)
git clone https://github.com/Ditthtzyriness/stresslab.git
cd stresslab
npm ci --ignore-scripts

# 3. Build with the pure-TypeScript compiler (no esbuild binary)
npm run build:tsc

# 4. Verify on YOUR device
node dist/cli.js doctor
node dist/cli.js version
```

`doctor` verifies on-device:

- Node version (`>= 20.11.0`).
- `sql.js` WASM SQLite roundtrip (`CREATE TABLE`, `INSERT`, `SELECT`).
- Storage directory atomic write and delete probe.
- Platform string, CPU core count, total RAM, and Termux detection (`TERMUX_VERSION` or `PREFIX` containing `com.termux`).
- `perf_hooks.monitorEventLoopDelay` availability (reported as `WARN` if unsupported on a custom Termux Node build).
- Default private-network protection setting.

## Optional Global `stresslab` Command

```bash
npm install -g --ignore-scripts .
which stresslab
stresslab doctor
```

If global install in Termux's prefix is undesirable, create a shell alias in `~/.bashrc` or `~/.zshrc`:

```bash
alias stresslab="node $HOME/stresslab/dist/cli.js"
```

## Termux-Specific Usage Notes and Limitations

1. **Loopback testing requires `--allow-private`:** Testing a server running on the same Android device (e.g. `http://127.0.0.1:8080`) is blocked by default private-network protection. Pass `--allow-private` explicitly for local fixtures you own.
2. **LAN / Wi-Fi targets also require `--allow-private`:** RFC1918 addresses (`192.168.x.x`, `10.x.x.x`) are private IPs and blocked by default. Only pass `--allow-private` on a network and target you are authorized to test.
3. **Wake lock and battery/thermal throttling:** Android Doze mode and OEM battery savers can suspend CPU or network sockets mid-run. Run `termux-wake-lock` (from the Termux:API / `termux-api` package or built-in Termux extra keys depending on your setup) before long soak tests, and keep the phone cool. Thermal throttling on the phone reduces **generator** throughput — watch the `Generator` section of the report and `eventLoopDelayP95Ms` to avoid confusing phone throttling with server saturation.
4. **Open Wi-Fi / cellular radios:** Packet loss on mobile Wi-Fi or 4G/5G adds jitter to measured latencies. For stable baseline numbers, prefer a local loopback server or a wired/well-provisioned LAN, and compare generator metrics.
5. **Concurrency and file descriptors:** Termux processes have Android per-process file descriptor limits (often lower than desktop Linux). Closed-model runs with hundreds of concurrent VUs plus keep-alive sockets may hit `EMFILE` (`too many open files`), reported as connection errors rather than crashes. Start with tens of users and raise gradually.
6. **Storage location:** Use STRESSLAB's own directory or `/data/data/com.termux/files/home/...`. Shared external storage (`/sdcard`) is FUSE/sdcardfs-mounted and does not support reliable POSIX rename semantics for atomic DB writes — keep `.stresslab/` on Termux's internal ext4 filesystem.
7. **Memory limits:** Android aggressively kills background apps using large amounts of RAM. `sql.js` holds the DB in memory while open, and default `generator.max_rss_mb` is 1536 MB. Lower `generator.max_rss_mb` in your scenario (e.g. `512`) on low-RAM phones to stop cleanly before Android's low-memory killer terminates Termux.
