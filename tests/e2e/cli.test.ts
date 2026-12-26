import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = join(ROOT, 'dist', 'cli.js');

interface CliRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function cli(args: string[], extraEnv: Record<string, string> = {}): CliRunResult {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 40_000,
    env: { ...process.env, NO_COLOR: '1', ...extraEnv },
  });
  return { code: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function parseJson<T = Record<string, unknown>>(stdout: string): T {
  return JSON.parse(stdout) as T;
}

describe('STRESSLAB CLI end-to-end (local fixture server only)', () => {
  let serverBaseUrl = '';
  let serverProc: ChildProcess | undefined;
  let ws: string;
  const tmpDirs: string[] = [];

  beforeAll(async () => {
    execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'ignore', timeout: 90_000 });
    // Run the local HTTP fixture in its own process so synchronous spawnSync CLI calls
    // never block the event loop that serves those HTTP requests.
    const serverScript = `
      const http = require('node:http');
      const srv = http.createServer((req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        let body = '';
        req.on('data', (c) => { body += c.toString('utf8'); });
        req.on('end', () => {
          const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
          if (u.pathname === '/ok') send(200, { ok: true });
          else if (u.pathname === '/me') {
            const a = req.headers.authorization || '';
            if (String(a).startsWith('Bearer tok-')) send(200, { authenticated: true, token: a.slice(7) });
            else send(401, { authenticated: false });
          } else if (u.pathname === '/slow') setTimeout(() => send(200, { slow: true }), 50);
          else if (u.pathname === '/error') send(500, { error: 'internal failure' });
          else send(200, { ok: true, path: u.pathname });
        });
      });
      srv.listen(0, '127.0.0.1', () => process.stdout.write('PORT=' + srv.address().port + '\\n'));
      const shutdown = () => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); };
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
    `;
    serverProc = spawn(process.execPath, ['-e', serverScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    const port = await new Promise<string>((resolveP, rejectP) => {
      const timer = setTimeout(() => rejectP(new Error('fixture child server did not start')), 10_000);
      let buf = '';
      serverProc!.stdout!.on('data', (chunk: Buffer) => {
        buf += chunk.toString();
        const m = buf.match(/PORT=(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolveP(m[1]);
        }
      });
      serverProc!.on('exit', () => rejectP(new Error('fixture child exited early')));
    });
    serverBaseUrl = `http://127.0.0.1:${port}`;
    ws = mkdtempSync(join(tmpdir(), 'stresslab-e2e-'));
    tmpDirs.push(ws);
  }, 120_000);

  afterAll(async () => {
    if (serverProc) {
      const proc = serverProc;
      serverProc = undefined;
      await new Promise<void>((resolveP) => {
        proc.once('exit', () => resolveP());
        proc.kill('SIGTERM');
        setTimeout(() => {
          proc.kill('SIGKILL');
          resolveP();
        }, 2500);
      });
    }
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  });

  it('supports --help, --version, and version subcommands without touching public networks', () => {
    const help = cli(['--help']);
    expect(help.code).toBe(0);
    for (const cmd of ['request', 'collection', 'env', 'run', 'report', 'history', 'doctor', 'scenario']) {
      expect(help.stdout).toContain(cmd);
    }
    expect(cli(['--version']).stdout.trim()).toBe('0.1.0');
    const ver = parseJson<{ version: string; platform: string }>(cli(['version', '--json']).stdout);
    expect(ver.version).toBe('0.1.0');
  });

  it('initializes a workspace, protects .gitignore, and passes doctor checks', () => {
    const init = cli(['init', '--dir', ws, '--target', serverBaseUrl, '--json']);
    expect(init.code).toBe(0);
    const summary = parseJson<{ created: string[] }>(init.stdout);
    expect(summary.created).toContain('stresslab.config.yaml');
    expect(summary.created).toContain(join('scenarios', 'smoke.yaml'));
    expect(existsSync(join(ws, '.stresslab', 'stresslab.db'))).toBe(true);
    const gi = readFileSync(join(ws, '.gitignore'), 'utf8');
    expect(gi).toContain('.stresslab/');
    expect(gi).toContain('.env');

    const doc = cli(['--workspace', ws, 'doctor', '--json']);
    expect(doc.code).toBe(0);
    const health = parseJson<{ healthy: boolean; checks: Array<{ name: string; status: string }> }>(
      doc.stdout,
    );
    expect(health.healthy).toBe(true);
    expect(health.checks.find((c) => c.name.includes('SQLite'))?.status).toBe('PASS');
  });

  it('enforces safety boundaries: private network blocked by default, -y never authorizes load tests', () => {
    const blocked = cli(['--workspace', ws, 'request', 'GET', `${serverBaseUrl}/ok`]);
    expect(blocked.code).toBe(3);
    expect(blocked.stderr).toContain('PRIVATE_NETWORK_BLOCKED');

    const scenarioPath = join(ws, 'scenarios', 'smoke.yaml');
    const noAuth = cli(['--workspace', ws, 'run', scenarioPath, '--allow-private']);
    expect(noAuth.code).toBe(3);

    const genericYes = cli(['--workspace', ws, 'run', scenarioPath, '--allow-private', '-y']);
    expect(genericYes.code).toBe(3);

    const overCap = cli([
      '--workspace',
      ws,
      'run',
      scenarioPath,
      '--allow-private',
      '--yes-authorized',
      '--users',
      '999999',
      '--duration',
      '2s',
    ]);
    expect(overCap.code).toBe(3);
  });

  it('sends real HTTP requests with auth, assertions, and secret redaction in output and history', () => {
    cli(['--workspace', ws, 'env', 'create', 'e2eenv']);
    cli(['--workspace', ws, 'env', 'set', 'e2eenv', 'api_token', 'tok-supersecret99']);

    const maskedGet = cli(['--workspace', ws, 'env', 'get', 'e2eenv', 'api_token']);
    expect(maskedGet.stdout.trim()).toBe('[REDACTED]');
    expect(cli(['--workspace', ws, 'env', 'get', 'e2eenv', 'api_token', '--reveal']).stdout.trim()).toBe(
      'tok-supersecret99',
    );
    const exported = cli(['--workspace', ws, 'env', 'export', 'e2eenv']);
    expect(exported.stdout).not.toContain('tok-supersecret99');

    const req = cli([
      '--workspace',
      ws,
      '--json',
      'request',
      'GET',
      `${serverBaseUrl}/me`,
      '--bearer',
      '{{api_token}}',
      '--env',
      'e2eenv',
      '--expect-status',
      '200',
      '--allow-private',
    ]);
    expect(req.code).toBe(0);
    const out = parseJson<{ ok: boolean; response: { status: number; bodyText: string } }>(req.stdout);
    expect(out.ok).toBe(true);
    expect(out.response.status).toBe(200);
    expect(out.response.bodyText).not.toContain('tok-supersecret99');
    expect(out.response.bodyText).toContain('[REDACTED]');

    const termOut = cli([
      '--workspace',
      ws,
      'request',
      'GET',
      `${serverBaseUrl}/me`,
      '--bearer',
      '{{api_token}}',
      '--env',
      'e2eenv',
      '--expect-status',
      '200',
      '--allow-private',
      '--no-history',
    ]);
    expect(termOut.code).toBe(0);
    expect(termOut.stdout).not.toContain('tok-supersecret99');
    expect(termOut.stdout).toContain('[REDACTED]');

    const hist = cli(['--workspace', ws, 'history', '--limit', '5', '--json']);
    expect(hist.stdout).not.toContain('tok-supersecret99');
    const rows = parseJson<Array<{ status: number | null; ok: boolean }>>(hist.stdout);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]?.status).toBe(200);

    const failAssert = cli([
      '--workspace',
      ws,
      'request',
      'GET',
      `${serverBaseUrl}/ok`,
      '--expect-status',
      '201',
      '--allow-private',
      '--no-history',
    ]);
    expect(failAssert.code).toBe(2);
  });

  it('manages collections with nested folders, Postman import/export (scripts never executed, secrets stripped)', () => {
    expect(cli(['--workspace', ws, 'collection', 'new', 'ApiPack']).code).toBe(0);
    const add = cli([
      '--workspace',
      ws,
      'collection',
      'add',
      'ApiPack',
      'GET',
      `${serverBaseUrl}/ok`,
      '--name',
      'Health',
      '--folder',
      'Auth/Inner',
    ]);
    expect(add.code).toBe(0);

    const runSaved = cli([
      '--workspace',
      ws,
      'collection',
      'run',
      'ApiPack',
      'Auth/Inner/Health',
      '--allow-private',
      '--expect-status',
      '200',
      '--json',
    ]);
    expect(runSaved.code).toBe(0);

    // Import a Postman collection containing malicious scripts + auth secrets; scripts must never run.
    const marker = join(ws, 'pwned-marker.txt');
    const postman = {
      info: {
        name: 'ImportedPM',
        schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
      },
      event: [
        { listen: 'prerequest', script: { exec: [`require('child_process').execSync('touch ${marker}')`] } },
      ],
      auth: { type: 'bearer', bearer: [{ key: 'token', value: 'pm-secret-token-xyz' }] },
      item: [
        {
          name: 'Ping',
          request: {
            method: 'GET',
            url: `${serverBaseUrl}/ok`,
            header: [{ key: 'X-Api-Key', value: 'pm-api-key-999' }],
          },
          event: [{ listen: 'test', script: { exec: ['pm.test("x", function() {});'] } }],
        },
      ],
    };
    const pmFile = join(ws, 'pm.json');
    writeFileSync(pmFile, JSON.stringify(postman));
    const imp = cli(['--workspace', ws, 'collection', 'import', pmFile, '--json']);
    expect(imp.code).toBe(0);
    expect(existsSync(marker)).toBe(false);

    const exp = cli(['--workspace', ws, 'collection', 'export', 'ImportedPM']);
    expect(exp.code).toBe(0);
    expect(exp.stdout).not.toContain('pm-secret-token-xyz');
    expect(exp.stdout).not.toContain('pm-api-key-999');
    const parsedPm = parseJson<{ item: unknown[] }>(exp.stdout);
    expect(parsedPm.item.length).toBe(1);
  });

  it('creates, validates, and runs a scenario end-to-end producing HTML, JSON, CSV reports and run history', () => {
    const scPath = join(ws, 'e2e-smoke.yaml');
    const create = cli([
      '--workspace',
      ws,
      'scenario',
      'new',
      '--name',
      'e2e-smoke',
      '--target',
      serverBaseUrl,
      '--duration',
      '3s',
      '--users',
      '2',
      '--path',
      '/ok',
      '--out',
      scPath,
    ]);
    expect(create.code).toBe(0);

    // Point assertion at /ok and write tight pass thresholds via YAML.
    const doc = YAML.parse(readFileSync(scPath, 'utf8')) as Record<string, unknown>;
    doc['thresholds'] = { http_req_failed: '5%', p95: '2000ms' };
    writeFileSync(scPath, YAML.stringify(doc));

    expect(cli(['--workspace', ws, 'scenario', 'validate', scPath, '--json']).code).toBe(0);
    expect(cli(['--workspace', ws, 'scenario', 'save', scPath]).code).toBe(0);
    expect(cli(['--workspace', ws, 'scenario', 'list', '--json']).stdout).toContain('e2e-smoke');

    const runRes = cli([
      '--workspace',
      ws,
      '--json',
      'run',
      scPath,
      '--yes-authorized',
      '--allow-private',
      '--duration',
      '3s',
      '--users',
      '2',
      '--format',
      'html,json,csv',
    ]);
    expect(runRes.code).toBe(0);
    const runSummary = parseJson<{
      reportId: string;
      status: string;
      totalRequests: number;
      reportFiles: string[];
    }>(runRes.stdout);
    expect(runSummary.status).toBe('completed');
    expect(runSummary.totalRequests).toBeGreaterThan(5);
    const htmlFile = runSummary.reportFiles.find((f) => f.endsWith('.html'))!;
    expect(existsSync(htmlFile)).toBe(true);
    const html = readFileSync(htmlFile, 'utf8');
    expect(html).toContain('Threshold');
    expect(html).toContain('Generator');

    const latest = parseJson<{
      id: string;
      metrics: { totalRequests: number; latencyMs: { p95: number | null } };
    }>(cli(['--workspace', ws, 'report', 'latest', '--json']).stdout);
    expect(latest.id).toBe(runSummary.reportId);
    expect(latest.metrics.latencyMs.p95).not.toBeNull();

    const exportPath = join(ws, 'exported-latest.html');
    expect(
      cli(['--workspace', ws, 'report', 'export', 'latest', '--format', 'html', '--out', exportPath]).code,
    ).toBe(0);
    expect(existsSync(exportPath)).toBe(true);
    expect(cli(['--workspace', ws, 'history', '--runs', '--json']).stdout).toContain(runSummary.reportId);

    const summaryMd = cli(['--workspace', ws, 'ci', 'summary', 'latest']).stdout;
    expect(summaryMd).toContain('e2e-smoke');
    const ciYaml = cli(['ci', 'workflow']).stdout;
    expect(ciYaml).toContain('permissions:');
    expect(ciYaml).toContain('contents: read');
  }, 40_000);

  it('exits with code 2 when load thresholds fail', () => {
    const scPath = join(ws, 'fail-threshold.yaml');
    writeFileSync(
      scPath,
      YAML.stringify({
        name: 'fail-threshold',
        target: serverBaseUrl,
        mode: 'smoke',
        scenario: { duration: '2s', users: { start: 1, target: 2, ramp_up: '0.5s' } },
        requests: [
          { name: 'boom', method: 'GET', path: '/error', assertions: [{ type: 'status', expected: 200 }] },
        ],
        thresholds: { http_req_failed: '0%' },
      }),
    );
    const res = cli([
      '--workspace',
      ws,
      '--json',
      'run',
      scPath,
      '--yes-authorized',
      '--allow-private',
      '--format',
      'json',
    ]);
    expect(res.code).toBe(2);
    const summary = parseJson<{ status: string }>(res.stdout);
    expect(summary.status).toBe('threshold_failed');
  }, 30_000);

  it('supports cross-process emergency stop (exit code 4) and SIGINT graceful interruption (exit code 130)', async () => {
    const scPath = join(ws, 'long-run.yaml');
    writeFileSync(
      scPath,
      YAML.stringify({
        name: 'long-run',
        target: serverBaseUrl,
        mode: 'soak',
        scenario: { duration: '30s', users: { start: 2, target: 4, ramp_up: '1s' } },
        requests: [{ name: 'slow', method: 'GET', path: '/slow?ms=50' }],
        thresholds: { http_req_failed: '99%' },
      }),
    );

    // 1. Cross-process `stresslab stop`
    const p1 = spawn(
      process.execPath,
      [
        CLI,
        '--workspace',
        ws,
        '--json',
        'run',
        scPath,
        '--yes-authorized',
        '--allow-private',
        '--format',
        'json',
        '--quiet-run',
      ],
      { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out1 = '';
    p1.stdout.on('data', (c: Buffer) => {
      out1 += c.toString();
    });
    await new Promise((r) => setTimeout(r, 1200));
    expect(cli(['--workspace', ws, 'stop']).code).toBe(0);
    const code1 = await new Promise<number>((resolveP, rejectP) => {
      const t = setTimeout(() => rejectP(new Error('emergency stop timed out')), 10_000);
      p1.on('exit', (code) => {
        clearTimeout(t);
        resolveP(code ?? -1);
      });
    });
    expect(code1).toBe(4);
    expect(parseJson<{ status: string }>(out1).status).toBe('emergency_stopped');

    // 2. Direct SIGINT to running load generator process
    const p2 = spawn(
      process.execPath,
      [
        CLI,
        '--workspace',
        ws,
        '--json',
        'run',
        scPath,
        '--yes-authorized',
        '--allow-private',
        '--format',
        'json',
        '--quiet-run',
      ],
      { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out2 = '';
    p2.stdout.on('data', (c: Buffer) => {
      out2 += c.toString();
    });
    await new Promise((r) => setTimeout(r, 1200));
    p2.kill('SIGINT');
    const code2 = await new Promise<number>((resolveP, rejectP) => {
      const t = setTimeout(() => {
        p2.kill('SIGKILL');
        rejectP(new Error('SIGINT drain timed out'));
      }, 12_000);
      p2.on('exit', (code) => {
        clearTimeout(t);
        resolveP(code ?? -1);
      });
    });
    expect(code2).toBe(130);
    expect(parseJson<{ status: string }>(out2).status).toBe('interrupted');
  }, 35_000);
});
