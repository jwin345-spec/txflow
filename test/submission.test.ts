import { describe, expect, it } from 'vitest';
import type { ChainClient } from '../src/index.js';
import { ALICE, BOB, RECIPIENT, createHarness, mineAndTick } from './helpers/fixtures.js';

const transfer = { to: RECIPIENT, value: 1n };

describe('submission and reconciliation of ambiguous outcomes', () => {
  it('sends, tracks and confirms a transaction on the happy path', async () => {
    const h = createHarness();
    const sent = await h.manager.send(transfer);
    expect(sent).toMatchObject({
      state: 'pending',
      nonce: 0,
      broadcastAttempts: 1,
      lastError: null,
    });
    expect(sent.hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(sent.rawTransaction).not.toBeNull();

    await mineAndTick(h);
    expect(await h.manager.get(sent.id)).toMatchObject({ state: 'included', confirmations: 1 });

    await mineAndTick(h, 2);
    expect(await h.manager.get(sent.id)).toMatchObject({ state: 'confirmed', confirmations: 3 });
    expect(h.errors).toEqual([]);
  });

  it('does not double-submit when the send times out after the node accepted it', async () => {
    const h = createHarness();
    h.chain.injectFault('sendRawTransaction', { kind: 'timeout', afterEffect: true });

    const sent = await h.manager.send(transfer);

    // Reconciliation found the transaction by hash; nothing was re-signed or re-sent.
    expect(sent.state).toBe('pending');
    expect(h.signer.signCount).toBe(1);
    expect(h.chain.callCount('sendRawTransaction')).toBe(1);
    expect(h.chain.mempool).toHaveLength(1);

    await mineAndTick(h, 3);
    expect((await h.manager.get(sent.id))?.state).toBe('confirmed');
    expect(h.chain.minedTransactions(ALICE)).toHaveLength(1);
    expect(h.signer.signCount).toBe(1);
  });

  it('keeps an ambiguous send in submitted when reconciliation itself fails, and resolves it later', async () => {
    const h = createHarness();
    h.chain.injectFault('sendRawTransaction', { kind: 'timeout', afterEffect: true });
    h.chain.injectFault('getTransactionReceipt', { kind: 'network' });

    const sent = await h.manager.send(transfer);
    expect(sent.state).toBe('submitted');
    expect(sent.lastError).toMatch(/^timeout/);
    expect(h.errors.map((e) => e.message)).toEqual([expect.stringMatching(/network/)]);

    await h.manager.tick();
    expect((await h.manager.get(sent.id))?.state).toBe('pending');
    expect(h.chain.callCount('sendRawTransaction')).toBe(1);
    expect(h.signer.signCount).toBe(1);
  });

  it('notices a transaction that was mined while its send outcome was unknown', async () => {
    const h = createHarness();
    h.chain.injectFault('sendRawTransaction', { kind: 'network', afterEffect: true });
    h.chain.injectFault('getTransactionReceipt', { kind: 'timeout' });
    const sent = await h.manager.send(transfer);
    expect(sent.state).toBe('submitted');

    h.chain.mine();
    await h.manager.tick();
    expect(await h.manager.get(sent.id)).toMatchObject({ state: 'included', confirmations: 1 });
    expect(h.chain.callCount('sendRawTransaction')).toBe(1);
  });

  it('rebroadcasts the same signed bytes only after proving the transaction is absent', async () => {
    const h = createHarness();
    h.chain.injectFault('sendRawTransaction', { kind: 'timeout' }); // lost before the node saw it

    const sent = await h.manager.send(transfer);
    expect(sent.state).toBe('submitted');
    expect(h.chain.received).toHaveLength(0);
    // The send failed ambiguously; it waits for the next pass instead of retrying in a hot loop.
    expect(h.chain.callCount('sendRawTransaction')).toBe(1);

    await h.manager.tick();
    const after = await h.manager.get(sent.id);
    expect(after).toMatchObject({ state: 'pending', broadcastAttempts: 2, hash: sent.hash });
    expect(h.chain.received).toEqual([sent.rawTransaction]);
    expect(h.signer.signCount).toBe(1);

    // Reconciliation reads happened before the second broadcast.
    expect(h.chain.callCount('getTransaction')).toBeGreaterThanOrEqual(2);
  });

  it('treats "already known" as an acknowledgement', async () => {
    const h = createHarness();
    h.chain.injectFault('sendRawTransaction', { kind: 'already-known' });
    const sent = await h.manager.send(transfer);
    expect(sent.state).toBe('pending');
  });

  it('fails a definitive rejection without consuming the nonce', async () => {
    const h = createHarness();
    h.chain.injectFault('sendRawTransaction', { kind: 'insufficient-funds' });
    const rejected = await h.manager.send(transfer);
    expect(rejected).toMatchObject({ state: 'failed', nonce: 0 });
    expect(rejected.lastError).toMatch(/^insufficient-funds/);

    const next = await h.manager.send(transfer);
    expect(next).toMatchObject({ state: 'pending', nonce: 0 });
  });

  it('marks a transaction replaced only once another transaction used its nonce at depth', async () => {
    const h = createHarness();
    h.chain.injectFault('sendRawTransaction', { kind: 'timeout' });
    const sent = await h.manager.send(transfer);
    // Another wallet holding the same key uses nonce 0 first.
    h.chain.submitExternal({ from: ALICE, to: BOB, nonce: 0 });

    await mineAndTick(h);
    // Nonce consumed but not yet final: wait, and do not rebroadcast.
    expect((await h.manager.get(sent.id))?.state).toBe('submitted');
    expect(h.chain.callCount('sendRawTransaction')).toBe(1);

    await mineAndTick(h, 2);
    expect(await h.manager.get(sent.id)).toMatchObject({ state: 'replaced' });

    const next = await h.manager.send(transfer);
    expect(next.nonce).toBe(1);
  });

  it('fails when gas estimation shows the call would revert, before signing', async () => {
    const h = createHarness();
    h.chain.injectFault('estimateGas', {
      kind: 'execution-reverted',
      message: 'execution reverted: sold out',
    });
    const sent = await h.manager.send({ ...transfer, data: '0x1234' });
    expect(sent).toMatchObject({ state: 'failed', nonce: null, hash: null });
    expect(h.signer.signCount).toBe(0);
  });

  it('keeps the intent in created when preparation hits a transient RPC error', async () => {
    const h = createHarness();
    h.chain.injectFault('estimateFees', { kind: 'timeout' });
    const sent = await h.manager.send(transfer);
    expect(sent.state).toBe('created');
    expect(h.signer.signCount).toBe(0);

    await h.manager.tick();
    expect(await h.manager.get(sent.id)).toMatchObject({ state: 'pending', nonce: 0 });
  });

  it('normalizes a hanging provider into a timeout instead of blocking', async () => {
    const h = createHarness();
    const hanging: ChainClient = {
      ...h.chain.client,
      sendRawTransaction: () => new Promise(() => undefined),
    };
    const manager = h.restart({ client: hanging, rpcTimeoutMs: 20 });
    const sent = await manager.send(transfer);
    expect(sent.state).toBe('submitted');
    expect(sent.lastError).toMatch(/^timeout: sendRawTransaction timed out/);
  });

  it('reverted transactions end as failed after the confirmation depth', async () => {
    const h = createHarness({ chain: { revertIf: (tx) => tx.data === '0xbad0' } });
    const sent = await h.manager.send({ ...transfer, data: '0xbad0', gas: 50_000n });
    await mineAndTick(h, 3);
    const record = await h.manager.get(sent.id);
    expect(record).toMatchObject({ state: 'failed', lastError: 'Transaction reverted' });
    expect(record?.receipt?.status).toBe('reverted');
  });
});
