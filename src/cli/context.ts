import { join } from 'node:path';
import { AppError } from '../core/errors.js';
import { ensureDir } from '../core/fs-utils.js';
import { loadConfigFile, parseConfig, resolveStorageDir, type AppConfig } from '../config/schema.js';
import { SqliteDatabase } from '../storage/database.js';
import {
  SqliteCollectionRepository,
  SqliteEnvironmentRepository,
  SqliteHttpHistoryRepository,
  SqliteRunRepository,
  SqliteScenarioRepository,
} from '../storage/repositories.js';
import { EnvironmentService } from '../application/environment-service.js';
import { CollectionService } from '../application/collection-service.js';
import { HttpClient } from '../http/client.js';
import { RequestService } from '../application/request-service.js';
import { ReportService } from '../reporting/service.js';
import { Output } from './output/formatter.js';

export interface CliGlobalOptions {
  workspace: string;
  json: boolean;
  quiet: boolean;
  nonInteractive: boolean;
  yes: boolean;
  noColor: boolean;
  color: boolean;
}

export class CliContext {
  readonly rootDir: string;
  readonly config: AppConfig;
  readonly storageDir: string;
  readonly reportsDir: string;
  readonly out: Output;
  readonly globalOpts: CliGlobalOptions;
  readonly envService: EnvironmentService;
  readonly collectionService: CollectionService;
  readonly reportService: ReportService;

  private dbPromise: Promise<SqliteDatabase> | null = null;
  private dbInstance: SqliteDatabase | null = null;
  private runRepoInstance: SqliteRunRepository | null = null;
  private readonly clients = new Set<HttpClient>();

  constructor(workspaceOverride?: string, rawOpts: Record<string, unknown> = {}) {
    this.rootDir = workspaceOverride ?? process.cwd();
    const loaded = loadConfigFile(this.rootDir);
    this.config = applyEnvConfigOverrides(loaded.config);
    this.storageDir = resolveStorageDir(this.rootDir, this.config);
    this.reportsDir = join(this.storageDir, 'reports');
    this.globalOpts = {
      workspace: this.rootDir,
      json: Boolean(rawOpts['json']),
      quiet: Boolean(rawOpts['quiet']),
      nonInteractive: Boolean(rawOpts['nonInteractive']) || !process.stdin.isTTY,
      yes: Boolean(rawOpts['yes'] ?? rawOpts['yesAuthorized']),
      noColor: Boolean(rawOpts['color'] === false),
      color: rawOpts['color'] !== false,
    };
    this.out = new Output({
      json: this.globalOpts.json,
      quiet: this.globalOpts.quiet,
      color: !this.globalOpts.noColor,
    });

    this.envService = new EnvironmentService({
      list: () => this.getEnvRepo().list(),
      get: (name) => this.getEnvRepo().get(name),
      upsert: (name, vars) => this.getEnvRepo().upsert(name, vars),
      delete: (name) => this.getEnvRepo().delete(name),
    });
    this.collectionService = new CollectionService(
      {
        list: () => this.getCollectionRepo().list(),
        get: (name) => this.getCollectionRepo().get(name),
        create: (name, desc, items) => this.getCollectionRepo().create(name, desc, items),
        save: (d) => this.getCollectionRepo().save(d),
        delete: (name) => this.getCollectionRepo().delete(name),
      },
      this.envService,
    );
    this.reportService = new ReportService(
      {
        saveReport: (r, m) => this.runRepo.saveReport(r, m),
        getReport: (id) => this.runRepo.getReport(id),
        list: (l) => this.runRepo.list(l),
        prune: (m) => this.runRepo.prune(m),
      },
      this.reportsDir,
    );
  }

  private envRepoRef: SqliteEnvironmentRepository | null = null;
  private colRepoRef: SqliteCollectionRepository | null = null;

  private get envRepo(): SqliteEnvironmentRepository {
    if (!this.envRepoRef) throw new AppError('INTERNAL_ERROR', 'Call CliContext.init() first.');
    return this.envRepoRef;
  }

  private get colRepo(): SqliteCollectionRepository {
    if (!this.colRepoRef) throw new AppError('INTERNAL_ERROR', 'Call CliContext.init() first.');
    return this.colRepoRef;
  }

  private getEnvRepo(): SqliteEnvironmentRepository {
    return this.envRepo;
  }
  private getCollectionRepo(): SqliteCollectionRepository {
    return this.colRepo;
  }

  async init(): Promise<void> {
    ensureDir(this.storageDir);
    const db = await this.getDb();
    this.envRepoRef = new SqliteEnvironmentRepository(db);
    this.colRepoRef = new SqliteCollectionRepository(db);
    this.runRepoInstance = new SqliteRunRepository(db);
  }

  async getDb(): Promise<SqliteDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = SqliteDatabase.open(join(this.storageDir, 'stresslab.db')).then((db) => {
        this.dbInstance = db;
        return db;
      });
    }
    return this.dbPromise;
  }

  get scenarioRepo(): SqliteScenarioRepository {
    this.assertInitialized();
    return new SqliteScenarioRepository(this.dbInstance!);
  }

  get runRepo(): SqliteRunRepository {
    if (!this.runRepoInstance) throw new AppError('INTERNAL_ERROR', 'Database not initialized.');
    return this.runRepoInstance;
  }

  get historyRepo(): SqliteHttpHistoryRepository {
    this.assertInitialized();
    return new SqliteHttpHistoryRepository(this.dbInstance!);
  }

  createHttpClient(allowPrivateOverride = false, maxConnections = 64): HttpClient {
    const client = new HttpClient({
      allowPrivate: allowPrivateOverride || this.config.safety.allow_private_targets,
      maxTimeoutMs: this.config.http.timeout_ms,
      maxResponseBytes: this.config.http.max_response_bytes,
      maxRedirects: this.config.http.max_redirects,
      keepAlive: this.config.http.keep_alive,
      maxKeepAliveConnections: maxConnections,
    });
    this.clients.add(client);
    return client;
  }

  createRequestService(allowPrivateOverride = false): RequestService {
    return new RequestService(
      this.createHttpClient(allowPrivateOverride),
      {
        add: (row, max) => this.historyRepo.add(row, max),
        list: (l, f) => this.historyRepo.list(l, f),
        clear: () => this.historyRepo.clear(),
      },
      this.envService,
      this.config.storage.max_history_entries,
    );
  }

  get emergencyStopFile(): string {
    return join(this.storageDir, 'emergency-stop.flag');
  }

  flush(): void {
    if (this.dbInstance) this.dbInstance.persist();
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.clients].map((c) => c.close()));
    this.clients.clear();
    if (this.dbInstance) this.dbInstance.close();
  }

  private assertInitialized(): void {
    if (!this.dbInstance)
      throw new AppError('INTERNAL_ERROR', 'CliContext.init() must be called before database access.');
  }
}

export async function makeContext(
  workspaceOverride?: string,
  rawOpts: Record<string, unknown> = {},
): Promise<CliContext> {
  const ctx = new CliContext(workspaceOverride, rawOpts);
  await ctx.init();
  return ctx;
}

function applyEnvConfigOverrides(config: AppConfig): AppConfig {
  const copy: AppConfig = structuredClone(config);
  if (process.env['STRESSLAB_ALLOW_PRIVATE'] === 'true') copy.safety.allow_private_targets = true;
  const timeoutEnv = process.env['STRESSLAB_TIMEOUT_MS'];
  if (timeoutEnv && Number(timeoutEnv) > 0) copy.http.timeout_ms = Number(timeoutEnv);
  const storageEnv = process.env['STRESSLAB_STORAGE_DIR'];
  if (storageEnv) copy.storage.directory = storageEnv;
  return parseConfig(copy);
}
