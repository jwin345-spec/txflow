import { IllegalTransitionError } from '../errors.js';
import { assertTransition, isTerminal } from '../state-machine.js';
import type { Address, TxRecord, TxState } from '../types.js';

/** Fields that may change after a record is created. Identity fields are immutable. */
export type TxChanges = Partial<
  Omit<TxRecord, 'id' | 'idempotencyKey' | 'chainId' | 'from' | 'createdAt' | 'version'>
>;

export interface TxFilter {
  readonly states?: readonly TxState[];
  readonly from?: Address;
  readonly chainId?: number;
}

/**
 * Persistence contract. Every implementation must pass `test/conformance/store-conformance.ts`.
 *
 * Invariants a store enforces (not just the manager):
 * - `id` and `idempotencyKey` are unique.
 * - Writes are compare-and-set on `version`; a stale write throws `VersionConflictError`.
 * - State changes follow the state machine; an illegal one throws `IllegalTransitionError`.
 * - At most one record in a nonce-holding state (`submitted`, `pending`, `included`) per
 *   `(chainId, from, nonce)`; a violation throws `NonceConflictError`.
 */
export interface TxStore {
  /** Throws `DuplicateTxError` or `NonceConflictError`. */
  insert(record: TxRecord): Promise<void>;
  get(id: string): Promise<TxRecord | null>;
  getByIdempotencyKey(key: string): Promise<TxRecord | null>;
  /** Applies `changes` if the stored version equals `expectedVersion`; returns the new record. */
  update(id: string, expectedVersion: number, changes: TxChanges): Promise<TxRecord>;
  /** Matching records in insertion order. */
  list(filter?: TxFilter): Promise<TxRecord[]>;
}

/** Validates and applies a change set. Shared by the bundled stores. */
export function applyChanges(current: TxRecord, changes: TxChanges): TxRecord {
  const nextState = changes.state ?? current.state;
  if (isTerminal(current.state)) {
    throw new IllegalTransitionError(current.state, nextState, current.id);
  }
  assertTransition(current.state, nextState, current.id);
  return { ...current, ...changes, version: current.version + 1 };
}

export function matchesFilter(record: TxRecord, filter: TxFilter | undefined): boolean {
  if (!filter) return true;
  if (filter.states && !filter.states.includes(record.state)) return false;
  if (filter.from && filter.from !== record.from) return false;
  if (filter.chainId !== undefined && filter.chainId !== record.chainId) return false;
  return true;
}
