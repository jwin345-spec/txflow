import { describe, expect, it } from 'vitest';
import type { TxEvents } from '../src/index.js';
import { RECIPIENT, createHarness, mineAndTick } from './helpers/fixtures.js';

const transfer = { to: RECIPIENT, value: 1n };

describe('confirmation tracking and reorgs', () => {
  it('counts confirmations without writing when nothing changed', async () => {
    const h = createHarness({ manager: { confirmations: 5 } });
    const sent = await h.manager.send(transfer);
    await mineAndTick(h);
    const included = await h.manager.get(sent.id);
    await h.manager.tick();
    expect((await h.manager.get(sent.id))?.version).toBe(included?.version);

    await mineAndTick(h, 3);
    expect(await h.manager.get(sent.id)).toMatchObject({ state: 'included', confirmations: 4 });
    await mineAndTick(h);
    expect((await h.manager.get(sent.id))?.state).toBe('confirmed');
  });

  it('moves an included transaction back to pending when its block is reorged out', async () => {
    const h = createHarness();
    const reorgs: TxEvents['reorg'][] = [];
    h.manager.on('reorg', (event) => reorgs.push(event));

    const sent = await h.manager.send(transfer);
    await mineAndTick(h);
    const included = await h.manager.get(sent.id);
    expect(included?.state).toBe('included');

    h.chain.reorg(1); // the transaction returns to the mempool
    await h.manager.tick();
    expect(await h.manager.get(sent.id)).toMatchObject({
      state: 'pending',
      receipt: null,
      confirmations: 0,
    });
    expect(reorgs).toHaveLength(1);
    expect(reorgs[0]?.previousReceipt).toEqual(included?.receipt);

    await mineAndTick(h);
    const reincluded = await h.manager.get(sent.id);
    expect(reincluded?.state).toBe('included');
    expect(reincluded?.receipt?.blockHash).not.toBe(included?.receipt?.blockHash);

    await mineAndTick(h, 2);
    expect((await h.manager.get(sent.id))?.state).toBe('confirmed');
    expect(h.chain.callCount('sendRawTransaction')).toBe(1);
  });

  it('detects a receipt that moved to a different block hash between polls', async () => {
    const h = createHarness();
    const states: string[] = [];
    const sent = await h.manager.send(transfer);
    await mineAndTick(h);
    const before = await h.manager.get(sent.id);
    h.manager.subscribe(sent.id, (record) => states.push(record.state));
    await new Promise((resolve) => setImmediate(resolve));

    h.chain.reorg(1);
    h.chain.mine(); // same height, same transaction, different block
    await h.manager.tick();

    const after = await h.manager.get(sent.id);
    expect(after?.state).toBe('included');
    expect(after?.receipt?.blockNumber).toBe(before?.receipt?.blockNumber);
    expect(after?.receipt?.blockHash).not.toBe(before?.receipt?.blockHash);
    expect(states).toEqual(['included', 'pending', 'included']);
  });

  it('rebroadcasts the same bytes when a reorg drops the transaction entirely', async () => {
    const h = createHarness();
    const sent = await h.manager.send(transfer);
    await mineAndTick(h, 2);

    h.chain.reorg(2, { dropTransactions: true });
    await h.manager.tick();
    expect(await h.manager.get(sent.id)).toMatchObject({ state: 'pending', broadcastAttempts: 2 });
    expect(h.chain.mempool.map((tx) => tx.hash)).toEqual([sent.hash]);

    await mineAndTick(h, 3);
    expect((await h.manager.get(sent.id))?.state).toBe('confirmed');
    expect(h.signer.signCount).toBe(1);
  });

  it('a reorg deeper than the confirmation depth is out of scope once confirmed', async () => {
    const h = createHarness({ manager: { confirmations: 2 } });
    const sent = await h.manager.send(transfer);
    await mineAndTick(h, 2);
    expect((await h.manager.get(sent.id))?.state).toBe('confirmed');
    h.chain.reorg(2);
    await h.manager.tick();
    // Terminal states are final by design; pick `confirmations` for the chain's reorg risk.
    expect((await h.manager.get(sent.id))?.state).toBe('confirmed');
  });
});
