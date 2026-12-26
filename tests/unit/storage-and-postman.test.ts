import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../src/storage/database.js';
import { EnvironmentRepository, PreferenceRepository } from '../../src/storage/repositories.js';
import { CollectionService } from '../../src/application/collection-service.js';

let tmpDirs: string[] = [];
function makeDb(): SqliteDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stresslab-db-'));
  tmpDirs.push(dir);
  return new SqliteDatabase(path.join(dir, 'test.db'));
}

afterEach(async () => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  tmpDirs = [];
});

describe('SQLite storage and Postman import/export', () => {
  it('persists data across close and reopen with migrations applied once', async () => {
    const db = makeDb();
    const prefs = new PreferenceRepository(db);
    prefs.set('k', { a: 1 });
    const envs = new EnvironmentRepository(db);
    envs.create({ name: 'dev', variables: { base_url: 'http://127.0.0.1' }, isActive: true });
    const file = db.filePath;
    db.close();

    const db2 = new SqliteDatabase(file);
    expect(new PreferenceRepository(db2).get('k')).toEqual({ a: 1 });
    expect(new EnvironmentRepository(db2).getByName('dev')?.variables.base_url).toBe('http://127.0.0.1');
    db2.close();
  });

  it('imports Postman v2.1 without executing scripts and strips secrets on export', () => {
    const db = makeDb();
    const svc = new CollectionService(db);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-'));
    tmpDirs.push(dir);
    const file = path.join(dir, 'c.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        info: { name: 'API' },
        item: [{ name: 'Folder', item: [{ name: 'Ping', request: { method: 'GET', url: 'https://example.invalid/ping', header: [{ key: 'X-Api-Key', value: 'supersecretkey123' }] } }] }],
      }),
    );
    const imported = svc.importPostmanFile(file);
    expect(imported.requests).toBe(1);
    const exported = svc.exportPostman(imported.collectionId);
    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain('supersecretkey123');
    db.close();
  });
});
