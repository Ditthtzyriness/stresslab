import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../src/storage/database.js';
import {
  SqliteCollectionRepository,
  SqliteEnvironmentRepository,
  SqliteHttpHistoryRepository,
  SqliteRunRepository,
} from '../../src/storage/repositories.js';
import { CollectionService } from '../../src/application/collection-service.js';
import { EnvironmentService } from '../../src/application/environment-service.js';

describe('SQLite persistence, migrations, and repositories', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stresslab-db-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('persists to disk atomically and reloads data in a fresh connection', async () => {
    const dbPath = join(dir, 'nested', 'stresslab.db');
    const db1 = await SqliteDatabase.open(dbPath);
    const envRepo = new SqliteEnvironmentRepository(db1);
    envRepo.upsert('staging', {
      token: { value: 'secret-value-123', secret: true },
      url: { value: 'https://example.com', secret: false },
    });
    const colRepo = new SqliteCollectionRepository(db1);
    colRepo.create('My API', 'Test collection', [
      {
        id: 'f1',
        name: 'Auth',
        kind: 'folder',
        children: [
          {
            id: 'r1',
            name: 'Login',
            kind: 'request',
            request: { method: 'POST', url: 'https://example.com/login' },
          },
        ],
      },
    ]);
    db1.close();

    const db2 = await SqliteDatabase.open(dbPath);
    expect(new SqliteEnvironmentRepository(db2).get('staging')!.variables['token'].secret).toBe(true);
    const col = new SqliteCollectionRepository(db2).get('My API')!;
    expect(col.items[0].kind).toBe('folder');
    expect(col.items[0].children![0].name).toBe('Login');
    db2.close();
  });

  it('prunes run and history storage to configured retention bounds', async () => {
    const db = await SqliteDatabase.open(':memory:');
    const hist = new SqliteHttpHistoryRepository(db);
    for (let i = 0; i < 120; i++) {
      hist.add(
        {
          method: 'GET',
          url: `https://example.com/${i}`,
          status: 200,
          durationMs: 5,
          ok: true,
          errorKind: null,
          requestPreview: {},
          responsePreview: {},
        },
        100,
      );
    }
    expect(hist.list(500)).toHaveLength(100);

    const runs = new SqliteRunRepository(db);
    const fakeReport = (id: string) =>
      ({
        id,
        schemaVersion: 1,
        scenarioName: 's',
        mode: 'smoke',
        target: 'http://example.com',
        targetHost: 'example.com',
        status: 'completed',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        durationMs: 100,
        schedulingModel: 'closed-virtual-users',
        configuration: {},
        generator: {},
        thresholds: [],
        warnings: [],
        metrics: { totalRequests: 1, successRequests: 1, failedRequests: 0, latencyMs: { p95: 1 }, rps: 10 },
      }) as never;
    for (let i = 0; i < 25; i++) runs.saveReport(fakeReport(`run-${i}`), 20);
    expect(runs.list(50)).toHaveLength(20);
    expect(runs.getReport('run-24')!.id).toBe('run-24');
    expect(runs.getReport('latest')!.id).toBe('run-24');
    db.close();
  });
});

describe('Postman import and export safety', () => {
  it('imports nested Postman v2.1 folders, auth, and bodies while ignoring scripts and local files', async () => {
    const db = await SqliteDatabase.open(':memory:');
    const envService = new EnvironmentService(new SqliteEnvironmentRepository(db));
    const service = new CollectionService(new SqliteCollectionRepository(db), envService);

    let scriptExecuted = false;
    (globalThis as Record<string, unknown>).__evil_postman_script = () => {
      scriptExecuted = true;
    };

    const raw = {
      info: {
        name: 'Imported API',
        schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
        description: 'Demo',
      },
      variable: [{ key: 'base', value: 'https://example.com' }],
      item: [
        {
          name: 'Auth Folder',
          item: [
            {
              name: 'Login',
              event: [{ listen: 'test', script: { exec: ['globalThis.__evil_postman_script()'] } }],
              request: {
                method: 'POST',
                url: {
                  raw: 'https://example.com/api/login',
                  host: ['example', 'com'],
                  path: ['api', 'login'],
                },
                auth: { type: 'bearer', bearer: [{ key: 'token', value: 'super-secret-bearer-token-999' }] },
                header: [
                  { key: 'Content-Type', value: 'application/json' },
                  { key: 'X-Disabled', value: 'no', disabled: true },
                ],
                body: { mode: 'raw', raw: '{"user":"alice"}', options: { raw: { language: 'json' } } },
              },
            },
          ],
        },
        {
          name: 'Upload',
          request: {
            method: 'POST',
            url: 'https://example.com/upload',
            body: {
              mode: 'formdata',
              formdata: [
                { key: 'note', value: 'hi', type: 'text' },
                { key: 'file', src: '/etc/passwd', type: 'file' },
              ],
            },
          },
        },
      ],
    };

    const result = service.importPostman(raw);
    expect(scriptExecuted).toBe(false);
    expect(result.warnings.join(' ')).toMatch(/never executes imported scripts/i);
    expect(result.warnings.join(' ')).toMatch(/skipped 1 local file upload field/i);
    expect(result.importedEnvironmentName).toBe('Imported API');
    expect(service.get('Imported API').items).toHaveLength(2);
    expect(service.get('Imported API').items[0].children![0].request!.body).toEqual({
      kind: 'json',
      data: { user: 'alice' },
    });
    expect(service.get('Imported API').items[0].children![0].request!.headers).not.toHaveProperty(
      'X-Disabled',
    );

    const exportedSafe = service.exportPostman('Imported API', false) as {
      item: Array<{ item?: Array<{ request: { auth?: { bearer?: Array<{ value: string }> } } }> }>;
    };
    expect(JSON.stringify(exportedSafe)).not.toContain('super-secret-bearer-token-999');
    expect(exportedSafe.item[0].item![0].request.auth?.bearer?.[0]?.value).toBe('');

    const exportedWithSecrets = service.exportPostman('Imported API', true);
    expect(JSON.stringify(exportedWithSecrets)).toContain('super-secret-bearer-token-999');
    db.close();
  });
});
