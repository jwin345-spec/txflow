import { randomUUID } from 'node:crypto';
import {
  DuplicateTxError,
  ProviderError,
  TxflowError,
  UnknownTxError,
  classifyRpcError,
} from './errors.js';
import type { TxEventListener, TxEventName } from './events.js';
import { TxEventEmitter } from './events.js';
import { guardRpc } from './internal/guard.js';
import { KeyedMutex } from './internal/keyed-mutex.js';
import { NonceManager } from './nonce.js';
import type { BlockTag, ChainClient, ChainReceipt, TxSigner } from './provider/types.js';
import { NON_TERMINAL_STATES, TERMINAL_STATES, isTerminal } from './state-machine.js';
import type { TxChanges, TxStore } from './store/types.js';
import type { Address, Hex, TxReceiptInfo, TxRecord, TxRequest, TxState } from './types.js';

export interface TxManagerOptions {
  readonly store: TxStore;
  readonly client: ChainClient;
  readonly signers: readonly TxSigner[];
  readonly chainId: number;
  /** Blocks (including the inclusion block) required before `confirmed`. Default 3. */
  readonly confirmations?: number;
  /** Total sends of the same signed bytes before giving up with `dropped`. Default 5. */
  readonly maxBroadcastAttempts?: number;
  /** Deadline applied to every RPC call. Default 10 000 ms. */
  readonly rpcTimeoutMs?: number;
  /** Interval of the background loop started by `start()`. Default 4 000 ms. */
  readonly pollIntervalMs?: number;
  /**
   * When a nonce gap blocks in-flight transactions, send a zero-value self-transfer at the
   * missing nonce. Off by default because it spends gas; `nonce-gap` is emitted either way.
   */
  readonly fillNonceGaps?: boolean;
  readonly now?: () => number;
  readonly generateId?: () => string;
}

export type TxUpdateListener = (record: TxRecord) => void;

/** What the chain says about a signed transaction, gathered before any (re)broadcast decision. */
type Finding =
  | { readonly kind: 'mined'; readonly receipt: ChainReceipt }
  | { readonly kind: 'known' }
  | { readonly kind: 'replaced' }
  | { readonly kind: 'nonce-consumed' }
  | { readonly kind: 'not-found' };

const MAX_STEPS_PER_PASS = 6;

const errorMessage = (error: unknown): string =>
  error instanceof ProviderError
    ? `${error.kind}: ${error.message}`
    : error instanceof Error
      ? error.message
      : String(error);

const toReceiptInfo = (receipt: ChainReceipt): TxReceiptInfo => ({
  blockNumber: receipt.blockNumber,
  blockHash: receipt.blockHash,
  status: receipt.status,
  gasUsed: receipt.gasUsed,
});

const lower = <T extends Hex>(value: T): T => value.toLowerCase() as T;

/**
 * Drives transactions through their lifecycle. All decisions are made from persisted state plus
 * fresh chain reads, so any number of restarts (or a crash at any point) resumes correctly.
 */
export class TxManager {
  readonly store: TxStore;
  readonly #client: ChainClient;
  readonly #signers = new Map<Address, TxSigner>();
  readonly #defaultFrom: Address;
  readonly #chainId: number;
  readonly #confirmations: number;
  readonly #maxBroadcastAttempts: number;
  readonly #rpcTimeoutMs: number;
  readonly #pollIntervalMs: number;
  readonly #fillNonceGaps: boolean;
  readonly #now: () => number;
  readonly #generateId: () => string;
  readonly #events = new TxEventEmitter();
  readonly #txLock = new KeyedMutex();
  readonly #tickLock = new KeyedMutex();
  readonly #nonces: NonceManager;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running = false;
  #currentTick: Promise<void> | undefined;
  /** Results that must wait for the next pass (e.g. after an ambiguous send). */
  readonly #settled = new WeakSet<TxRecord>();

  constructor(options: TxManagerOptions) {
    const [firstSigner] = options.signers;
    if (!firstSigner) throw new TypeError('At least one signer is required');
    this.#defaultFrom = lower(firstSigner.address);
    this.store = options.store;
    this.#client = options.client;
    for (const signer of options.signers) this.#signers.set(lower(signer.address), signer);
    this.#chainId = options.chainId;
    this.#confirmations = positiveInt(options.confirmations ?? 3, 'confirmations');
    this.#maxBroadcastAttempts = positiveInt(
      options.maxBroadcastAttempts ?? 5,
      'maxBroadcastAttempts',
    );
    this.#rpcTimeoutMs = positiveInt(options.rpcTimeoutMs ?? 10_000, 'rpcTimeoutMs');
    this.#pollIntervalMs = positiveInt(options.pollIntervalMs ?? 4_000, 'pollIntervalMs');
    this.#fillNonceGaps = options.fillNonceGaps ?? false;
    this.#now = options.now ?? Date.now;
    this.#generateId = options.generateId ?? randomUUID;
    this.#nonces = new NonceManager({
      store: this.store,
      chainId: this.#chainId,
      getTransactionCount: (address, block) =>
        this.#rpc('getTransactionCount', () => this.#client.getTransactionCount(address, block)),
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------------------------

  on<E extends TxEventName>(event: E, listener: TxEventListener<E>): () => void {
    return this.#events.on(event, listener);
  }

  off<E extends TxEventName>(event: E, listener: TxEventListener<E>): void {
    this.#events.off(event, listener);
  }

  /**
   * Persists the intent, then signs and broadcasts it. Resolves with the record as far as it got
   * (`pending` on a clean send, `submitted` if the outcome is still being reconciled, `created`
   * if preparation hit a transient RPC error). It never re-signs an intent that already exists.
   */
  async send(request: TxRequest): Promise<TxRecord> {
    const from = request.from ? lower(request.from) : this.#defaultFrom;
    if (!this.#signers.has(from)) throw new TxflowError(`No signer configured for ${from}`);

    if (request.idempotencyKey !== undefined) {
      const existing = await this.store.getByIdempotencyKey(request.idempotencyKey);
      if (existing) return existing;
    }
    const record = this.#newRecord(from, request, null);
    try {
      await this.store.insert(record);
    } catch (error) {
      if (error instanceof DuplicateTxError && error.field === 'idempotencyKey') {
        const existing = await this.store.getByIdempotencyKey(error.value);
        if (existing) return existing;
      }
      throw error;
    }
    this.#events.emit('update', { record, previousState: null });
    await this.#process(record.id);
    return this.#mustGet(record.id);
  }

  get(id: string): Promise<TxRecord | null> {
    return this.store.get(id);
  }

  /**
   * Calls `listener` with the current snapshot, then with every later version, in order and
   * without duplicates. Suited to pushing status to a UI over WebSocket: a client that reconnects
   * subscribes again and immediately receives the persisted state.
   */
  subscribe(id: string, listener: TxUpdateListener): () => void {
    let lastVersion = -1;
    let active = true;
    let buffer: TxRecord[] | null = [];
    const deliver = (record: TxRecord): void => {
      if (!active || record.version <= lastVersion) return;
      lastVersion = record.version;
      try {
        listener(record);
      } catch (error) {
        this.#reportError(error, id);
      }
    };
    const off = this.#events.on('update', ({ record }) => {
      if (record.id !== id) return;
      if (buffer) buffer.push(record);
      else deliver(record);
    });
    this.store.get(id).then(
      (snapshot) => {
        if (snapshot) deliver(snapshot);
        const pending = buffer ?? [];
        buffer = null;
        pending.forEach(deliver);
      },
      (error: unknown) => {
        buffer = null;
        this.#reportError(error, id);
      },
    );
    return () => {
      active = false;
      off();
    };
  }

  /** Resolves once the record is in one of `states` (terminal states by default). */
  waitFor(
    id: string,
    states: readonly TxState[] = TERMINAL_STATES,
    options: { signal?: AbortSignal } = {},
  ): Promise<TxRecord> {
    return new Promise((resolve, reject) => {
      const { signal } = options;
      if (signal?.aborted) {
        reject(signal.reason as Error);
        return;
      }
      const onAbort = (): void => {
        unsubscribe();
        reject(signal?.reason as Error);
      };
      const unsubscribe = this.subscribe(id, (record) => {
        if (!states.includes(record.state)) return;
        unsubscribe();
        signal?.removeEventListener('abort', onAbort);
        resolve(record);
      });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Verifies the chain id, runs one reconciliation pass over every unfinished transaction
   * (this is the restart-recovery path), then keeps polling until `stop()`.
   */
  async start(): Promise<void> {
    if (this.#running) return;
    const chainId = await this.#rpc('getChainId', () => this.#client.getChainId());
    if (chainId !== this.#chainId) {
      throw new TxflowError(
        `Chain id mismatch: configured ${this.#chainId}, RPC reports ${chainId}`,
      );
    }
    this.#running = true;
    await this.tick();
    this.#schedule();
  }

  async stop(): Promise<void> {
    this.#running = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#currentTick;
  }

  /**
   * One pass: advance every non-terminal transaction, then look for nonce gaps. Errors are
   * reported on `error` and retried on the next pass. Exposed for deterministic tests and for
   * callers that prefer to drive polling themselves (e.g. on each new block).
   */
  tick(): Promise<void> {
    const run = this.#tickLock.run('tick', async () => {
      const records = await this.store.list({
        chainId: this.#chainId,
        states: NON_TERMINAL_STATES,
      });
      for (const record of records) await this.#process(record.id);
      for (const from of this.#signers.keys()) await this.#checkGaps(from);
    });
    this.#currentTick = run.catch((error: unknown) => {
      this.#reportError(error);
    });
    return this.#currentTick;
  }

  /** Nonce gaps currently blocking `from` (see `NonceManager#findGaps`). */
  findNonceGaps(from: Address): Promise<number[]> {
    return this.#nonces.findGaps(lower(from));
  }

  // ---------------------------------------------------------------------------------------------
  // Processing
  // ---------------------------------------------------------------------------------------------

  #schedule(): void {
    if (!this.#running) return;
    this.#timer = setTimeout(() => {
      void this.tick().finally(() => {
        this.#schedule();
      });
    }, this.#pollIntervalMs);
  }

  /** Advances one record as far as the chain currently allows. Never throws. */
  async #process(id: string): Promise<void> {
    await this.#txLock.run(id, async () => {
      try {
        let record = await this.#mustGet(id);
        for (let step = 0; step < MAX_STEPS_PER_PASS && !isTerminal(record.state); step += 1) {
          const next = await this.#step(record);
          if (next.version === record.version || this.#settled.has(next)) break;
          record = next;
        }
      } catch (error) {
        this.#reportError(error, id);
      }
    });
  }

  #step(record: TxRecord): Promise<TxRecord> {
    switch (record.state) {
      case 'created':
        return this.#prepare(record);
      case 'submitted':
        return this.#resolveSubmitted(record, null);
      case 'pending':
        return this.#trackPending(record);
      case 'included':
        return this.#trackIncluded(record);
      default:
        return Promise.resolve(record);
    }
  }

  /** created -> submitted: estimate, take a nonce, sign, persist hash + raw bytes, broadcast. */
  async #prepare(record: TxRecord): Promise<TxRecord> {
    const signer = this.#signers.get(record.from);
    if (!signer) throw new TxflowError(`No signer configured for ${record.from}`);

    let { gas, maxFeePerGas, maxPriorityFeePerGas } = record;
    try {
      gas ??= await this.#rpc('estimateGas', () =>
        this.#client.estimateGas({
          from: record.from,
          to: record.to,
          value: record.value,
          data: record.data,
        }),
      );
      if (maxFeePerGas === null || maxPriorityFeePerGas === null) {
        const fees = await this.#rpc('estimateFees', () => this.#client.estimateFees());
        maxFeePerGas ??= fees.maxFeePerGas;
        maxPriorityFeePerGas ??= fees.maxPriorityFeePerGas;
      }
    } catch (error) {
      const providerError = classifyRpcError(error);
      // Nothing was signed or sent, so a definitive rejection (e.g. the call reverts) is final.
      if (!providerError.ambiguous) {
        return this.#write(record, { state: 'failed', lastError: errorMessage(providerError) });
      }
      throw providerError;
    }

    const prepared = { gas, maxFeePerGas, maxPriorityFeePerGas };
    const submitted = await this.#nonces.withNonce(
      record.from,
      async (nonce) => {
        const signed = await signer.signTransaction({
          chainId: record.chainId,
          from: record.from,
          to: record.to,
          nonce,
          value: record.value,
          data: record.data,
          ...prepared,
        });
        // Write-ahead: the hash and bytes are durable before the network ever sees them, and
        // the attempt is counted before it is made.
        return this.#write(record, {
          state: 'submitted',
          nonce,
          hash: lower(signed.hash),
          rawTransaction: signed.raw,
          ...prepared,
          broadcastAttempts: 1,
          lastError: null,
        });
      },
      { recordId: record.id, nonce: record.nonce },
    );
    return this.#broadcast(submitted);
  }

  /** Sends the persisted bytes. The attempt must already be counted on `record`. */
  async #broadcast(record: TxRecord): Promise<TxRecord> {
    const raw = record.rawTransaction;
    if (raw === null) throw new TxflowError(`Tx ${record.id} has no signed bytes`);
    try {
      const hash = await this.#rpc('sendRawTransaction', () =>
        this.#client.sendRawTransaction(raw),
      );
      if (lower(hash) !== record.hash) {
        this.#reportError(
          new TxflowError(`RPC returned hash ${hash}, expected ${String(record.hash)}`),
          record.id,
        );
      }
      return await this.#write(record, { state: 'pending', lastError: null });
    } catch (error) {
      const sendError = classifyRpcError(error);
      if (sendError.kind === 'already-known') {
        return this.#write(record, { state: 'pending', lastError: null });
      }
      // Any other failure is resolved against the chain before deciding anything.
      const noted = await this.#write(record, { lastError: errorMessage(sendError) });
      return this.#resolveSubmitted(noted, sendError);
    }
  }

  /**
   * The reconciliation step for a transaction whose broadcast outcome is unknown. Checks the
   * chain by hash and by sender nonce first; only if the transaction is provably absent does it
   * rebroadcast, and then only the *same* signed bytes, which cannot execute twice.
   */
  async #resolveSubmitted(record: TxRecord, sendError: ProviderError | null): Promise<TxRecord> {
    const finding = await this.#inspect(record);
    switch (finding.kind) {
      case 'mined':
      case 'known':
        return this.#write(record, { state: 'pending', lastError: null });
      case 'replaced':
        return this.#write(record, {
          state: 'replaced',
          lastError: 'Nonce consumed by a different transaction',
        });
      case 'nonce-consumed':
        return record; // something used this nonce recently; wait until it is final
      case 'not-found':
        break;
    }
    if (sendError) {
      const definitive =
        !sendError.ambiguous &&
        sendError.kind !== 'nonce-too-low' &&
        sendError.kind !== 'replacement-underpriced';
      if (definitive) {
        return this.#write(record, { state: 'failed', lastError: errorMessage(sendError) });
      }
      // Ambiguous and not visible yet: give the network time; the next pass re-checks first.
      this.#settled.add(record);
      return record;
    }
    return this.#rebroadcast(record);
  }

  async #rebroadcast(record: TxRecord): Promise<TxRecord> {
    if (record.broadcastAttempts >= this.#maxBroadcastAttempts) {
      return this.#write(record, {
        state: 'dropped',
        lastError: `Not seen by the network after ${record.broadcastAttempts} broadcasts`,
      });
    }
    const counted = await this.#write(record, {
      state: 'submitted',
      broadcastAttempts: record.broadcastAttempts + 1,
    });
    return this.#broadcast(counted);
  }

  async #trackPending(record: TxRecord): Promise<TxRecord> {
    const finding = await this.#inspect(record);
    switch (finding.kind) {
      case 'mined': {
        const head = await this.#blockNumber();
        return this.#write(record, {
          state: 'included',
          receipt: toReceiptInfo(finding.receipt),
          confirmations: confirmationsAt(head, finding.receipt.blockNumber),
        });
      }
      case 'known':
      case 'nonce-consumed':
        return record;
      case 'replaced':
        return this.#write(record, {
          state: 'replaced',
          lastError: 'Nonce consumed by a different transaction',
        });
      case 'not-found':
        // Acknowledged earlier, now gone (mempool eviction, node restart, reorg).
        return this.#rebroadcast(record);
    }
  }

  async #trackIncluded(record: TxRecord): Promise<TxRecord> {
    const previous = record.receipt;
    if (!previous || record.hash === null) {
      throw new TxflowError(`Included tx ${record.id} has no receipt`);
    }
    const hash = record.hash;
    const receipt = await this.#rpc('getTransactionReceipt', () =>
      this.#client.getTransactionReceipt(hash),
    );
    if (receipt?.blockHash !== previous.blockHash) {
      const reverted = await this.#write(record, {
        state: 'pending',
        receipt: null,
        confirmations: 0,
      });
      this.#events.emit('reorg', { record: reverted, previousReceipt: previous });
      return reverted;
    }
    const confirmations = confirmationsAt(await this.#blockNumber(), receipt.blockNumber);
    if (confirmations >= this.#confirmations) {
      const success = receipt.status === 'success';
      return this.#write(record, {
        state: success ? 'confirmed' : 'failed',
        confirmations,
        lastError: success ? null : 'Transaction reverted',
      });
    }
    if (confirmations === record.confirmations) return record;
    return this.#write(record, { confirmations });
  }

  /**
   * Looks a signed transaction up by hash, then by sender nonce. "replaced" is only reported when
   * the nonce was already used at a block buried under the confirmation depth, and our hash is
   * still absent after that check (so a transaction mined between the reads is not misjudged).
   */
  async #inspect(record: TxRecord): Promise<Finding> {
    const { hash, nonce } = record;
    if (hash === null || nonce === null) throw new TxflowError(`Tx ${record.id} is not signed`);
    const receipt = await this.#receipt(hash);
    if (receipt) return { kind: 'mined', receipt };
    const tx = await this.#rpc('getTransaction', () => this.#client.getTransaction(hash));
    if (tx) return { kind: 'known' };

    const finalBlock = (await this.#blockNumber()) - (this.#confirmations - 1);
    if (finalBlock >= 0 && (await this.#transactionCount(record.from, finalBlock)) > nonce) {
      const late = await this.#receipt(hash);
      return late ? { kind: 'mined', receipt: late } : { kind: 'replaced' };
    }
    if ((await this.#transactionCount(record.from, 'latest')) > nonce) {
      return { kind: 'nonce-consumed' };
    }
    return { kind: 'not-found' };
  }

  async #checkGaps(from: Address): Promise<void> {
    const gaps = await this.#nonces.findGaps(from);
    if (gaps.length === 0) return;
    this.#events.emit('nonce-gap', { from, nonces: gaps });
    if (!this.#fillNonceGaps) return;
    for (const nonce of gaps) {
      const filler = this.#newRecord(
        from,
        { to: from, value: 0n, data: '0x', metadata: { txflow: 'nonce-gap-fill' } },
        nonce,
      );
      await this.store.insert(filler);
      this.#events.emit('update', { record: filler, previousState: null });
      await this.#process(filler.id);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------------------------

  #newRecord(from: Address, request: TxRequest, nonce: number | null): TxRecord {
    const now = this.#now();
    return {
      id: this.#generateId(),
      idempotencyKey: request.idempotencyKey ?? null,
      chainId: this.#chainId,
      from,
      to: request.to ? lower(request.to) : null,
      value: request.value ?? 0n,
      data: request.data ?? '0x',
      gas: request.gas ?? null,
      maxFeePerGas: request.maxFeePerGas ?? null,
      maxPriorityFeePerGas: request.maxPriorityFeePerGas ?? null,
      nonce,
      hash: null,
      rawTransaction: null,
      state: 'created',
      broadcastAttempts: 0,
      receipt: null,
      confirmations: 0,
      lastError: null,
      metadata: request.metadata ?? {},
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
  }

  async #write(record: TxRecord, changes: TxChanges): Promise<TxRecord> {
    const next = await this.store.update(record.id, record.version, {
      ...changes,
      updatedAt: this.#now(),
    });
    this.#events.emit('update', { record: next, previousState: record.state });
    return next;
  }

  async #mustGet(id: string): Promise<TxRecord> {
    const record = await this.store.get(id);
    if (!record) throw new UnknownTxError(id);
    return record;
  }

  #rpc<T>(label: string, call: () => Promise<T>): Promise<T> {
    return guardRpc(label, this.#rpcTimeoutMs, call);
  }

  #blockNumber(): Promise<number> {
    return this.#rpc('getBlockNumber', () => this.#client.getBlockNumber());
  }

  #receipt(hash: Hex): Promise<ChainReceipt | null> {
    return this.#rpc('getTransactionReceipt', () => this.#client.getTransactionReceipt(hash));
  }

  #transactionCount(address: Address, block: BlockTag): Promise<number> {
    return this.#rpc('getTransactionCount', () => this.#client.getTransactionCount(address, block));
  }

  #reportError(error: unknown, txId?: string): void {
    const normalized = error instanceof Error ? error : new Error(String(error));
    this.#events.emit(
      'error',
      txId === undefined ? { error: normalized } : { error: normalized, txId },
    );
  }
}

function confirmationsAt(head: number, blockNumber: number): number {
  return Math.max(0, head - blockNumber + 1);
}

function positiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
  return value;
}
