import type { EIP1193RequestFn } from 'viem';
import { createPublicClient, custom, keccak256, parseTransaction } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { ProviderError } from '../src/index.js';
import { viemChainClient, viemSigner } from '../src/provider/viem.js';

// Anvil/Hardhat's first development key. It is public: never send real funds to it.
const DEV_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const HASH = `0x${'ab'.repeat(32)}` as const;

function clientFor(handler: (method: string, params: unknown) => unknown) {
  const request = (({ method, params }: { method: string; params?: unknown }) => {
    const result = handler(method, params);
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  }) as EIP1193RequestFn;
  return viemChainClient(createPublicClient({ transport: custom({ request }, { retryCount: 0 }) }));
}

describe('viemChainClient', () => {
  it('maps not-found transactions and receipts to null', async () => {
    const client = clientFor(() => null);
    expect(await client.getTransaction(HASH)).toBeNull();
    expect(await client.getTransactionReceipt(HASH)).toBeNull();
  });

  it('converts receipts and transaction counts', async () => {
    const client = clientFor((method, params) => {
      if (method === 'eth_getTransactionReceipt') {
        return {
          transactionHash: HASH,
          blockNumber: '0x10',
          blockHash: `0x${'cd'.repeat(32)}`,
          status: '0x0',
          gasUsed: '0x5208',
          logs: [],
          cumulativeGasUsed: '0x5208',
          effectiveGasPrice: '0x1',
          from: '0x0000000000000000000000000000000000000001',
          to: null,
          transactionIndex: '0x0',
          type: '0x2',
          logsBloom: `0x${'00'.repeat(256)}`,
          contractAddress: null,
        };
      }
      if (method === 'eth_getTransactionCount') {
        expect(params).toEqual(['0x0000000000000000000000000000000000000001', '0xa']);
        return '0x7';
      }
      return null;
    });
    expect(await client.getTransactionReceipt(HASH)).toEqual({
      transactionHash: HASH,
      blockNumber: 16,
      blockHash: `0x${'cd'.repeat(32)}`,
      status: 'reverted',
      gasUsed: 21_000n,
    });
    expect(await client.getTransactionCount('0x0000000000000000000000000000000000000001', 10)).toBe(
      7,
    );
  });

  it('normalizes RPC errors into ProviderError so viem errors do not leak', async () => {
    const client = clientFor((method) =>
      method === 'eth_sendRawTransaction'
        ? Object.assign(new Error('nonce too low'), { code: -32000 })
        : new Error('fetch failed'),
    );
    const send = client.sendRawTransaction('0x02');
    await expect(send).rejects.toBeInstanceOf(ProviderError);
    await expect(send).rejects.toMatchObject({ kind: 'nonce-too-low', ambiguous: false });
    await expect(client.getBlockNumber()).rejects.toMatchObject({ ambiguous: true });
  });
});

describe('viemSigner', () => {
  it('signs offline and returns the keccak hash of the raw bytes', async () => {
    const account = privateKeyToAccount(DEV_KEY);
    const signer = viemSigner(account);
    expect(signer.address).toBe(account.address.toLowerCase());

    const signed = await signer.signTransaction({
      chainId: 31_337,
      from: signer.address,
      to: '0x00000000000000000000000000000000000000ff',
      nonce: 3,
      value: 1n,
      data: '0x',
      gas: 21_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    });
    expect(signed.hash).toBe(keccak256(signed.raw));
    expect(parseTransaction(signed.raw)).toMatchObject({ nonce: 3, chainId: 31_337, value: 1n });
  });
});
