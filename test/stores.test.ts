import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryTxStore } from '../src/index.js';
import { SqliteTxStore } from '../src/store/sqlite.js';
import { describeStoreConformance } from './conformance/store-conformance.js';
import { txRecord } from './helpers/fixtures.js';

describeStoreConformance('MemoryTxStore', () => new MemoryTxStore());
describeStoreConformance('SqliteTxStore', () => new SqliteTxStore(new Database(':memory:')));

describe('SqliteTxStore', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('persists across database reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'txflow-'));
    dirs.push(dir);
    const file = join(dir, 'tx.db');
    const record = txRecord({ state: 'pending', nonce: 4, hash: '0xaa', rawTransaction: '0xbb' });

    const first = new Database(file);
    await new SqliteTxStore(first).insert(record);
    first.close();

    const second = new Database(file);
    const reopened = new SqliteTxStore(second);
    expect(await reopened.get(record.id)).toEqual(record);
    second.close();
  });

  it('rejects unsafe table names', () => {
    expect(() => new SqliteTxStore(new Database(':memory:'), { table: 'x; DROP' })).toThrow(
      TypeError,
    );
  });
});
