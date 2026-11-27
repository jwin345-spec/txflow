import { describe, expect, it } from 'vitest';
import type { TxRecord } from '../src/index.js';
import { MemoryTxStore, TxManager } from '../src/index.js';
import { RECIPIENT, createHarness, mineAndTick } from './helpers/fixtures.js';

const transfer = { to: RECIPIENT, value: 1n };

describe('TxManager API', () => {
  it('returns the existing record for a repeated idempotency key', async () => {
    const h = createHarness();
    const [first, second] = await Promise.all([
      h.manager.send({ ...transfer, idempotencyKey: 'mint:7' }),
      h.manager.send({ ...transfer, idempotencyKey: 'mint:7' }),
    ]);
    expect(second.id).toBe(first.id);
    expect(h.signer.signCount).toBe(1);
    expect(await h.store.list()).toHaveLength(1);
  });

  it('subscribe delivers the snapshot, then every later version in order', async () => {
    const h = createHarness();
    const sent = await h.manager.send({ ...transfer, metadata: { claimId: 'c-9' } });
    const seen: TxRecord[] = [];
    h.manager.subscribe(sent.id, (record) => seen.push(record));
    await mineAndTick(h, 3);

    expect(seen.map((r) => r.state)).toEqual(['pending', 'included', 'confirmed']);
    expect(seen.map((r) => r.version)).toEqual(
      [...seen.map((r) => r.version)].sort((a, b) => a - b),
    );
    expect(seen[0]?.metadata).toEqual({ claimId: 'c-9' });

    // A browser refresh re-subscribes and immediately gets the persisted state.
    const late: TxRecord[] = [];
    h.manager.subscribe(sent.id, (record) => late.push(record));
    await new Promise((resolve) => setImmediate(resolve));
    expect(late.map((r) => r.state)).toEqual(['confirmed']);
  });

  it('subscribe does not deliver updates that are older than the snapshot', async () => {
    const h = createHarness();
    const sent = await h.manager.send(transfer);
    const seen: number[] = [];
    h.manager.subscribe(sent.id, (record) => seen.push(record.version));
    // An update racing the snapshot read is delivered once, in order.
    h.chain.mine();
    await h.manager.tick();
    expect(seen).toEqual([...new Set(seen)].sort((a, b) => a - b));
  });

  it('unsubscribe stops delivery', async () => {
    const h = createHarness();
    const sent = await h.manager.send(transfer);
    const seen: string[] = [];
    const off = h.manager.subscribe(sent.id, (record) => seen.push(record.state));
    await new Promise((resolve) => setImmediate(resolve));
    off();
    await mineAndTick(h, 3);
    expect(seen).toEqual(['pending']);
  });

  it('emits update events for every persisted change', async () => {
    const h = createHarness();
    const transitions: string[] = [];
    h.manager.on('update', ({ record, previousState }) => {
      transitions.push(`${previousState ?? '-'}>${record.state}`);
    });
    await h.manager.send(transfer);
    await mineAndTick(h, 3);
    expect(transitions).toEqual([
      '->created',
      'created>submitted',
      'submitted>pending',
      'pending>included',
      'included>confirmed',
    ]);
  });

  it('isolates throwing listeners from processing', async () => {
    const h = createHarness();
    h.manager.on('update', () => {
      throw new Error('listener bug');
    });
    const sent = await h.manager.send(transfer);
    expect(sent.state).toBe('pending');
    expect(h.errors.some((e) => e.message === 'listener bug')).toBe(true);
  });

  it('waitFor resolves when the transaction reaches a terminal state', async () => {
    const h = createHarness();
    const sent = await h.manager.send(transfer);
    const done = h.manager.waitFor(sent.id);
    await mineAndTick(h, 3);
    expect((await done).state).toBe('confirmed');
  });

  it('waitFor honours an abort signal', async () => {
    const h = createHarness();
    const sent = await h.manager.send(transfer);
    const controller = new AbortController();
    const waiting = h.manager.waitFor(sent.id, ['confirmed'], { signal: controller.signal });
    controller.abort(new Error('client went away'));
    await expect(waiting).rejects.toThrow('client went away');
  });

  it('validates configuration', () => {
    const h = createHarness();
    const base = { store: new MemoryTxStore(), client: h.chain.client, chainId: 1 };
    expect(() => new TxManager({ ...base, signers: [] })).toThrow(/signer/);
    expect(() => new TxManager({ ...base, signers: [h.signer], confirmations: 0 })).toThrow(
      RangeError,
    );
  });

  it('polls in the background between start and stop', async () => {
    const h = createHarness({ manager: { pollIntervalMs: 5 } });
    const sent = await h.manager.send(transfer);
    const done = h.manager.waitFor(sent.id);
    await h.manager.start();
    expect((await h.manager.get(sent.id))?.state).toBe('pending');
    h.chain.mine(3); // no explicit tick: the background loop picks this up
    expect((await done).state).toBe('confirmed');
    await h.manager.stop();
  });
});
