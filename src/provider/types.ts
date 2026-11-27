import type { Address, Hex } from '../types.js';

/** `latest`, `pending`, or a block number. */
export type BlockTag = 'latest' | 'pending' | number;

export interface ChainTransaction {
  readonly hash: Hex;
  readonly from: Address;
  readonly nonce: number;
  /** `null` while the transaction is in the mempool. */
  readonly blockNumber: number | null;
}

export interface ChainReceipt {
  readonly transactionHash: Hex;
  readonly blockNumber: number;
  readonly blockHash: Hex;
  readonly status: 'success' | 'reverted';
  readonly gasUsed: bigint;
}

export interface FeeEstimate {
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

export interface GasEstimateRequest {
  readonly from: Address;
  readonly to: Address | null;
  readonly value: bigint;
  readonly data: Hex;
}

/**
 * The read/broadcast side of the RPC boundary.
 *
 * Contract for implementations:
 * - "Not found" is `null`, never an error.
 * - Every failure is thrown as a `ProviderError` (use `classifyRpcError`). txflow also wraps each
 *   call with its own timeout and classifies anything else that escapes, so a misbehaving client
 *   cannot leak library-specific errors or hang the manager.
 */
export interface ChainClient {
  getChainId(): Promise<number>;
  getBlockNumber(): Promise<number>;
  getTransactionCount(address: Address, block: BlockTag): Promise<number>;
  getTransaction(hash: Hex): Promise<ChainTransaction | null>;
  getTransactionReceipt(hash: Hex): Promise<ChainReceipt | null>;
  estimateGas(request: GasEstimateRequest): Promise<bigint>;
  estimateFees(): Promise<FeeEstimate>;
  /** Broadcasts signed bytes and returns the transaction hash. */
  sendRawTransaction(raw: Hex): Promise<Hex>;
}

/** A fully specified EIP-1559 transaction ready to sign. */
export interface UnsignedTx {
  readonly chainId: number;
  readonly from: Address;
  readonly to: Address | null;
  readonly nonce: number;
  readonly value: bigint;
  readonly data: Hex;
  readonly gas: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

export interface SignedTx {
  readonly raw: Hex;
  readonly hash: Hex;
}

/**
 * Signs locally (private key, KMS, HSM) and returns the raw bytes and hash *without*
 * broadcasting. txflow persists both before the first send, which is what makes ambiguous
 * sends recoverable: the hash is known even if the RPC never answers.
 */
export interface TxSigner {
  readonly address: Address;
  signTransaction(tx: UnsignedTx): Promise<SignedTx>;
}
