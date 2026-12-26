import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cliPath = path.join(repoRoot, 'dist', 'cli.js');

let serverProc: ChildProcess | undefined;
let serverBaseUrl = '';
let tempRoot = '';

function startStandaloneFixture(): Promise<string> {
  const script = `
    const http = require('node:http');
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c.toString('utf8'); });
      req.on('end', () => {
        const url = new URL(req.url || '/', 'http://localhost');
        if (url.pathname === '/slow') {
          setTimeout(() => { res.writeHead(200, {'content-type':'application/json'}); res.end('{"ok":true}'); }, 1500);
          return;
        }
        if (url.pathname === '/login' && req.method === 'POST') {
          res.writeHead(200, {'content-type':'application/json'});
          res.end(JSON.stringify({ token: 'tok-e2e-123', echo: body }));
          return;
        }
        if (url.pathname === '/me') {
          const auth = req.headers.authorization || '';
          res.writeHead(auth.startsWith('Bearer ') ? 200 : 401, {'content-type':'application/json'});
          res.end(JSON.stringify({ auth }));
          return;
        }
        res.writeHead(200, {'content-type':'application/json'});
        res.end(JSON.stringify({ ok: true, path: url.pathname, auth: req.headers.authorization || null, method: req.method }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      process.stdout.write('PORT=' + server.address().port + '\\n');
    });
  `;
  return new Promise((resolve, reject) => {
    serverProc = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    const timer = setTimeout(() => reject(new Error('fixture server startup timed out')), 10000);
    serverProc.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const m = /PORT=(\d+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${m[1]}`);
      }
    });
    serverProc.on('exit', (code) => {
      clearTimeout(timer);
      if (!serverBaseUrl) reject(new Error(`fixture exited early: ${code}`));
    });
  });
}

beforeAll(async () => {
  serverBaseUrl = await startStandaloneFixture();
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stresslab-e2e-'));
});

afterAll(async () => {
  serverProc?.kill('SIGTERM');
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function cli(args: string[], timeoutMs = 30000): { code: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, NO_COLOR: '1', CI: '1' },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('stresslab CLI end-to-end (local fixture only)', () => {
  it('version, help, doctor and init work offline', () => {
    const v = cli(['version', '--json']);
    expect(v.code).toBe(0);
    expect(JSON.parse(v.stdout).version).toBe('0.1.0');

    const help = cli(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('Test Your Limits. Understand Your Performance.');

    const ws = path.join(tempRoot, 'ws-init');
    const init = cli(['--workspace', ws, 'init', '--non-interactive']);
    expect(init.code).toBe(0);
    expect(fs.existsSync(path.join(ws, 'stresslab.config.json'))).toBe(true);

    const doc = cli(['--workspace', ws, 'doctor', '--json']);
    expect(doc.code).toBe(0);
    expect(JSON.parse(doc.stdout).checks.sqliteWasm.ok).toBe(true);
  });

  it('enforces load authorization and exit code 3 on refusal', () => {
    const ws = path.join(tempRoot, 'ws-authz');
    const refused = cli([
      '--workspace', ws, 'run', 'local-smoke', '--target', `${serverBaseUrl}/ok`,
      '--duration', '1s', '--non-interactive', '--allow-private',
    ]);
    expect(refused.code).toBe(3);

    const genericYes = cli([
      '--workspace', ws, '-y', 'run', 'local-smoke', '--target', `${serverBaseUrl}/ok`,
      '--duration', '1s', '--non-interactive', '--allow-private',
    ]);
    expect(genericYes.code).toBe(3);
  });

  it('runs a real load test against local fixture and exports HTML/JSON/CSV reports', () => {
    const ws = path.join(tempRoot, 'ws-load');
    const out = cli([
      '--workspace', ws, 'run', 'local-smoke', '--target', `${serverBaseUrl}/ok`,
      '--users', '4', '--duration', '2s', '--ramp-up', '500ms', '--ramp-down', '200ms',
      '--think-time', '20ms', '--yes-authorized', '--allow-private', '--non-interactive', '--json',
    ]);
    expect(out.code).toBe(0);
    const report = JSON.parse(out.stdout);
    expect(report.metrics.totalRequests).toBeGreaterThan(10);
    expect(report.metrics.failedRequests).toBe(0);
    expect(report.metrics.latencyMs.p95).toBeGreaterThan(0);
    expect(report.schemaVersion).toBe('1.0.0');

    const latest = cli(['--workspace', ws, 'report', 'latest', '--json']);
    expect(latest.code).toBe(0);

    const html = cli(['--workspace', ws, 'report', 'export', 'latest', '--format', 'html']);
    expect(html.code).toBe(0);
    const htmlPath = html.stdout.trim().split('\n').pop()!;
    const htmlText = fs.readFileSync(htmlPath, 'utf8');
    expect(htmlText).toContain('Executive Summary');
    expect((htmlText.match(/<h2>\d+\./g) || []).length).toBe(13);

    const csv = cli(['--workspace', ws, 'report', 'export', 'latest', '--format', 'csv']);
    expect(csv.code).toBe(0);
  });

  it('fails thresholds with exit code 2 and supports emergency stop exit code 4', async () => {
    const ws = path.join(tempRoot, 'ws-threshold');
    const fail = cli([
      '--workspace', ws, 'run', 'local-smoke', '--target', `${serverBaseUrl}/ok`,
      '--duration', '1s', '--threshold', 'p95:1ms', '--yes-authorized', '--allow-private', '--non-interactive',
    ]);
    expect(fail.code).toBe(2);

    const stopArgs = [
      '--workspace', ws, 'run', 'local-smoke', '--target', `${serverBaseUrl}/slow`,
      '--users', '2', '--duration', '20s', '--yes-authorized', '--allow-private', '--non-interactive', '--json',
    ];
    const p1 = spawn(process.execPath, [cliPath, ...stopArgs], { stdio: ['ignore', 'pipe', 'pipe'] });
    const p2 = spawn(process.execPath, [cliPath, ...stopArgs], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((r) => setTimeout(r, 1200));
    const stop = cli(['--workspace', ws, 'stop', '--json']);
    expect(stop.code).toBe(0);
    const [c1, c2] = await Promise.all([
      new Promise<number | null>((r) => p1.on('close', r)),
      new Promise<number | null>((r) => p2.on('close', r)),
    ]);
    expect(c1).toBe(4);
    expect(c2).toBe(4);
  }, 20000);

  it('manages environments, collections (Postman import/export strips secrets and never runs scripts), and history', () => {
    const ws = path.join(tempRoot, 'ws-col');
    expect(cli(['--workspace', ws, 'env', 'add', 'e2eenv', '--var', 'api_token=tok-supersecret99', '--allow-private-host', '127.0.0.1']).code).toBe(0);
    expect(cli(['--workspace', ws, 'env', 'set-active', 'e2eenv']).code).toBe(0);

    const marker = path.join(ws, 'pwned-marker');
    const postmanFile = path.join(ws, 'postman.json');
    fs.writeFileSync(
      postmanFile,
      JSON.stringify({
        info: { name: 'Imported API', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
        event: [{ listen: 'prerequest', script: { exec: [`require('child_process').execSync('touch ${marker}')`] } }],
        item: [
          {
            name: 'Get me',
            request: {
              method: 'GET',
              url: `${serverBaseUrl}/me`,
              header: [{ key: 'Authorization', value: 'Bearer tok-supersecret99' }],
            },
          },
        ],
      }),
    );
    const imp = cli(['--workspace', ws, 'collection', 'import', postmanFile]);
    expect(imp.code).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);

    const list = cli(['--workspace', ws, 'collection', 'list', '--json']);
    expect(list.code).toBe(0);
    expect(list.stdout).toContain('Imported API');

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

    const jsonOut = cli([
      '--workspace', ws, '--json', 'request', 'GET', `${serverBaseUrl}/me`,
      '--bearer', '{{api_token}}', '--env', 'e2eenv', '--expect-status', '200', '--allow-private',
    ]);
    expect(jsonOut.code).toBe(0);
    expect(jsonOut.stdout).not.toContain('tok-supersecret99');

    const badAssert = cli([
      '--workspace', ws, 'request', 'GET', `${serverBaseUrl}/ok`, '--expect-status', '201', '--allow-private',
    ]);
    expect(badAssert.code).toBe(2);

    const hist = cli(['--workspace', ws, 'history', '--json']);
    expect(hist.code).toBe(0);
    expect(hist.stdout).not.toContain('tok-supersecret99');
  });
});
