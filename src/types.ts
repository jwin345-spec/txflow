/** A 0x-prefixed hex string. */
export type Hex = `0x${string}`;

/** A 0x-prefixed, 20-byte account address. txflow stores addresses lower-cased. */
export type Address = `0x${string}`;

/**
 * Lifecycle states of a managed transaction.
 *
 * - `created`   intent persisted; no nonce or signature yet.
 * - `submitted` signed (nonce + hash + raw bytes persisted) and handed to the RPC at least
 *               once, but the network has not acknowledged it. Outcome may be unknown.
 * - `pending`   the network acknowledged the transaction (RPC accepted it, or it was found by
 *               hash); waiting for inclusion.
 * - `included`  mined in a block with fewer than the required confirmations. A reorg moves it
 *               back to `pending`.
 * - `confirmed` mined, succeeded, and buried under the required confirmations. Terminal.
 * - `failed`    reverted on-chain (after confirmations) or definitively rejected before it
 *               reached the network. Terminal.
 * - `replaced`  the sender nonce was consumed by a different transaction. Terminal.
 * - `dropped`   the network lost the transaction and rebroadcasts were exhausted. Terminal.
 */
export type TxState =
  | 'created'
  | 'submitted'
  | 'pending'
  | 'included'
  | 'confirmed'
  | 'failed'
  | 'replaced'
  | 'dropped';

export interface TxReceiptInfo {
  readonly blockNumber: number;
  readonly blockHash: Hex;
  readonly status: 'success' | 'reverted';
  readonly gasUsed: bigint;
}

/** JSON-serializable application data attached to a transaction (e.g. a claim id). */
export type TxMetadata = Readonly<Record<string, unknown>>;

/** The persisted representation of a managed transaction. */
export interface TxRecord {
  readonly id: string;
  readonly idempotencyKey: string | null;
  readonly chainId: number;
  readonly from: Address;
  readonly to: Address | null;
  readonly value: bigint;
  readonly data: Hex;
  readonly gas: bigint | null;
  readonly maxFeePerGas: bigint | null;
  readonly maxPriorityFeePerGas: bigint | null;
  readonly nonce: number | null;
  readonly hash: Hex | null;
  readonly rawTransaction: Hex | null;
  readonly state: TxState;
  /** Number of times the signed bytes were handed to the RPC (recorded before each send). */
  readonly broadcastAttempts: number;
  readonly receipt: TxReceiptInfo | null;
  readonly confirmations: number;
  readonly lastError: string | null;
  readonly metadata: TxMetadata;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Incremented on every write; used for optimistic concurrency and ordering UI updates. */
  readonly version: number;
}

/** What callers provide to `TxManager#send`. */
export interface TxRequest {
  /** Sender; must match a configured signer. Defaults to the first signer. */
  readonly from?: Address;
  readonly to?: Address | null;
  readonly value?: bigint;
  readonly data?: Hex;
  /** Gas limit. Estimated via the chain client when omitted. */
  readonly gas?: bigint;
  readonly maxFeePerGas?: bigint;
  readonly maxPriorityFeePerGas?: bigint;
  /**
   * Deduplicates intents: a second `send` with the same key returns the existing record instead
   * of creating (and signing) another transaction.
   */
  readonly idempotencyKey?: string;
  readonly metadata?: TxMetadata;
}
