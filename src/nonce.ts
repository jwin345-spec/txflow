import { NonceConflictError } from './errors.js';
import { KeyedMutex } from './internal/keyed-mutex.js';
import type { BlockTag } from './provider/types.js';
import { NONCE_HOLDING_STATES } from './state-machine.js';
import type { TxStore } from './store/types.js';
import type { Address } from './types.js';

export interface NonceManagerOptions {
  readonly store: TxStore;
  readonly chainId: number;
  /** Reads the sender's transaction count; expected to be timeout-guarded by the caller. */
  readonly getTransactionCount: (address: Address, block: BlockTag) => Promise<number>;
}

/**
 * Per-sender nonce allocation with no in-memory counter to lose.
 *
 * The next nonce is derived on every allocation from two durable sources: the chain's pending
 * transaction count and the nonces held by in-flight records in the store. A restart therefore
 * needs no special recovery step, and a nonce freed by a transaction that never reached the
 * chain (a gap) is reused by the next allocation.
 *
 * The lock is process-local. Run one manager per sender, or rely on the store's
 * `(chainId, from, nonce)` uniqueness to turn a cross-process race into a `NonceConflictError`.
 */
export class NonceManager {
  readonly #options: NonceManagerOptions;
  readonly #lock = new KeyedMutex();

  constructor(options: NonceManagerOptions) {
    this.#options = options;
  }

  /**
   * Runs `use` with the lowest usable nonce for `from` while holding the sender lock. `use` must
   * persist the nonce (move the record into a nonce-holding state) before resolving.
   * Pass `reservation` when the record already carries a requested nonce (a gap filler).
   */
  withNonce<T>(
    from: Address,
    use: (nonce: number) => Promise<T>,
    reservation?: { readonly recordId: string; readonly nonce: number | null },
  ): Promise<T> {
    return this.#lock.run(from, async () => {
      const held = await this.heldNonces(from, reservation?.recordId);
      const requested = reservation?.nonce ?? null;
      if (requested !== null) {
        if (held.has(requested)) {
          throw new NonceConflictError(from, requested);
        }
        return use(requested);
      }
      let nonce = await this.#options.getTransactionCount(from, 'pending');
      while (held.has(nonce)) nonce += 1;
      return use(nonce);
    });
  }

  /** Nonces held by in-flight records of `from` (or reserved by `created` gap fillers). */
  async heldNonces(from: Address, excludeId?: string): Promise<Set<number>> {
    const records = await this.#options.store.list({
      from,
      chainId: this.#options.chainId,
      states: ['created', ...NONCE_HOLDING_STATES],
    });
    const held = new Set<number>();
    for (const record of records) {
      if (record.nonce !== null && record.id !== excludeId) held.add(record.nonce);
    }
    return held;
  }

  /**
   * Nonces at or above the chain's mined count and below the highest in-flight nonce that no
   * in-flight record holds. Transactions above a gap cannot be mined until it is filled.
   */
  async findGaps(from: Address): Promise<number[]> {
    const held = await this.heldNonces(from);
    if (held.size === 0) return [];
    const mined = await this.#options.getTransactionCount(from, 'latest');
    const highest = Math.max(...held);
    const gaps: number[] = [];
    for (let nonce = mined; nonce < highest; nonce += 1) {
      if (!held.has(nonce)) gaps.push(nonce);
    }
    return gaps;
  }
}
