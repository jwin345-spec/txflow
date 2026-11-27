import type { Address, TxReceiptInfo, TxRecord, TxState } from './types.js';

export interface TxEvents {
  /** Every persisted change to a record (state change or field update such as confirmations). */
  update: { readonly record: TxRecord; readonly previousState: TxState | null };
  /** A previously observed receipt disappeared or moved to a different block. */
  reorg: { readonly record: TxRecord; readonly previousReceipt: TxReceiptInfo };
  /** Nonces below an in-flight transaction that no in-flight record holds. */
  'nonce-gap': { readonly from: Address; readonly nonces: readonly number[] };
  /** Infrastructure problems (RPC outages, store errors) encountered while processing. */
  error: { readonly error: Error; readonly txId?: string };
}

export type TxEventName = keyof TxEvents;
export type TxEventListener<E extends TxEventName> = (payload: TxEvents[E]) => void;

/**
 * Minimal typed emitter. A listener that throws is isolated: the error is reported on `error`
 * (or dropped if it came from an `error` listener) and never interrupts transaction processing.
 */
export class TxEventEmitter {
  readonly #listeners = new Map<TxEventName, Set<(payload: never) => void>>();

  on<E extends TxEventName>(event: E, listener: TxEventListener<E>): () => void {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(listener);
    return () => {
      this.off(event, listener);
    };
  }

  off<E extends TxEventName>(event: E, listener: TxEventListener<E>): void {
    this.#listeners.get(event)?.delete(listener);
  }

  emit<E extends TxEventName>(event: E, payload: TxEvents[E]): void {
    const set = this.#listeners.get(event);
    if (!set) return;
    for (const listener of [...set] as TxEventListener<E>[]) {
      try {
        listener(payload);
      } catch (error) {
        if (event !== 'error') {
          this.emit('error', { error: error instanceof Error ? error : new Error(String(error)) });
        }
      }
    }
  }
}
