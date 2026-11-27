import { beforeEach, describe, expect, it } from 'vitest';
import type { TxStore } from '../../src/index.js';
import {
  DuplicateTxError,
  IllegalTransitionError,
  NonceConflictError,
  VersionConflictError,
} from '../../src/index.js';
import { ALICE, BOB, txRecord } from '../helpers/fixtures.js';

/** Behavioural contract every TxStore must satisfy. */
export function describeStoreConformance(label: string, createStore: () => TxStore): void {
  describe(`${label} conformance`, () => {
    let store: TxStore;

    beforeEach(() => {
      store = createStore();
    });

    it('round-trips every field, including bigints, receipts and metadata', async () => {
      const record = txRecord({
        idempotencyKey: 'claim:1',
        value: 123_456_789_012_345_678_901_234_567_890n,
        gas: 21_000n,
        maxFeePerGas: 30_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        nonce: 7,
        hash: '0xabc',
        rawTransaction: '0xdef',
        state: 'included',
        broadcastAttempts: 2,
        receipt: { blockNumber: 10, blockHash: '0x01', status: 'success', gasUsed: 21_000n },
        confirmations: 1,
        lastError: 'timeout: x',
        metadata: { claimId: 'c-1', nested: { ok: true } },
      });
      await store.insert(record);
      expect(await store.get(record.id)).toEqual(record);
      expect(await store.getByIdempotencyKey('claim:1')).toEqual(record);
    });

    it('returns null for unknown ids and keys', async () => {
      expect(await store.get('missing')).toBeNull();
      expect(await store.getByIdempotencyKey('missing')).toBeNull();
    });

    it('rejects duplicate ids and idempotency keys', async () => {
      const first = txRecord({ idempotencyKey: 'k' });
      await store.insert(first);
      await expect(store.insert(first)).rejects.toBeInstanceOf(DuplicateTxError);
      await expect(store.insert(txRecord({ idempotencyKey: 'k' }))).rejects.toMatchObject({
        field: 'idempotencyKey',
      });
    });

    it('applies updates with compare-and-set on version', async () => {
      const record = txRecord();
      await store.insert(record);
      const next = await store.update(record.id, 1, { state: 'failed', lastError: 'boom' });
      expect(next).toMatchObject({ state: 'failed', lastError: 'boom', version: 2 });
      expect(await store.get(record.id)).toEqual(next);
    });

    it('rejects stale writes', async () => {
      const record = txRecord();
      await store.insert(record);
      await store.update(record.id, 1, { lastError: 'first' });
      await expect(store.update(record.id, 1, { lastError: 'stale' })).rejects.toBeInstanceOf(
        VersionConflictError,
      );
      await expect(store.update('missing', 1, {})).rejects.toBeInstanceOf(VersionConflictError);
      expect((await store.get(record.id))?.lastError).toBe('first');
    });

    it('enforces the state machine', async () => {
      const record = txRecord();
      await store.insert(record);
      await expect(store.update(record.id, 1, { state: 'confirmed' })).rejects.toBeInstanceOf(
        IllegalTransitionError,
      );
      expect((await store.get(record.id))?.state).toBe('created');
    });

    it('treats terminal records as immutable', async () => {
      const record = txRecord();
      await store.insert(record);
      await store.update(record.id, 1, { state: 'failed' });
      await expect(store.update(record.id, 2, { lastError: 'late' })).rejects.toBeInstanceOf(
        IllegalTransitionError,
      );
    });

    it('allows only one in-flight record per sender nonce', async () => {
      await store.insert(txRecord({ state: 'pending', nonce: 0, hash: '0x1' }));
      await expect(
        store.insert(txRecord({ state: 'submitted', nonce: 0, hash: '0x2' })),
      ).rejects.toBeInstanceOf(NonceConflictError);

      // A different sender, or a terminal record, may share the nonce.
      await store.insert(txRecord({ from: BOB, state: 'pending', nonce: 0 }));
      await store.insert(txRecord({ state: 'dropped', nonce: 0 }));

      const created = txRecord();
      await store.insert(created);
      await expect(
        store.update(created.id, 1, { state: 'submitted', nonce: 0, hash: '0x3' }),
      ).rejects.toBeInstanceOf(NonceConflictError);
    });

    it('frees a nonce once its holder reaches a terminal state', async () => {
      const holder = txRecord({ state: 'submitted', nonce: 3, hash: '0x1' });
      await store.insert(holder);
      await store.update(holder.id, 1, { state: 'dropped' });
      await store.insert(txRecord({ state: 'submitted', nonce: 3, hash: '0x2' }));
    });

    it('lists by state, sender and chain in insertion order', async () => {
      const a = txRecord({ state: 'pending', nonce: 0 });
      const b = txRecord({ from: BOB, state: 'pending', nonce: 0 });
      const c = txRecord({ state: 'confirmed', nonce: 1 });
      const d = txRecord({ chainId: 1 });
      for (const record of [a, b, c, d]) await store.insert(record);

      expect((await store.list()).map((r) => r.id)).toEqual([a.id, b.id, c.id, d.id]);
      expect((await store.list({ states: ['pending'] })).map((r) => r.id)).toEqual([a.id, b.id]);
      expect((await store.list({ from: ALICE, chainId: 31_337 })).map((r) => r.id)).toEqual([
        a.id,
        c.id,
      ]);
      expect(await store.list({ states: [] })).toEqual([]);
    });

    it('isolates stored records from caller mutation', async () => {
      const record = txRecord({ metadata: { tags: ['a'] } });
      await store.insert(record);
      (record.metadata as { tags: string[] }).tags.push('mutated');
      const loaded = await store.get(record.id);
      (loaded!.metadata as { tags: string[] }).tags.push('mutated');
      expect((await store.get(record.id))?.metadata).toEqual({ tags: ['a'] });
    });
  });
}
