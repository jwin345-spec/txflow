import { createHash } from 'node:crypto';
import type { ProviderErrorKind } from '../errors.js';
import { ProviderError } from '../errors.js';
import type {
  BlockTag,
  ChainClient,
  ChainReceipt,
  ChainTransaction,
  FeeEstimate,
  GasEstimateRequest,
  SignedTx,
  TxSigner,
  UnsignedTx,
} from '../provider/types.js';
import type { Address, Hex } from '../types.js';

export interface SimulatedTx extends UnsignedTx {
  readonly hash: Hex;
  readonly raw: Hex;
}

export interface SimulatedBlock {
  readonly number: number;
  readonly hash: Hex;
  readonly parentHash: Hex;
  readonly transactions: readonly SimulatedTx[];
}

export interface SimulatedFault {
  readonly kind: ProviderErrorKind;
  /**
   * Apply the call's effect first, then fail. For `sendRawTransaction` this is the classic
   * "the node accepted the transaction but the response never arrived" case.
   */
  readonly afterEffect?: boolean;
  readonly message?: string;
}

export interface SimulatedChainOptions {
  readonly chainId?: number;
  /** Decides whether a mined transaction reverts. Default: never. */
  readonly revertIf?: (tx: SimulatedTx) => boolean;
  readonly fees?: FeeEstimate;
}

export type ChainMethod = keyof ChainClient;

const sha256 = (input: string): Hex => `0x${createHash('sha256').update(input).digest('hex')}`;

const GWEI = 1_000_000_000n;

function encode(tx: UnsignedTx): Hex {
  const json = JSON.stringify(tx, (_, value: unknown) =>
    typeof value === 'bigint' ? `${value.toString()}n` : value,
  );
  return `0x${Buffer.from(json, 'utf8').toString('hex')}`;
}

function decode(raw: Hex): UnsignedTx {
  const json = Buffer.from(raw.slice(2), 'hex').toString('utf8');
  return JSON.parse(json, (_, value: unknown) =>
    typeof value === 'string' && /^\d+n$/.test(value) ? BigInt(value.slice(0, -1)) : value,
  ) as UnsignedTx;
}

/** Signs simulated transactions: deterministic encoding, hash = sha256(raw). Counts signatures. */
export class SimulatedSigner implements TxSigner {
  readonly address: Address;
  signCount = 0;

  constructor(address: Address) {
    this.address = address.toLowerCase() as Address;
  }

  signTransaction(tx: UnsignedTx): Promise<SignedTx> {
    this.signCount += 1;
    const raw = encode({ ...tx, from: this.address });
    return Promise.resolve({ raw, hash: sha256(raw) });
  }
}

/**
 * A deterministic, in-memory EVM-like chain for tests. Blocks are mined only when `mine()` is
 * called. It models what matters for transaction lifecycle bugs: per-sender nonce ordering
 * (transactions above a gap stay queued), mempool loss, reorgs, and RPC faults that can strike
 * before or after a call takes effect.
 */
export class SimulatedChain {
  readonly chainId: number;
  readonly client: ChainClient;
  /** Calls per client method, including failed ones. */
  readonly calls = new Map<ChainMethod, number>();
  /** Every raw transaction that reached `sendRawTransaction` and was not failed up front. */
  readonly received: Hex[] = [];

  readonly #blocks: SimulatedBlock[];
  readonly #mempool = new Map<Hex, SimulatedTx>();
  readonly #faults = new Map<ChainMethod, SimulatedFault[]>();
  readonly #revertIf: (tx: SimulatedTx) => boolean;
  readonly #fees: FeeEstimate;
  #fork = 0;

  constructor(options: SimulatedChainOptions = {}) {
    this.chainId = options.chainId ?? 31_337;
    this.#revertIf = options.revertIf ?? (() => false);
    this.#fees = options.fees ?? { maxFeePerGas: 30n * GWEI, maxPriorityFeePerGas: 1n * GWEI };
    this.#blocks = [
      { number: 0, hash: sha256('genesis'), parentHash: `0x${'0'.repeat(64)}`, transactions: [] },
    ];
    this.client = this.#createClient();
  }

  get head(): number {
    return this.#blocks.length - 1;
  }

  get blocks(): readonly SimulatedBlock[] {
    return this.#blocks;
  }

  get mempool(): readonly SimulatedTx[] {
    return [...this.#mempool.values()];
  }

  createSigner(address: Address): SimulatedSigner {
    return new SimulatedSigner(address);
  }

  /** Queue a fault for the next `times` calls of `method`. */
  injectFault(method: ChainMethod, fault: SimulatedFault, times = 1): void {
    const queue = this.#faults.get(method) ?? [];
    for (let i = 0; i < times; i += 1) queue.push(fault);
    this.#faults.set(method, queue);
  }

  callCount(method: ChainMethod): number {
    return this.calls.get(method) ?? 0;
  }

  /** Mines `count` blocks, each including every executable mempool transaction. */
  mine(count = 1): SimulatedBlock[] {
    const mined: SimulatedBlock[] = [];
    for (let i = 0; i < count; i += 1) {
      const included: SimulatedTx[] = [];
      const senders = [...new Set([...this.#mempool.values()].map((tx) => tx.from))].sort();
      for (const sender of senders) {
        let nonce = this.nonceAt(sender, this.head);
        for (;;) {
          const next = [...this.#mempool.values()].find(
            (tx) => tx.from === sender && tx.nonce === nonce,
          );
          if (!next) break;
          included.push(next);
          this.#mempool.delete(next.hash);
          nonce += 1;
        }
      }
      const parent = this.#tip();
      const number = parent.number + 1;
      const hash = sha256(
        `${this.#fork}:${number}:${parent.hash}:${included.map((tx) => tx.hash).join(',')}`,
      );
      const block: SimulatedBlock = {
        number,
        hash,
        parentHash: parent.hash,
        transactions: included,
      };
      this.#blocks.push(block);
      mined.push(block);
    }
    return mined;
  }

  /**
   * Removes the last `depth` blocks. Their transactions return to the mempool unless
   * `dropTransactions` is set. Blocks mined afterwards have different hashes.
   */
  reorg(depth: number, options: { dropTransactions?: boolean } = {}): void {
    if (depth < 1 || depth > this.head) throw new RangeError(`Invalid reorg depth ${depth}`);
    const removed = this.#blocks.splice(this.#blocks.length - depth, depth);
    this.#fork += 1;
    if (!options.dropTransactions) {
      for (const block of removed)
        for (const tx of block.transactions) this.#mempool.set(tx.hash, tx);
    }
  }

  /** Evicts one transaction from the mempool (fee pressure, node restart, ...). */
  dropFromMempool(hash: Hex): boolean {
    return this.#mempool.delete(hash);
  }

  clearMempool(): void {
    this.#mempool.clear();
  }

  /** Adds a transaction that did not come through txflow (another wallet using the same key). */
  submitExternal(
    tx: Omit<
      UnsignedTx,
      'chainId' | 'gas' | 'maxFeePerGas' | 'maxPriorityFeePerGas' | 'data' | 'value'
    > &
      Partial<UnsignedTx>,
  ): Hex {
    const full: UnsignedTx = {
      chainId: this.chainId,
      value: 0n,
      data: '0x',
      gas: 21_000n,
      ...this.#fees,
      ...tx,
      from: tx.from.toLowerCase() as Address,
    };
    const raw = encode(full);
    const hash = sha256(raw);
    this.#mempool.set(hash, { ...full, raw, hash });
    return hash;
  }

  /** Mined transaction count of `address` as of block `blockNumber`. */
  nonceAt(address: Address, blockNumber: number): number {
    const from = address.toLowerCase();
    let count = 0;
    for (const block of this.#blocks.slice(0, blockNumber + 1)) {
      for (const tx of block.transactions) if (tx.from === from) count += 1;
    }
    return count;
  }

  /** All mined transactions, optionally filtered by sender. */
  minedTransactions(from?: Address): SimulatedTx[] {
    const sender = from?.toLowerCase();
    return this.#blocks
      .flatMap((block) => block.transactions)
      .filter((tx) => sender === undefined || tx.from === sender);
  }

  #tip(): SimulatedBlock {
    const tip = this.#blocks.at(-1);
    if (!tip) throw new Error('chain has no genesis block');
    return tip;
  }

  #findMined(hash: Hex): { block: SimulatedBlock; tx: SimulatedTx } | null {
    for (const block of this.#blocks) {
      const tx = block.transactions.find((candidate) => candidate.hash === hash);
      if (tx) return { block, tx };
    }
    return null;
  }

  #sendRaw(raw: Hex): Hex {
    let tx: UnsignedTx;
    try {
      tx = decode(raw);
    } catch {
      throw new ProviderError('rejected', 'invalid transaction encoding');
    }
    if (tx.chainId !== this.chainId) throw new ProviderError('rejected', 'chain id mismatch');
    const hash = sha256(raw);
    this.received.push(raw);
    if (tx.nonce < this.nonceAt(tx.from, this.head)) {
      throw new ProviderError('nonce-too-low', 'nonce too low');
    }
    if (this.#mempool.has(hash)) throw new ProviderError('already-known', 'already known');
    const rival = [...this.#mempool.values()].find(
      (other) => other.from === tx.from && other.nonce === tx.nonce,
    );
    if (rival) {
      if (tx.maxFeePerGas * 10n < rival.maxFeePerGas * 11n) {
        throw new ProviderError('replacement-underpriced', 'replacement transaction underpriced');
      }
      this.#mempool.delete(rival.hash);
    }
    this.#mempool.set(hash, { ...tx, raw, hash });
    return hash;
  }

  #invoke<T>(method: ChainMethod, effect: () => T): Promise<T> {
    this.calls.set(method, this.callCount(method) + 1);
    const fault = this.#faults.get(method)?.shift();
    const fail = (f: SimulatedFault): Promise<never> =>
      Promise.reject(new ProviderError(f.kind, f.message ?? `simulated ${f.kind} in ${method}`));
    if (fault && !fault.afterEffect) return fail(fault);
    let result: T;
    try {
      result = effect();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return fault ? fail(fault) : Promise.resolve(result);
  }

  #createClient(): ChainClient {
    return {
      getChainId: () => this.#invoke('getChainId', () => this.chainId),
      getBlockNumber: () => this.#invoke('getBlockNumber', () => this.head),
      getTransactionCount: (address: Address, block: BlockTag) =>
        this.#invoke('getTransactionCount', () => {
          if (typeof block === 'number') return this.nonceAt(address, Math.min(block, this.head));
          let count = this.nonceAt(address, this.head);
          if (block === 'pending') {
            const from = address.toLowerCase();
            while (
              [...this.#mempool.values()].some((tx) => tx.from === from && tx.nonce === count)
            ) {
              count += 1;
            }
          }
          return count;
        }),
      getTransaction: (hash: Hex) =>
        this.#invoke('getTransaction', (): ChainTransaction | null => {
          const pending = this.#mempool.get(hash);
          if (pending) return { hash, from: pending.from, nonce: pending.nonce, blockNumber: null };
          const mined = this.#findMined(hash);
          return mined
            ? { hash, from: mined.tx.from, nonce: mined.tx.nonce, blockNumber: mined.block.number }
            : null;
        }),
      getTransactionReceipt: (hash: Hex) =>
        this.#invoke('getTransactionReceipt', (): ChainReceipt | null => {
          const mined = this.#findMined(hash);
          if (!mined) return null;
          return {
            transactionHash: hash,
            blockNumber: mined.block.number,
            blockHash: mined.block.hash,
            status: this.#revertIf(mined.tx) ? 'reverted' : 'success',
            gasUsed: mined.tx.gas,
          };
        }),
      estimateGas: (request: GasEstimateRequest) =>
        this.#invoke(
          'estimateGas',
          () => 21_000n + BigInt(Math.max(0, request.data.length - 2) / 2) * 16n,
        ),
      estimateFees: () => this.#invoke('estimateFees', () => this.#fees),
      sendRawTransaction: (raw: Hex) =>
        this.#invoke('sendRawTransaction', () => this.#sendRaw(raw)),
    };
  }
}
