import type { LocalAccount, PublicClient } from 'viem';
import { TransactionNotFoundError, TransactionReceiptNotFoundError, keccak256 } from 'viem';
import { classifyRpcError } from '../errors.js';
import type { Address, Hex } from '../types.js';
import type { BlockTag, ChainClient, SignedTx, TxSigner, UnsignedTx } from './types.js';

/** The subset of a viem `PublicClient` the adapter uses. */
export type ViemPublicClient = Pick<
  PublicClient,
  | 'getChainId'
  | 'getBlockNumber'
  | 'getTransactionCount'
  | 'getTransaction'
  | 'getTransactionReceipt'
  | 'estimateGas'
  | 'estimateFeesPerGas'
  | 'sendRawTransaction'
>;

async function normalized<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw classifyRpcError(error);
  }
}

async function nullIfNotFound<T>(call: () => Promise<T>): Promise<T | null> {
  try {
    return await call();
  } catch (error) {
    if (
      error instanceof TransactionNotFoundError ||
      error instanceof TransactionReceiptNotFoundError
    ) {
      return null;
    }
    throw classifyRpcError(error);
  }
}

/**
 * Adapts a viem public client to txflow's `ChainClient`. Not-found lookups become `null` and every
 * other failure is normalized into a `ProviderError`, so viem error classes never reach txflow.
 */
export function viemChainClient(client: ViemPublicClient): ChainClient {
  return {
    getChainId: () => normalized(() => client.getChainId()),
    getBlockNumber: () =>
      normalized(async () => Number(await client.getBlockNumber({ cacheTime: 0 }))),
    getTransactionCount: (address: Address, block: BlockTag) =>
      normalized(() =>
        typeof block === 'number'
          ? client.getTransactionCount({ address, blockNumber: BigInt(block) })
          : client.getTransactionCount({ address, blockTag: block }),
      ),
    getTransaction: (hash: Hex) =>
      nullIfNotFound(async () => {
        const tx = await client.getTransaction({ hash });
        const blockNumber = tx.blockNumber as bigint | null;
        return {
          hash: tx.hash,
          from: tx.from.toLowerCase() as Address,
          nonce: tx.nonce,
          // Typed as non-null by viem, but null at runtime for mempool transactions.
          blockNumber: blockNumber === null ? null : Number(blockNumber),
        };
      }),
    getTransactionReceipt: (hash: Hex) =>
      nullIfNotFound(async () => {
        const receipt = await client.getTransactionReceipt({ hash });
        return {
          transactionHash: receipt.transactionHash,
          blockNumber: Number(receipt.blockNumber),
          blockHash: receipt.blockHash,
          status: receipt.status,
          gasUsed: receipt.gasUsed,
        };
      }),
    estimateGas: (request) =>
      normalized(() =>
        client.estimateGas({
          account: request.from,
          to: request.to,
          value: request.value,
          data: request.data,
        }),
      ),
    estimateFees: () =>
      normalized(async () => {
        const fees = await client.estimateFeesPerGas();
        return { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas };
      }),
    sendRawTransaction: (raw: Hex) =>
      normalized(() => client.sendRawTransaction({ serializedTransaction: raw })),
  };
}

/**
 * Signs EIP-1559 transactions offline with a viem local account (`privateKeyToAccount`,
 * `mnemonicToAccount`, or a custom `toAccount` backed by a KMS). JSON-RPC accounts cannot be
 * used: they sign and broadcast in one step, which hides the hash until the send succeeds.
 */
export function viemSigner(account: LocalAccount): TxSigner {
  return {
    address: account.address.toLowerCase() as Address,
    async signTransaction(tx: UnsignedTx): Promise<SignedTx> {
      const raw = await account.signTransaction({
        type: 'eip1559',
        chainId: tx.chainId,
        nonce: tx.nonce,
        to: tx.to,
        value: tx.value,
        data: tx.data,
        gas: tx.gas,
        maxFeePerGas: tx.maxFeePerGas,
        maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
      });
      return { raw, hash: keccak256(raw) };
    },
  };
}
