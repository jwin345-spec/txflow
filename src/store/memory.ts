import { DuplicateTxError, NonceConflictError, VersionConflictError } from '../errors.js';
import { NONCE_HOLDING_STATES } from '../state-machine.js';
import type { TxRecord } from '../types.js';
import type { TxChanges, TxFilter, TxStore } from './types.js';
import { applyChanges, matchesFilter } from './types.js';

/**
 * Process-local store for tests and prototypes. Records are deep-copied on the way in and out,
 * so callers cannot mutate stored state by accident.
 */
export class MemoryTxStore implements TxStore {
  readonly #records = new Map<string, TxRecord>();
  readonly #byKey = new Map<string, string>();

  insert(record: TxRecord): Promise<void> {
    if (this.#records.has(record.id)) {
      return Promise.reject(new DuplicateTxError('id', record.id));
    }
    if (record.idempotencyKey !== null && this.#byKey.has(record.idempotencyKey)) {
      return Promise.reject(new DuplicateTxError('idempotencyKey', record.idempotencyKey));
    }
    const conflict = this.#nonceConflict(record);
    if (conflict) return Promise.reject(conflict);
    this.#records.set(record.id, structuredClone(record));
    if (record.idempotencyKey !== null) this.#byKey.set(record.idempotencyKey, record.id);
    return Promise.resolve();
  }

  get(id: string): Promise<TxRecord | null> {
    const record = this.#records.get(id);
    return Promise.resolve(record ? structuredClone(record) : null);
  }

  getByIdempotencyKey(key: string): Promise<TxRecord | null> {
    const id = this.#byKey.get(key);
    return this.get(id ?? '');
  }

  update(id: string, expectedVersion: number, changes: TxChanges): Promise<TxRecord> {
    try {
      const current = this.#records.get(id);
      if (current?.version !== expectedVersion) {
        throw new VersionConflictError(id, expectedVersion, current?.version ?? null);
      }
      const next = applyChanges(current, changes);
      const conflict = this.#nonceConflict(next);
      if (conflict) throw conflict;
      this.#records.set(id, structuredClone(next));
      return Promise.resolve(structuredClone(next));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  list(filter?: TxFilter): Promise<TxRecord[]> {
    const result: TxRecord[] = [];
    for (const record of this.#records.values()) {
      if (matchesFilter(record, filter)) result.push(structuredClone(record));
    }
    return Promise.resolve(result);
  }

  #nonceConflict(record: TxRecord): NonceConflictError | null {
    if (record.nonce === null || !NONCE_HOLDING_STATES.includes(record.state)) return null;
    for (const other of this.#records.values()) {
      if (
        other.id !== record.id &&
        other.chainId === record.chainId &&
        other.from === record.from &&
        other.nonce === record.nonce &&
        NONCE_HOLDING_STATES.includes(other.state)
      ) {
        return new NonceConflictError(record.from, record.nonce);
      }
    }
    return null;
  }
}
