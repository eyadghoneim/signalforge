// PostgreSQL persistence for deployments with an external database (Supabase/Neon/etc.).
// The synchronous application API is preserved: writes are queued in order while the
// in-memory cache serves reads. JSON files are imported once when the DB is first used.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Pool } from 'pg';
import type { BotConfig, LearningLesson, SignalOutcomes, StoredSignal } from '../shared/types';
import type { PaperAccount } from './paperTrading';

const DATA_DIR = path.join(process.cwd(), 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const SIGNALS_FILE = path.join(DATA_DIR, 'signals.json');
const LOGS_FILE = path.join(DATA_DIR, 'logs.json');
const LEARNING_FILE = path.join(DATA_DIR, 'learning.json');
const LESSONS_FILE = path.join(DATA_DIR, 'lessons.json');
const PAPER_FILE = path.join(DATA_DIR, 'paper.json');

export interface DurableLog {
  level: 'INFO' | 'WARN' | 'ERROR';
  message: string;
  at: number;
}

export interface DurableStore {
  loadConfig(fallback: BotConfig): BotConfig;
  saveConfig(config: BotConfig): void;
  appendSignal(signal: StoredSignal): void;
  listSignals(limit: number): StoredSignal[];
  getLastSignalForAsset(asset: string): StoredSignal | null;
  updateSignalOutcomes(id: string, outcomes: SignalOutcomes): boolean;
  markSignalProtectionExpired(id: string): boolean;
  markTelegramSent(id: string, sent: boolean): void;
  appendLog(level: DurableLog['level'], message: string): void;
  listLogs(limit: number): DurableLog[];
  loadTagBias(): Record<string, number>;
  saveTagBias(biases: Record<string, number>): void;
  appendLesson(lesson: LearningLesson): void;
  listLessons(limit: number): LearningLesson[];
  loadPaperAccount<T extends PaperAccount>(fallback: T): T;
  savePaperAccount(account: PaperAccount): void;
  flush(): Promise<void>;
  close(): Promise<void>;
  getLastError?(): string | null;
  /** Real round-trip to the database (SELECT 1); false when unreachable. */
  ping?(): Promise<boolean>;
}

type StateKey = 'config' | 'learning' | 'paper';
type JsonRecord = Record<string, unknown>;

type StateRow = { key: StateKey; payload: JsonRecord };
type SignalRow = { id: string; payload: StoredSignal; generated_at: number };
type LogRow = { id: string; payload: DurableLog; at: number };
type LessonRow = { id: string; payload: LearningLesson; at: number };

function readJson<T>(file: string, fallback: T): T {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf-8')) as T;
  } catch {
    // A bad local file must not prevent the durable store from starting.
  }
  return fallback;
}

function jsonId(prefix: string, value: unknown): string {
  return `${prefix}_${crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

function asObject(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : null;
}

/**
 * Reads a PostgreSQL CA certificate chain from the environment.
 * PGSSL_CA accepts the PEM inline (\n escapes allowed); PGSSL_CA_FILE points to a file.
 */
function readPgCaCert(): string | null {
  const inline = String(process.env.PGSSL_CA || '').trim();
  if (inline) return inline.replace(/\\n/g, '\n');
  const caFile = String(process.env.PGSSL_CA_FILE || '').trim();
  if (caFile) {
    try {
      return fs.readFileSync(caFile, 'utf-8');
    } catch {
      console.warn(`[durable] PGSSL_CA_FILE is set but unreadable: ${caFile}`);
    }
  }
  return null;
}

/**
 * Supabase Root 2021 CA (public certificate, valid to 2031-04-26). Node does not trust it by default,
 * and Supabase poolers present a chain that ends in it. Used only for Supabase hosts when no
 * PGSSL_CA / PGSSL_CA_FILE is supplied, so strict TLS works without extra setup.
 */
const SUPABASE_ROOT_CA = `-----BEGIN CERTIFICATE-----
MIIDxDCCAqygAwIBAgIUbLxMod62P2ktCiAkxnKJwtE9VPYwDQYJKoZIhvcNAQEL
BQAwazELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5l
dyBDYXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJh
c2UgUm9vdCAyMDIxIENBMB4XDTIxMDQyODEwNTY1M1oXDTMxMDQyNjEwNTY1M1ow
azELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5ldyBD
YXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJhc2Ug
Um9vdCAyMDIxIENBMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqQXW
QyHOB+qR2GJobCq/CBmQ40G0oDmCC3mzVnn8sv4XNeWtE5XcEL0uVih7Jo4Dkx1Q
DmGHBH1zDfgs2qXiLb6xpw/CKQPypZW1JssOTMIfQppNQ87K75Ya0p25Y3ePS2t2
GtvHxNjUV6kjOZjEn2yWEcBdpOVCUYBVFBNMB4YBHkNRDa/+S4uywAoaTWnCJLUi
cvTlHmMw6xSQQn1UfRQHk50DMCEJ7Cy1RxrZJrkXXRP3LqQL2ijJ6F4yMfh+Gyb4
O4XajoVj/+R4GwywKYrrS8PrSNtwxr5StlQO8zIQUSMiq26wM8mgELFlS/32Uclt
NaQ1xBRizkzpZct9DwIDAQABo2AwXjALBgNVHQ8EBAMCAQYwHQYDVR0OBBYEFKjX
uXY32CztkhImng4yJNUtaUYsMB8GA1UdIwQYMBaAFKjXuXY32CztkhImng4yJNUt
aUYsMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAB8spzNn+4VU
tVxbdMaX+39Z50sc7uATmus16jmmHjhIHz+l/9GlJ5KqAMOx26mPZgfzG7oneL2b
VW+WgYUkTT3XEPFWnTp2RJwQao8/tYPXWEJDc0WVQHrpmnWOFKU/d3MqBgBm5y+6
jB81TU/RG2rVerPDWP+1MMcNNy0491CTL5XQZ7JfDJJ9CCmXSdtTl4uUQnSuv/Qx
Cea13BX2ZgJc7Au30vihLhub52De4P/4gonKsNHYdbWjg7OWKwNv/zitGDVDB9Y2
CMTyZKG3XEu5Ghl1LEnI3QmEKsqaCLv12BnVjbkSeZsMnevJPs1Ye6TjjJwdik5P
o/bKiIz+Fq8=
-----END CERTIFICATE-----
`;

function isSupabaseHost(connectionString: string): boolean {
  const afterAt = connectionString.slice(connectionString.lastIndexOf('@') + 1);
  const host = afterAt.split(/[:/?]/)[0].toLowerCase();
  return host.endsWith('.supabase.com') || host.endsWith('.supabase.co');
}

/**
 * TLS policy for the managed Postgres connection.
 * Certificate validation is ON by default (rejectUnauthorized:true). If the provider's CA is
 * not in Node's trust store, supply it with PGSSL_CA / PGSSL_CA_FILE. As an explicit,
 * logged opt-out for providers whose CA you cannot supply, set PGSSL_STRICT=0.
 */
export function buildPgSslConfig(connectionString = ''): { rejectUnauthorized: boolean; ca?: string } {
  const ca = readPgCaCert() ?? (connectionString && isSupabaseHost(connectionString) ? SUPABASE_ROOT_CA : null);
  const raw = String(process.env.PGSSL_STRICT || '').trim().toLowerCase();
  const optOut = raw === '0' || raw === 'false';
  const rejectUnauthorized = !optOut;
  if (!rejectUnauthorized) {
    console.warn('[durablePersistence] PG SSL certificate validation DISABLED by PGSSL_STRICT=0 (rejectUnauthorized:false). Prefer setting PGSSL_CA.');
  }
  return ca ? { rejectUnauthorized, ca } : { rejectUnauthorized };
}

/**
 * Bound on queued (not yet started) writes. If the DB is unreachable, writes
 * would otherwise pile up in memory without limit. When the queue is full the
 * OLDEST queued write is dropped (the in-flight write is never dropped), so
 * the newest state (config/paper/biases) is always retained and persisted once
 * the DB recovers; dropped appends (logs/signals/lessons) are lost. Every drop
 * is counted, logged, and surfaced via lastPersistenceError (degraded mode).
 * The in-memory cache is unaffected either way.
 */
const MAX_PENDING_WRITES = 1000;

export class PostgresDurableStore implements DurableStore {
  private readonly pool: Pool;
  private config: BotConfig;
  private signals: StoredSignal[];
  private logs: DurableLog[];
  private biases: Record<string, number>;
  private lessons: LearningLesson[];
  private paper: PaperAccount | null;
  private writeQueue: Array<() => Promise<void>> = [];
  private draining = false;
  private drainPromise: Promise<void> | null = null;
  private droppedWrites = 0;
  // عدّاد رتيب لمعرّفات السجل: يبدأ من طابع زمني حتى لا يكرر نفس المتتالية بعد إعادة التشغيل.
  private logSeq: number = Date.now();

  private constructor(
    pool: Pool,
    config: BotConfig,
    signals: StoredSignal[],
    logs: DurableLog[],
    biases: Record<string, number>,
    lessons: LearningLesson[],
    paper: PaperAccount | null,
  ) {
    PostgresDurableStore.attachPoolErrorHandler(pool);
    this.pool = pool;
    this.config = config;
    this.signals = signals;
    this.logs = logs;
    this.biases = biases;
    this.lessons = lessons;
    this.paper = paper;
  }

  private static lastPersistenceError: string | null = null;
  private static poolsWithErrorHandler = new WeakSet<Pool>();

  /**
   * pg emits 'error' on the pool when an idle client connection drops; with no
   * listener that is an unhandled EventEmitter error and crashes the process.
   * Log it and mark persistence degraded instead — the pool replaces the dead
   * client on the next query. Attached once per pool, as soon as it exists.
   */
  private static attachPoolErrorHandler(pool: Pool): void {
    if (typeof pool.on !== 'function' || PostgresDurableStore.poolsWithErrorHandler.has(pool)) return;
    PostgresDurableStore.poolsWithErrorHandler.add(pool);
    pool.on('error', (error) => {
      const errMsg = error instanceof Error ? error.message : String(error);
      PostgresDurableStore.lastPersistenceError = errMsg;
      console.error(`Durable PostgreSQL pool error (idle connection dropped, process kept alive): ${errMsg}`);
    });
  }

  public static getLastPersistenceError(): string | null {
    return PostgresDurableStore.lastPersistenceError;
  }

  /** Test seam for exercising the ordered write/error state without a live database. */
  public static createForTest(pool: Pool, fallbackConfig: BotConfig): PostgresDurableStore {
    return new PostgresDurableStore(pool, fallbackConfig, [], [], {}, [], null);
  }

  static async create(fallbackConfig: BotConfig): Promise<PostgresDurableStore | null> {
    const connectionString = process.env.DATABASE_URL || process.env.SUPABASE_DB_URL || '';
    if (!connectionString.trim()) return null;

    const pool = new Pool({
      connectionString,
      max: Number(process.env.DATABASE_POOL_MAX) > 0 ? Number(process.env.DATABASE_POOL_MAX) : 4,
      connectionTimeoutMillis: 8_000,
      idleTimeoutMillis: 30_000,
      ssl: buildPgSslConfig(connectionString),
    });
    // Before any query: an idle-client drop during boot must not crash either.
    PostgresDurableStore.attachPoolErrorHandler(pool);

    try {
      await pool.query('SELECT 1');
      await PostgresDurableStore.createTables(pool);
      await PostgresDurableStore.migrateLocalFiles(pool, fallbackConfig);
      const state = await PostgresDurableStore.readState(pool);
      const signals = await PostgresDurableStore.readSignals(pool);
      const logs = await PostgresDurableStore.readLogs(pool);
      const lessons = await PostgresDurableStore.readLessons(pool);
      PostgresDurableStore.lastPersistenceError = null;
      return new PostgresDurableStore(
        pool,
        state.config ? ({ ...fallbackConfig, ...state.config } as BotConfig) : fallbackConfig,
        signals,
        logs,
        state.learning && asObject(state.learning.biases)
          ? (state.learning.biases as Record<string, number>)
          : {},
        lessons,
        state.paper ? (state.paper as unknown as PaperAccount) : null,
      );
    } catch (error) {
      await pool.end().catch(() => {});
      const errMsg = error instanceof Error ? error.message : String(error);
      PostgresDurableStore.lastPersistenceError = errMsg;
      console.error(`Durable PostgreSQL storage unavailable; falling back to local JSON (degraded mode): ${errMsg}`);
      return null;
    }
  }

  private static async createTables(pool: Pool): Promise<void> {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS signalforge_state (
        key TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        updated_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS signalforge_signals (
        id TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        generated_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS signalforge_signals_generated_at_idx
        ON signalforge_signals (generated_at DESC);
      CREATE TABLE IF NOT EXISTS signalforge_logs (
        id TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS signalforge_logs_at_idx
        ON signalforge_logs (at DESC);
      CREATE TABLE IF NOT EXISTS signalforge_lessons (
        id TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS signalforge_lessons_at_idx
        ON signalforge_lessons (at DESC);
    `);
  }

  private static async migrateLocalFiles(pool: Pool, fallbackConfig: BotConfig): Promise<void> {
    const localConfig = readJson<Partial<BotConfig>>(CONFIG_FILE, {});
    const localSignals = readJson<StoredSignal[]>(SIGNALS_FILE, []);
    const localLogs = readJson<DurableLog[]>(LOGS_FILE, []);
    const localLearning = readJson<{ biases?: Record<string, number> }>(LEARNING_FILE, {});
    const localLessons = readJson<LearningLesson[]>(LESSONS_FILE, []);
    const localPaper = readJson<PaperAccount | null>(PAPER_FILE, null);

    const stateResult = await pool.query<{ key: StateKey }>('SELECT key FROM signalforge_state');
    const stateKeys = new Set(stateResult.rows.map((row) => row.key));
    const now = Date.now();
    if (!stateKeys.has('config')) {
      const config = { ...fallbackConfig, ...localConfig };
      await pool.query(
        'INSERT INTO signalforge_state (key, payload, updated_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (key) DO NOTHING',
        ['config', JSON.stringify(config), now],
      );
    }
    if (!stateKeys.has('learning')) {
      await pool.query(
        'INSERT INTO signalforge_state (key, payload, updated_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (key) DO NOTHING',
        ['learning', JSON.stringify({ biases: localLearning.biases ?? {} }), now],
      );
    }
    if (!stateKeys.has('paper') && localPaper && typeof localPaper.cash === 'number') {
      await pool.query(
        'INSERT INTO signalforge_state (key, payload, updated_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (key) DO NOTHING',
        ['paper', JSON.stringify(localPaper), now],
      );
    }

    // Import local history in three batch queries (rather than one network round-trip
    // per row) without overwriting rows already stored remotely.
    const signalRows = localSignals
      .slice(-500)
      .filter((signal): signal is StoredSignal => Boolean(signal?.id))
      .map((signal) => ({ id: signal.id, payload: signal, generated_at: Number(signal.generatedAt) || now }));
    if (signalRows.length > 0) {
      await pool.query(
        `INSERT INTO signalforge_signals (id, payload, generated_at)
         SELECT id, payload, generated_at
         FROM jsonb_to_recordset($1::jsonb) AS r(id TEXT, payload JSONB, generated_at BIGINT)
         ON CONFLICT (id) DO NOTHING`,
        [JSON.stringify(signalRows)],
      );
    }
    const logRows = localLogs
      .slice(-1000)
      .filter((log): log is DurableLog => Boolean(log?.message))
      .map((log) => ({ id: jsonId('log', log), payload: log, at: Number(log.at) || now }));
    if (logRows.length > 0) {
      await pool.query(
        `INSERT INTO signalforge_logs (id, payload, at)
         SELECT id, payload, at
         FROM jsonb_to_recordset($1::jsonb) AS r(id TEXT, payload JSONB, at BIGINT)
         ON CONFLICT (id) DO NOTHING`,
        [JSON.stringify(logRows)],
      );
    }
    const lessonRows = localLessons
      .slice(-200)
      .filter((lesson): lesson is LearningLesson => Boolean(lesson?.tag))
      .map((lesson) => ({ id: jsonId('lesson', lesson), payload: lesson, at: Number(lesson.at) || now }));
    if (lessonRows.length > 0) {
      await pool.query(
        `INSERT INTO signalforge_lessons (id, payload, at)
         SELECT id, payload, at
         FROM jsonb_to_recordset($1::jsonb) AS r(id TEXT, payload JSONB, at BIGINT)
         ON CONFLICT (id) DO NOTHING`,
        [JSON.stringify(lessonRows)],
      );
    }
  }

  private static async readState(pool: Pool): Promise<Partial<Record<StateKey, JsonRecord>>> {
    const result = await pool.query<StateRow>('SELECT key, payload FROM signalforge_state');
    const state: Partial<Record<StateKey, JsonRecord>> = {};
    for (const row of result.rows) state[row.key] = row.payload;
    return state;
  }

  private static async readSignals(pool: Pool): Promise<StoredSignal[]> {
    // DESC + in-memory reverse: if the table transiently holds more than 500 rows
    // (async trim), we must load the NEWEST signals, not the oldest 500.
    const result = await pool.query<SignalRow>(
      'SELECT id, payload, generated_at FROM signalforge_signals ORDER BY generated_at DESC LIMIT 500',
    );
    return result.rows
      .map((row) => row.payload)
      .filter((signal): signal is StoredSignal => Boolean(signal?.id))
      .reverse();
  }

  private static async readLogs(pool: Pool): Promise<DurableLog[]> {
    const result = await pool.query<LogRow>('SELECT id, payload, at FROM signalforge_logs ORDER BY at DESC LIMIT 1000');
    return result.rows
      .map((row) => row.payload)
      .filter((log): log is DurableLog => Boolean(log?.message))
      .reverse();
  }

  private static async readLessons(pool: Pool): Promise<LearningLesson[]> {
    const result = await pool.query<LessonRow>('SELECT id, payload, at FROM signalforge_lessons ORDER BY at DESC LIMIT 200');
    return result.rows
      .map((row) => row.payload)
      .filter((lesson): lesson is LearningLesson => Boolean(lesson?.tag))
      .reverse();
  }

  private enqueue(task: () => Promise<void>): void {
    if (this.writeQueue.length >= MAX_PENDING_WRITES) {
      this.writeQueue.shift();
      this.droppedWrites += 1;
      const errMsg = `Durable storage write queue full (${MAX_PENDING_WRITES} pending); dropped oldest queued write (${this.droppedWrites} dropped total)`;
      PostgresDurableStore.lastPersistenceError = errMsg;
      console.error(errMsg);
    }
    this.writeQueue.push(task);
    this.startDrain();
  }

  private startDrain(): void {
    if (this.draining) return;
    this.draining = true;
    this.drainPromise = (async () => {
      try {
        while (this.writeQueue.length > 0) {
          const task = this.writeQueue.shift() as () => Promise<void>;
          try {
            await task();
            PostgresDurableStore.lastPersistenceError = null;
          } catch (error) {
            const errMsg = error instanceof Error ? error.message : String(error);
            PostgresDurableStore.lastPersistenceError = errMsg;
            console.error(`Durable storage write failed (degraded): ${errMsg}`);
          }
        }
      } finally {
        this.draining = false;
      }
    })();
  }

  loadConfig(fallback: BotConfig): BotConfig {
    return { ...fallback, ...this.config, gates: { ...fallback.gates, ...this.config.gates }, protection: { ...fallback.protection, ...this.config.protection } };
  }

  saveConfig(config: BotConfig): void {
    this.config = config;
    this.enqueue(async () => {
      await this.pool.query(
        'INSERT INTO signalforge_state (key, payload, updated_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at',
        ['config', JSON.stringify(config), Date.now()],
      );
    });
  }

  appendSignal(signal: StoredSignal): void {
    const existing = this.signals.findIndex((item) => item.id === signal.id);
    if (existing >= 0) this.signals[existing] = signal;
    else this.signals.push(signal);
    this.signals = this.signals.slice(-500);
    this.enqueue(async () => {
      await this.pool.query(
        'INSERT INTO signalforge_signals (id, payload, generated_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, generated_at = EXCLUDED.generated_at',
        [signal.id, JSON.stringify(signal), Number(signal.generatedAt) || Date.now()],
      );
      await this.pool.query(
        'DELETE FROM signalforge_signals WHERE id IN (SELECT id FROM signalforge_signals ORDER BY generated_at DESC OFFSET 500)',
      );
    });
  }

  listSignals(limit: number): StoredSignal[] {
    return this.signals.slice(-limit).reverse();
  }

  getLastSignalForAsset(asset: string): StoredSignal | null {
    for (let i = this.signals.length - 1; i >= 0; i--) {
      if (this.signals[i].asset === asset) return this.signals[i];
    }
    return null;
  }

  updateSignalOutcomes(id: string, outcomes: SignalOutcomes): boolean {
    const signal = this.signals.find((item) => item.id === id);
    if (!signal) return false;
    signal.outcomes = outcomes;
    this.enqueue(async () => {
      await this.pool.query(
        'UPDATE signalforge_signals SET payload = $2::jsonb WHERE id = $1',
        [id, JSON.stringify(signal)],
      );
    });
    return true;
  }

  markSignalProtectionExpired(id: string): boolean {
    const signal = this.signals.find((item) => item.id === id);
    if (!signal || signal.protectionExpired) return false;
    signal.protectionExpired = true;
    this.enqueue(async () => {
      await this.pool.query(
        'UPDATE signalforge_signals SET payload = $2::jsonb WHERE id = $1',
        [id, JSON.stringify(signal)],
      );
    });
    return true;
  }

  markTelegramSent(id: string, sent: boolean): void {
    const signal = this.signals.find((item) => item.id === id);
    if (!signal) return;
    signal.telegramSent = sent;
    this.enqueue(async () => {
      await this.pool.query(
        'UPDATE signalforge_signals SET payload = $2::jsonb WHERE id = $1',
        [id, JSON.stringify(signal)],
      );
    });
  }

  appendLog(level: DurableLog['level'], message: string): void {
    const log: DurableLog = { level, message: message.slice(0, 300), at: Date.now() };
    this.logs.push(log);
    this.logs = this.logs.slice(-1000);
    // المعرّف يحتاج عدّاداً رتيباً (وليس طول المصفوفة المثبتة عند ~1000) حتى لا
    // يتصادم سطران متطابقان داخل نفس المللي ثانية ويُسقط أحدهما بصمت (ON CONFLICT DO NOTHING).
    const id = jsonId('log', { ...log, sequence: this.logSeq++ });
    this.enqueue(async () => {
      await this.pool.query(
        'INSERT INTO signalforge_logs (id, payload, at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (id) DO NOTHING',
        [id, JSON.stringify(log), log.at],
      );
      await this.pool.query(
        'DELETE FROM signalforge_logs WHERE id IN (SELECT id FROM signalforge_logs ORDER BY at DESC OFFSET 1000)',
      );
    });
  }

  listLogs(limit: number): DurableLog[] {
    return this.logs.slice(-limit).reverse();
  }

  loadTagBias(): Record<string, number> {
    return { ...this.biases };
  }

  saveTagBias(biases: Record<string, number>): void {
    this.biases = { ...biases };
    this.enqueue(async () => {
      await this.pool.query(
        'INSERT INTO signalforge_state (key, payload, updated_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at',
        ['learning', JSON.stringify({ biases: this.biases }), Date.now()],
      );
    });
  }

  appendLesson(lesson: LearningLesson): void {
    this.lessons.push(lesson);
    this.lessons = this.lessons.slice(-200);
    const id = jsonId('lesson', lesson);
    this.enqueue(async () => {
      await this.pool.query(
        'INSERT INTO signalforge_lessons (id, payload, at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (id) DO NOTHING',
        [id, JSON.stringify(lesson), Number(lesson.at) || Date.now()],
      );
      await this.pool.query(
        'DELETE FROM signalforge_lessons WHERE id IN (SELECT id FROM signalforge_lessons ORDER BY at DESC OFFSET 200)',
      );
    });
  }

  listLessons(limit: number): LearningLesson[] {
    return this.lessons.slice(-limit).reverse();
  }

  loadPaperAccount<T extends PaperAccount>(fallback: T): T {
    return this.paper ? (this.paper as T) : fallback;
  }

  savePaperAccount(account: PaperAccount): void {
    this.paper = account;
    this.enqueue(async () => {
      await this.pool.query(
        'INSERT INTO signalforge_state (key, payload, updated_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at',
        ['paper', JSON.stringify(account), Date.now()],
      );
    });
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      // Reachable again: clear the degraded flag so a transient idle
      // disconnect does not latch. Only when no writes are still queued —
      // a pending write must prove itself before the error is cleared.
      if (this.writeQueue.length === 0) PostgresDurableStore.lastPersistenceError = null;
      return true;
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      PostgresDurableStore.lastPersistenceError = errMsg;
      console.error(`Durable storage ping failed (degraded): ${errMsg}`);
      return false;
    }
  }

  getLastError(): string | null {
    return PostgresDurableStore.getLastPersistenceError();
  }

  async flush(): Promise<void> {
    await this.drainPromise;
  }

  async close(): Promise<void> {
    await this.flush();
    await this.pool.end();
  }
}

export async function createDurableStore(fallbackConfig: BotConfig): Promise<DurableStore | null> {
  return PostgresDurableStore.create(fallbackConfig);
}
