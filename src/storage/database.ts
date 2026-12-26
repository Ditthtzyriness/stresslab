import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import initSqlJs, { type BindParams, type Database, type SqlJsStatic } from 'sql.js';
import { AppError } from '../core/errors.js';
import { atomicWriteFileSync, ensureDir, fileExists } from '../core/fs-utils.js';
import { MIGRATIONS } from './migrations.js';

let cachedSqlJs: Promise<SqlJsStatic> | null = null;

function loadSqlJs(): Promise<SqlJsStatic> {
  if (!cachedSqlJs) {
    const require = createRequire(import.meta.url);
    const mainJsPath = require.resolve('sql.js');
    const wasmDir = dirname(mainJsPath);
    cachedSqlJs = initSqlJs({
      locateFile: (fileName: string) => join(wasmDir, fileName),
    }).catch((err: unknown) => {
      cachedSqlJs = null;
      throw new AppError(
        'STORAGE_ERROR',
        `Failed to initialize SQLite WASM engine (sql.js). Check disk/memory availability: ${(err as Error).message}`,
        { cause: err },
      );
    });
  }
  return cachedSqlJs;
}

export class SqliteDatabase {
  private dirty = false;
  private closed = false;

  private constructor(
    private readonly db: Database,
    readonly filePath: string,
  ) {}

  static async open(filePath: string): Promise<SqliteDatabase> {
    ensureDir(dirname(filePath));
    try {
      const SQL = await loadSqlJs();
      let instance: Database;
      if (filePath !== ':memory:' && fileExists(filePath)) {
        const bytes = new Uint8Array(readFileSync(filePath));
        instance = bytes.length > 0 ? new SQL.Database(bytes) : new SQL.Database();
      } else {
        instance = new SQL.Database();
      }
      instance.run('PRAGMA foreign_keys = ON;');
      const store = new SqliteDatabase(instance, filePath);
      store.migrate();
      store.persist();
      return store;
    } catch (err) {
      throw AppError.wrap(err, 'STORAGE_ERROR');
    }
  }

  static async inMemory(): Promise<SqliteDatabase> {
    return SqliteDatabase.open(':memory:');
  }

  private migrate(): void {
    const currentRow = this.queryOne<{ user_version: number }>('PRAGMA user_version');
    const currentVersion = Number(currentRow?.user_version ?? 0);
    for (const migration of MIGRATIONS) {
      if (migration.version <= currentVersion) continue;
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.run(migration.sql);
        this.db.run(`PRAGMA user_version = ${migration.version};`);
        this.db.exec('COMMIT;');
        this.dirty = true;
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new AppError(
          'STORAGE_ERROR',
          `Database migration v${migration.version} failed: ${(err as Error).message}`,
          {
            cause: err,
          },
        );
      }
    }
  }

  run(sql: string, params: BindParams = []): { changes: number } {
    this.assertOpen();
    try {
      this.db.run(sql, params);
      this.dirty = true;
      return { changes: this.db.getRowsModified() };
    } catch (err) {
      throw new AppError('STORAGE_ERROR', `SQLite write failed: ${(err as Error).message}`, { cause: err });
    }
  }

  queryAll<T extends Record<string, unknown>>(sql: string, params: BindParams = []): T[] {
    this.assertOpen();
    const stmt = this.db.prepare(sql);
    try {
      if (params && (Array.isArray(params) ? params.length > 0 : Object.keys(params).length > 0)) {
        stmt.bind(params);
      }
      const rows: T[] = [];
      while (stmt.step()) {
        rows.push(stmt.getAsObject() as T);
      }
      return rows;
    } finally {
      stmt.free();
    }
  }

  queryOne<T extends Record<string, unknown>>(sql: string, params: BindParams = []): T | null {
    const rows = this.queryAll<T>(sql, params);
    return rows.length > 0 ? rows[0] : null;
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const out = fn();
      this.db.exec('COMMIT;');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  persist(): void {
    this.assertOpen();
    if (this.filePath === ':memory:' || !this.dirty) return;
    const bytes = this.db.export();
    atomicWriteFileSync(this.filePath, bytes);
    this.dirty = false;
  }

  close(): void {
    if (this.closed) return;
    try {
      this.persist();
    } finally {
      this.db.close();
      this.closed = true;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new AppError('STORAGE_ERROR', 'Database has already been closed.');
  }
}
