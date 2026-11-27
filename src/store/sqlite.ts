import type BetterSqlite3 from 'better-sqlite3';
import { DuplicateTxError, NonceConflictError, VersionConflictError } from '../errors.js';
import { NONCE_HOLDING_STATES } from '../state-machine.js';
import type { Address, Hex, TxReceiptInfo, TxRecord, TxState } from '../types.js';
import type { TxChanges, TxFilter, TxStore } from './types.js';
import { applyChanges } from './types.js';

export interface SqliteTxStoreOptions {
  /** Table name; must be a plain SQL identifier. Defaults to `txflow_transactions`. */
  readonly table?: string;
}

interface Row {
  id: string;
  idempotency_key: string | null;
  chain_id: number;
  from_address: string;
  to_address: string | null;
  value: string;
  data: string;
  gas: string | null;
  max_fee_per_gas: string | null;
  max_priority_fee_per_gas: string | null;
  nonce: number | null;
  hash: string | null;
  raw_transaction: string | null;
  state: string;
  broadcast_attempts: number;
  receipt: string | null;
  confirmations: number;
  last_error: string | null;
  metadata: string;
  created_at: number;
  updated_at: number;
  version: number;
}

const COLUMNS = [
  'id',
  'idempotency_key',
  'chain_id',
  'from_address',
  'to_address',
  'value',
  'data',
  'gas',
  'max_fee_per_gas',
  'max_priority_fee_per_gas',
  'nonce',
  'hash',
  'raw_transaction',
  'state',
  'broadcast_attempts',
  'receipt',
  'confirmations',
  'last_error',
  'metadata',
  'created_at',
  'updated_at',
  'version',
] as const;

const bigintOrNull = (value: string | null): bigint | null =>
  value === null ? null : BigInt(value);
const stringOrNull = (value: bigint | null): string | null =>
  value === null ? null : value.toString();

function toRow(record: TxRecord): Row {
  return {
    id: record.id,
    idempotency_key: record.idempotencyKey,
    chain_id: record.chainId,
    from_address: record.from,
    to_address: record.to,
    value: record.value.toString(),
    data: record.data,
    gas: stringOrNull(record.gas),
    max_fee_per_gas: stringOrNull(record.maxFeePerGas),
    max_priority_fee_per_gas: stringOrNull(record.maxPriorityFeePerGas),
    nonce: record.nonce,
    hash: record.hash,
    raw_transaction: record.rawTransaction,
    state: record.state,
    broadcast_attempts: record.broadcastAttempts,
    receipt: record.receipt
      ? JSON.stringify({ ...record.receipt, gasUsed: record.receipt.gasUsed.toString() })
      : null,
    confirmations: record.confirmations,
    last_error: record.lastError,
    metadata: JSON.stringify(record.metadata),
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    version: record.version,
  };
}

function fromRow(row: Row): TxRecord {
  let receipt: TxReceiptInfo | null = null;
  if (row.receipt !== null) {
    const parsed = JSON.parse(row.receipt) as Omit<TxReceiptInfo, 'gasUsed'> & { gasUsed: string };
    receipt = { ...parsed, gasUsed: BigInt(parsed.gasUsed) };
  }
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    chainId: row.chain_id,
    from: row.from_address as Address,
    to: row.to_address as Address | null,
    value: BigInt(row.value),
    data: row.data as Hex,
    gas: bigintOrNull(row.gas),
    maxFeePerGas: bigintOrNull(row.max_fee_per_gas),
    maxPriorityFeePerGas: bigintOrNull(row.max_priority_fee_per_gas),
    nonce: row.nonce,
    hash: row.hash as Hex | null,
    rawTransaction: row.raw_transaction as Hex | null,
    state: row.state as TxState,
    broadcastAttempts: row.broadcast_attempts,
    receipt,
    confirmations: row.confirmations,
    lastError: row.last_error,
    metadata: JSON.parse(row.metadata) as Record<string, unknown>,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
}

/**
 * SQLite-backed store using `better-sqlite3`. Pass an open database; the table and indexes are
 * created on construction if missing. Use a file-backed database (ideally with
 * `db.pragma('journal_mode = WAL')`) for durability across restarts.
 */
export class SqliteTxStore implements TxStore {
  readonly #db: BetterSqlite3.Database;
  readonly #table: string;

  constructor(db: BetterSqlite3.Database, options: SqliteTxStoreOptions = {}) {
    const table = options.table ?? 'txflow_transactions';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) {
      throw new TypeError(`Invalid table name: ${table}`);
    }
    this.#db = db;
    this.#table = table;
    this.migrate();
  }

  /** Creates the schema if it does not exist. Safe to call repeatedly. */
  migrate(): void {
    const t = this.#table;
    const holding = NONCE_HOLDING_STATES.map((s) => `'${s}'`).join(', ');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS ${t} (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        idempotency_key TEXT UNIQUE,
        chain_id INTEGER NOT NULL,
        from_address TEXT NOT NULL,
        to_address TEXT,
        value TEXT NOT NULL,
        data TEXT NOT NULL,
        gas TEXT,
        max_fee_per_gas TEXT,
        max_priority_fee_per_gas TEXT,
        nonce INTEGER,
        hash TEXT,
        raw_transaction TEXT,
        state TEXT NOT NULL,
        broadcast_attempts INTEGER NOT NULL,
        receipt TEXT,
        confirmations INTEGER NOT NULL,
        last_error TEXT,
        metadata TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        version INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ${t}_active_nonce
        ON ${t} (chain_id, from_address, nonce) WHERE state IN (${holding});
      CREATE INDEX IF NOT EXISTS ${t}_state ON ${t} (state);
    `);
  }

  insert(record: TxRecord): Promise<void> {
    return this.#run(() => {
      const placeholders = COLUMNS.map((c) => `@${c}`).join(', ');
      this.#db
        .prepare(`INSERT INTO ${this.#table} (${COLUMNS.join(', ')}) VALUES (${placeholders})`)
        .run(toRow(record));
    }, record);
  }

  get(id: string): Promise<TxRecord | null> {
    return this.#run(() => this.#getSync(id));
  }

  getByIdempotencyKey(key: string): Promise<TxRecord | null> {
    return this.#run(() => {
      const row = this.#db
        .prepare(`SELECT * FROM ${this.#table} WHERE idempotency_key = ?`)
        .get(key) as Row | undefined;
      return row ? fromRow(row) : null;
    });
  }

  update(id: string, expectedVersion: number, changes: TxChanges): Promise<TxRecord> {
    const write = this.#db.transaction((): TxRecord => {
      const current = this.#getSync(id);
      if (current?.version !== expectedVersion) {
        throw new VersionConflictError(id, expectedVersion, current?.version ?? null);
      }
      const next = applyChanges(current, changes);
      const assignments = COLUMNS.filter((c) => c !== 'id')
        .map((c) => `${c} = @${c}`)
        .join(', ');
      try {
        this.#db
          .prepare(`UPDATE ${this.#table} SET ${assignments} WHERE id = @id`)
          .run(toRow(next));
      } catch (error) {
        throw this.#translate(error, next);
      }
      return next;
    });
    return this.#run(() => write.immediate());
  }

  list(filter: TxFilter = {}): Promise<TxRecord[]> {
    return this.#run(() => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.states) {
        if (filter.states.length === 0) return [];
        clauses.push(`state IN (${filter.states.map(() => '?').join(', ')})`);
        params.push(...filter.states);
      }
      if (filter.from) {
        clauses.push('from_address = ?');
        params.push(filter.from);
      }
      if (filter.chainId !== undefined) {
        clauses.push('chain_id = ?');
        params.push(filter.chainId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = this.#db
        .prepare(`SELECT * FROM ${this.#table} ${where} ORDER BY seq`)
        .all(...params) as Row[];
      return rows.map(fromRow);
    });
  }

  #getSync(id: string): TxRecord | null {
    const row = this.#db.prepare(`SELECT * FROM ${this.#table} WHERE id = ?`).get(id) as
      Row | undefined;
    return row ? fromRow(row) : null;
  }

  #run<T>(fn: () => T, context?: Partial<TxRecord>): Promise<T> {
    try {
      return Promise.resolve(fn());
    } catch (error) {
      return Promise.reject(this.#translate(error, context));
    }
  }

  #translate(error: unknown, context: Partial<TxRecord> | undefined): Error {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('UNIQUE constraint failed')) {
      if (message.includes('.nonce')) {
        return new NonceConflictError(context?.from ?? 'unknown', context?.nonce ?? -1);
      }
      if (message.includes('.idempotency_key')) {
        return new DuplicateTxError('idempotencyKey', context?.idempotencyKey ?? 'unknown');
      }
      if (message.includes('.id')) return new DuplicateTxError('id', context?.id ?? 'unknown');
    }
    return error instanceof Error ? error : new Error(message);
  }
}
