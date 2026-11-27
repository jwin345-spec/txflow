import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { TxEvents } from '../src/index.js';
import { TxManager } from '../src/index.js';
import { SqliteTxStore } from '../src/store/sqlite.js';
import { ALICE, BOB, RECIPIENT, createHarness, mineAndTick } from './helpers/fixtures.js';

const transfer = { to: RECIPIENT, value: 1n };

describe('restart recovery', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('resumes every in-flight transaction from SQLite after a crash and node restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'txflow-'));
    dirs.push(dir);
    const file = join(dir, 'tx.db');
    const db1 = new Database(file);
    const h = createHarness({ store: new SqliteTxStore(db1) });

    const a = await h.manager.send(transfer);
    h.chain.injectFault('sendRawTransaction', { kind: 'timeout' });
    const b = await h.manager.send(transfer);
    expect([a.state, b.state]).toEqual(['pending', 'submitted']);

    // Crash: the process dies, and the RPC node restarts with an empty mempool.
    db1.close();
    h.chain.clearMempool();

    const db2 = new Database(file);
    const manager = new TxManager({
      store: new SqliteTxStore(db2),
      client: h.chain.client,
      signers: [h.signer],
      chainId: h.chain.chainId,
      confirmations: 3,
    });
    await manager.start();
    await manager.stop();

    const recovered = await Promise.all([manager.get(a.id), manager.get(b.id)]);
    expect(recovered.map((r) => [r?.state, r?.nonce, r?.hash])).toEqual([
      ['pending', 0, a.hash],
      ['pending', 1, b.hash],
    ]);
    expect(h.signer.signCount).toBe(2); // recovery rebroadcast stored bytes; it never re-signed

    await mineAndTick(h, 3, manager);
    expect((await manager.get(a.id))?.state).toBe('confirmed');
    expect((await manager.get(b.id))?.state).toBe('confirmed');
    expect(h.chain.minedTransactions(ALICE).map((tx) => tx.nonce)).toEqual([0, 1]);

    const c = await manager.send(transfer);
    expect(c.nonce).toBe(2);
    db2.close();
  });

  it('a restarted manager continues nonces from the store, not from zero', async () => {
    const h = createHarness();
    await h.manager.send(transfer);
    await h.manager.send(transfer);
    // The node has not indexed the mempool yet and reports a stale pending count.
    h.chain.clearMempool();

    const manager = h.restart();
    const third = await manager.send(transfer);
    expect(third.nonce).toBe(2);
  });

  it('does not re-sign an intent that was persisted before the crash (idempotency key)', async () => {
    const h = createHarness();
    const first = await h.manager.send({ ...transfer, idempotencyKey: 'claim:42' });
    const manager = h.restart();
    const again = await manager.send({ ...transfer, idempotencyKey: 'claim:42' });
    expect(again.id).toBe(first.id);
    expect(h.signer.signCount).toBe(1);
  });

  it('refuses to start against a different chain', async () => {
    const h = createHarness();
    const manager = h.restart({ chainId: 1 });
    await expect(manager.start()).rejects.toThrow(/Chain id mismatch/);
  });
});

describe('nonce management', () => {
  it('allocates distinct sequential nonces to concurrent sends', async () => {
    const h = createHarness();
    const sent = await Promise.all(Array.from({ length: 5 }, () => h.manager.send(transfer)));
    expect(sent.map((r) => r.nonce).sort()).toEqual([0, 1, 2, 3, 4]);
    h.chain.mine();
    expect(h.chain.minedTransactions(ALICE)).toHaveLength(5);
  });

  it('keeps nonces independent per sender', async () => {
    const h = createHarness();
    const bob = h.chain.createSigner(BOB);
    const manager = h.restart({ signers: [h.signer, bob] });
    const a = await manager.send(transfer);
    const b = await manager.send({ ...transfer, from: BOB });
    expect([a.nonce, b.nonce]).toEqual([0, 0]);
    await expect(
      manager.send({ ...transfer, from: '0x000000000000000000000000000000000000dead' }),
    ).rejects.toThrow(/No signer/);
  });

  it('reports a nonce gap left by a dropped transaction and reuses the nonce', async () => {
    const h = createHarness({ manager: { maxBroadcastAttempts: 1 } });
    const gaps: TxEvents['nonce-gap'][] = [];
    h.manager.on('nonce-gap', (event) => gaps.push(event));

    const a = await h.manager.send(transfer);
    const b = await h.manager.send(transfer);
    h.chain.dropFromMempool(a.hash!);

    await h.manager.tick();
    expect((await h.manager.get(a.id))?.state).toBe('dropped');
    expect(gaps).toEqual([{ from: ALICE, nonces: [0] }]);
    expect(await h.manager.findNonceGaps(ALICE)).toEqual([0]);

    h.chain.mine();
    expect(h.chain.minedTransactions(ALICE)).toHaveLength(0); // b is stuck behind the gap

    const c = await h.manager.send(transfer);
    expect(c.nonce).toBe(0);
    await mineAndTick(h, 3);
    expect((await h.manager.get(b.id))?.state).toBe('confirmed');
    expect((await h.manager.get(c.id))?.state).toBe('confirmed');
  });

  it('fills a nonce gap with a zero-value self-transfer when enabled', async () => {
    const h = createHarness({ manager: { maxBroadcastAttempts: 1, fillNonceGaps: true } });
    const a = await h.manager.send(transfer);
    const b = await h.manager.send(transfer);
    h.chain.dropFromMempool(a.hash!);

    await h.manager.tick();
    const fillers = (await h.store.list()).filter((r) => r.metadata.txflow === 'nonce-gap-fill');
    expect(fillers).toHaveLength(1);
    expect(fillers[0]).toMatchObject({ nonce: 0, to: ALICE, value: 0n, state: 'pending' });

    await h.manager.tick();
    expect(await h.store.list()).toHaveLength(3); // no duplicate filler

    await mineAndTick(h, 3);
    expect((await h.manager.get(b.id))?.state).toBe('confirmed');
    expect((await h.manager.get(fillers[0]!.id))?.state).toBe('confirmed');
    expect(await h.manager.findNonceGaps(ALICE)).toEqual([]);
  });

  it('a gap left by a rebroadcast that was rejected is reused by the next send', async () => {
    const h = createHarness();
    const a = await h.manager.send(transfer);
    const b = await h.manager.send(transfer);
    const c = await h.manager.send(transfer);
    expect([a.nonce, b.nonce, c.nonce]).toEqual([0, 1, 2]);

    // The node evicts b; when txflow rebroadcasts it, the node now rejects it outright.
    h.chain.dropFromMempool(b.hash!);
    h.chain.injectFault('sendRawTransaction', {
      kind: 'rejected',
      message: 'intrinsic gas too low',
    });
    await h.manager.tick();
    expect((await h.manager.get(b.id))?.state).toBe('failed');
    expect(await h.manager.findNonceGaps(ALICE)).toEqual([1]);

    const d = await h.manager.send(transfer);
    expect(d.nonce).toBe(1);
    await mineAndTick(h, 3);
    for (const record of [a, c, d]) {
      expect((await h.manager.get(record.id))?.state).toBe('confirmed');
    }
  });
});
