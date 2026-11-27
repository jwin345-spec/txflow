# txflow

[![CI](https://github.com/jwin345-spec/txflow/actions/workflows/ci.yml/badge.svg)](https://github.com/jwin345-spec/txflow/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Reliable EVM transaction lifecycle management for application backends, in TypeScript. txflow
persists every transaction as an explicit state machine, reconciles ambiguous RPC outcomes
against the chain before it ever resends, tracks confirmations through reorgs, and allocates
nonces in a way that survives restarts.

## Why

A backend that sends transactions on behalf of users (mints, claims, payouts) has to keep two
systems in agreement: its own database and the chain. The naive version looks like this:

```ts
const hash = await wallet.sendTransaction(tx); // what if this throws?
await db.update(claim, { hash, status: 'sent' }); // what if the process dies first?
```

Each line hides a failure mode that shows up in production:

- **Timeout after broadcast.** The node accepted the transaction, but the response was lost.
  The caller sees an error and retries. A retry that signs again uses a new nonce, which makes it
  a second, independent transaction. The user is charged twice, or two NFTs are minted.
- **Crash between send and save.** The transaction is on-chain, but the database has no record
  of it, so the app shows the claim as unsent and someone presses the button again.
- **Mempool loss.** Nodes evict transactions and lose their mempool on restart. A
  transaction that was "pending" can disappear without an error.
- **Reorgs.** A receipt you have already shown to the user can disappear, or move to a different
  block.
- **Nonce drift.** An in-memory nonce counter is wrong after a restart. A transaction that never
  reached the chain leaves a gap, and every later transaction from that sender gets stuck
  behind it.
- **Refresh inconsistency.** The UI learns about status from whatever the last request
  returned, so a page refresh can show a different answer than the open tab does.

txflow handles these cases in a small library. It does not hide the chain behind a queue. It
gives you a persisted record per transaction, the rules for moving that record between states,
and the reconciliation logic that decides each move from fresh chain reads.

## The state machine

```mermaid
stateDiagram-v2
    [*] --> created: send()
    created --> submitted: nonce + sign, persist hash and raw bytes
    created --> failed: estimate shows revert
    submitted --> pending: RPC accepted / found by hash
    submitted --> failed: definitive rejection, tx not on chain
    submitted --> replaced: nonce used by another tx (final)
    submitted --> dropped: broadcasts exhausted
    pending --> included: receipt found
    pending --> submitted: vanished from mempool, rebroadcast same bytes
    pending --> replaced
    pending --> dropped
    included --> pending: reorg (receipt gone or block hash changed)
    included --> confirmed: N confirmations, success
    included --> failed: N confirmations, reverted
    confirmed --> [*]
    failed --> [*]
    replaced --> [*]
    dropped --> [*]
```

| State       | Meaning                                                                             |
| ----------- | ----------------------------------------------------------------------------------- |
| `created`   | Intent persisted. No nonce or signature yet.                                        |
| `submitted` | Signed. Nonce, hash and raw bytes are durable. The network has not acknowledged it. |
| `pending`   | Acknowledged (RPC accepted it, or it was found by hash). Waiting for inclusion.     |
| `included`  | In a block, with fewer than `confirmations` blocks on top. A reorg moves it back.   |
| `confirmed` | Succeeded, with `confirmations` blocks on top. Terminal.                            |
| `failed`    | Reverted (after confirmations), or rejected before it reached the chain. Terminal.  |
| `replaced`  | Its nonce was consumed by a different transaction, at confirmation depth. Terminal. |
| `dropped`   | The network kept losing it and `maxBroadcastAttempts` ran out. Terminal.            |

The state machine is enforced in two places: `assertTransition` in the manager, and again in
every store's `update` (see `applyChanges`). An illegal transition throws
`IllegalTransitionError`, and terminal records cannot be written to at all. No state leads back
to `created`, so an intent is signed at most once. Every later retry resends the same bytes.

## How reconciliation works

The key ordering is **sign, persist, then broadcast.** Before the first byte goes to the RPC, the
record already holds the nonce, the transaction hash and the raw signed bytes, and
`broadcastAttempts` already counts the attempt (a write-ahead log entry). After that:

1. **Send.** If the call succeeds, or the node answers `already known`, the record moves to
   `pending`.
2. **Any other outcome is reconciled before anything else happens.** That covers timeouts,
   network errors, unknown errors, `nonce too low` and `replacement underpriced`. txflow looks the
   transaction up:
   - **By hash:** a receipt means it was mined. A mempool entry means it was accepted. Either
     way the record moves to `pending`, with no second send.
   - **By sender nonce:** if the nonce was used at a block already `confirmations` deep and the
     hash is still absent (checked again after the nonce read, to cover a transaction mined
     between reads), another transaction took the slot, and the record moves to `replaced`. If
     the nonce was used only recently, txflow waits for the next pass.
   - **Neither:** after a definitive rejection (`insufficient funds`, `intrinsic gas too low`,
     ...) the record moves to `failed`. After an ambiguous error it stays `submitted`, and the
     next pass reconciles again before it does anything else.
3. **Rebroadcast only what is provably absent, and only the same bytes.** When a `submitted` or
   `pending` transaction cannot be found by hash or by nonce, txflow resends the stored raw
   transaction. A signed transaction can be included at most once, so resending it cannot
   double-spend. The worst case is an `already known` reply.

After a restart, `start()` runs this same pass over every non-terminal record. Restart recovery
is not a separate code path. It is the normal pass.

### Confirmations and reorgs

For an `included` transaction, every pass re-fetches the receipt by hash. If the receipt has
disappeared, or its `blockHash` differs from the stored one, the record moves back to `pending`
and a `reorg` event fires. The same pass then picks up the new receipt, or rebroadcasts if the
reorg dropped the transaction. A transaction becomes `confirmed` or `failed` once the receipt
block has `confirmations` blocks on top of it (counting the receipt block itself).

### Nonces

Nothing important lives in memory. For each allocation, txflow holds a per-sender lock and picks
the lowest nonce that is at least the chain's `pending` transaction count and not held by any
in-flight record in the store. Those two durable sources mean:

- After a restart, allocation continues where it left off. A node with an empty mempool cannot
  trick it into reusing a nonce, because in-flight records still hold theirs.
- A nonce freed by a transaction that never reached the chain (rejected, dropped) is reused by
  the next send, which fills the gap.
- The store enforces at most one in-flight record per `(chainId, from, nonce)`, so a second
  process that races the same sender gets a `NonceConflictError` instead of a duplicate.

On every pass, txflow also looks for **nonce gaps**: nonces below the highest in-flight one that
no in-flight record holds. These block every later transaction from that sender. It emits
`nonce-gap`, and with `fillNonceGaps: true` it sends a zero-value self-transfer at each missing
nonce.

## Quick start

```sh
npm install txflow viem better-sqlite3
```

```ts
import Database from 'better-sqlite3';
import { createPublicClient, encodeFunctionData, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { TxManager } from 'txflow';
import { SqliteTxStore } from 'txflow/sqlite';
import { viemChainClient, viemSigner } from 'txflow/viem';

const db = new Database('txflow.db');
db.pragma('journal_mode = WAL');

const manager = new TxManager({
  store: new SqliteTxStore(db),
  client: viemChainClient(
    createPublicClient({ chain: base, transport: http(process.env.RPC_URL) }),
  ),
  signers: [viemSigner(privateKeyToAccount(process.env.MINTER_KEY as `0x${string}`))],
  chainId: base.id,
  confirmations: 5,
});

manager.on('error', ({ error, txId }) => logger.warn({ err: error, txId }, 'txflow'));
await manager.start(); // reconciles anything left over from the last run, then polls

const tx = await manager.send({
  to: claimContract,
  data: encodeFunctionData({ abi, functionName: 'claim', args: [claimId] }),
  idempotencyKey: `claim:${claimId}`, // a retried HTTP request returns the same record
  metadata: { claimId },
});
// tx.state is 'pending', or 'submitted' while an ambiguous send is being reconciled.
```

Pushing status to a UI, for example over a WebSocket:

```ts
socket.on('watch', (txId: string) => {
  // Sends the persisted snapshot first, then every later version in order. A refreshed page
  // that subscribes again starts from the same state the open tab already has.
  const unsubscribe = manager.subscribe(txId, (record) => {
    socket.send(JSON.stringify({ id: record.id, state: record.state, version: record.version }));
  });
  socket.once('close', unsubscribe);
});
```

`npm run example` runs [`examples/ambiguous-send.ts`](./examples/ambiguous-send.ts) on the
simulated chain: a timeout after broadcast, a node restart and a reorg. The transaction is
signed once and mined once.

## API

| Export                                             | Purpose                                                                       |
| -------------------------------------------------- | ----------------------------------------------------------------------------- |
| `TxManager`                                        | `send`, `get`, `subscribe`, `waitFor`, `on`/`off`, `start`/`stop`, `tick`.    |
| `MemoryTxStore`                                    | In-process store for tests and prototypes.                                    |
| `SqliteTxStore` (`txflow/sqlite`)                  | `better-sqlite3`-backed store. Creates its table and indexes on construction. |
| `TxStore`                                          | Interface for custom stores. `test/conformance` defines the contract.         |
| `viemChainClient`, `viemSigner` (`txflow/viem`)    | Adapters for a viem public client and a viem local account.                   |
| `ChainClient`, `TxSigner`                          | The provider boundary. Implement these to use another RPC library or a KMS.   |
| `SimulatedChain` (`txflow/testing`)                | Deterministic in-memory chain: mine, reorg, drop, inject RPC faults.          |
| `NonceManager`                                     | Used internally; exported for inspection (`findGaps`, `heldNonces`).          |
| `assertTransition`, `canTransition`, `TRANSITIONS` | The state machine.                                                            |
| `ProviderError`, `classifyRpcError`                | Normalized RPC failures (`kind`, `ambiguous`).                                |

**`TxManager` options:** `store`, `client`, `signers`, `chainId` (required); `confirmations`
(3), `maxBroadcastAttempts` (5), `rpcTimeoutMs` (10 s, applied to every RPC call),
`pollIntervalMs` (4 s), `fillNonceGaps` (false), `now`, `generateId`.

**`send(request)`** takes `to`, `value`, `data`, optional `from` (defaults to the first signer),
`gas`/`maxFeePerGas`/`maxPriorityFeePerGas` (estimated when omitted), `idempotencyKey` and
JSON-serializable `metadata`. It resolves with the record as far as it got. It does not throw
for RPC trouble, because the intent is already durable and the next pass continues from there.

**Events:** `update` (every persisted change, with `previousState`), `reorg` (with
`previousReceipt`), `nonce-gap` (`from`, `nonces`), and `error` (RPC or store problems
encountered during processing). A listener that throws is isolated and reported on `error`.

**Provider boundary.** `ChainClient` returns `null` for not-found and throws only
`ProviderError`. The manager also wraps every call in its own deadline and classifies anything
that escapes, so a hanging or misbehaving client produces a `timeout` instead of a stuck
manager, and viem or fetch error classes never reach your code. `TxSigner` must sign
**without** broadcasting and return `{ raw, hash }`. That requirement is what lets the hash be
stored before the send.

## Testing

`npm test` runs the Vitest suite. There is no network and no real chain. It uses
`SimulatedChain`, which mines only when told to, keeps per-sender nonce ordering (transactions
above a gap stay queued), and can inject faults that fire before or after a call takes effect.
The hard cases each have a test:

- A timeout after broadcast does not re-sign or resend, including when the reconciliation reads
  fail too (`test/submission.test.ts`).
- Reorgs that remove a block, replace it at the same height, or drop the transaction
  (`test/confirmation.test.ts`).
- A crash plus a node restart with SQLite on disk. The new process resumes both an
  acknowledged and an ambiguous transaction without signing again (`test/recovery.test.ts`).
- Nonce gaps from dropped and rejected transactions: detection, reuse and filling
  (`test/recovery.test.ts`).
- One store conformance suite, run against both `MemoryTxStore` and `SqliteTxStore`
  (`test/conformance/store-conformance.ts`).

## Limitations

- **One process per sender.** Nonce allocation is serialized by an in-process lock. The store's
  uniqueness constraint turns a cross-process race into a `NonceConflictError` rather than a
  duplicate nonce, but it does not coordinate several managers sharing a key.
- **No fee bumping.** Rebroadcasts resend identical bytes. Speeding up or cancelling a stuck
  transaction with a higher fee (a replacement at the same nonce) is not implemented yet.
- **EIP-1559 only.** Legacy and blob transactions are not supported.
- **Local signing required.** The signer has to return signed bytes without broadcasting. viem
  JSON-RPC accounts (`eth_sendTransaction`) cannot be used. Local accounts and custom
  `toAccount` signers (KMS, HSM) can.
- **Terminal means final.** A reorg deeper than `confirmations` after a transaction was
  `confirmed` is not tracked. Choose `confirmations` for the chain's reorg risk.
- **`dropped` is a decision, not a fact.** It means txflow stopped rebroadcasting. If some node
  still holds the signed bytes, the transaction can still be mined later. The next transaction
  that reuses the nonce then competes with it, and the losing record ends up `replaced`, but the
  dropped record itself is not revisited.
- **Mempool visibility.** Some RPC providers never return mempool transactions from
  `eth_getTransactionByHash`. Against such providers, txflow rebroadcasts acknowledged
  transactions on each pass (harmless, but it counts toward `maxBroadcastAttempts`).
- **Polling.** Status advances on each pass (`pollIntervalMs`, or your own `tick()` calls),
  not through subscriptions to new blocks.
- **Definitive rejections fail fast.** `insufficient funds` on the first send marks the
  transaction `failed` instead of waiting for funds to arrive.
- The viem adapter is covered by unit tests against a mocked EIP-1193 transport. It has not been
  exercised against a live node in this repository's test suite.

## Requirements

Node.js 20 or later. `better-sqlite3` and `viem` are optional peer dependencies, needed only for
the `txflow/sqlite` and `txflow/viem` entry points. better-sqlite3 13 requires Node 22, so on
Node 20 use better-sqlite3 12, which is what this repository tests with.

## License

[MIT](./LICENSE)
