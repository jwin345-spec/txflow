import type { Address, TxManagerOptions, TxRecord, TxStore } from '../../src/index.js';
import { MemoryTxStore, TxManager } from '../../src/index.js';
import type { SimulatedChainOptions } from '../../src/testing/index.js';
import { SimulatedChain } from '../../src/testing/index.js';

export const ALICE = '0x00000000000000000000000000000000000a11ce' as Address;
export const BOB = '0x0000000000000000000000000000000000000b0b' as Address;
export const RECIPIENT = '0x00000000000000000000000000000000000000ff' as Address;

let counter = 0;

export function txRecord(overrides: Partial<TxRecord> = {}): TxRecord {
  counter += 1;
  return {
    id: `tx-${counter}`,
    idempotencyKey: null,
    chainId: 31_337,
    from: ALICE,
    to: RECIPIENT,
    value: 10n ** 18n,
    data: '0x',
    gas: null,
    maxFeePerGas: null,
    maxPriorityFeePerGas: null,
    nonce: null,
    hash: null,
    rawTransaction: null,
    state: 'created',
    broadcastAttempts: 0,
    receipt: null,
    confirmations: 0,
    lastError: null,
    metadata: {},
    createdAt: 1_000,
    updatedAt: 1_000,
    version: 1,
    ...overrides,
  };
}

export interface Harness {
  chain: SimulatedChain;
  signer: ReturnType<SimulatedChain['createSigner']>;
  store: TxStore;
  manager: TxManager;
  errors: Error[];
  /** A fresh manager over the same store and chain: a process restart. */
  restart(overrides?: Partial<TxManagerOptions>): TxManager;
}

export function createHarness(
  options: {
    chain?: SimulatedChainOptions;
    manager?: Partial<TxManagerOptions>;
    store?: TxStore;
  } = {},
): Harness {
  const chain = new SimulatedChain(options.chain);
  const signer = chain.createSigner(ALICE);
  const store = options.store ?? new MemoryTxStore();
  const errors: Error[] = [];
  const build = (overrides: Partial<TxManagerOptions> = {}): TxManager => {
    const manager = new TxManager({
      store,
      client: chain.client,
      signers: [signer],
      chainId: chain.chainId,
      confirmations: 3,
      rpcTimeoutMs: 1_000,
      ...options.manager,
      ...overrides,
    });
    manager.on('error', ({ error }) => errors.push(error));
    return manager;
  };
  return { chain, signer, store, manager: build(), errors, restart: build };
}

/** Mines `blocks` blocks, then runs one manager pass. */
export async function mineAndTick(harness: Harness, blocks = 1, manager = harness.manager) {
  harness.chain.mine(blocks);
  await manager.tick();
}
