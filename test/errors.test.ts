import { describe, expect, it } from 'vitest';
import { ProviderError, classifyRpcError } from '../src/index.js';
import { guardRpc } from '../src/internal/guard.js';

describe('classifyRpcError', () => {
  it.each([
    ['already known', 'already-known', false],
    ['Known transaction: 0xabc', 'already-known', false],
    ['nonce too low: address 0x1, tx: 3 state: 5', 'nonce-too-low', false],
    ['replacement transaction underpriced', 'replacement-underpriced', false],
    ['insufficient funds for gas * price + value', 'insufficient-funds', false],
    ['execution reverted: Sold out', 'execution-reverted', false],
    ['intrinsic gas too low', 'rejected', false],
    ['transaction underpriced', 'rejected', false],
    ['The request took too long to respond.', 'unknown', true],
    ['request timed out', 'timeout', true],
    ['fetch failed', 'network', true],
    ['HTTP request failed. Status: 503', 'network', true],
    ['something nobody anticipated', 'unknown', true],
  ] as const)('maps %j to %s', (message, kind, ambiguous) => {
    const error = classifyRpcError(new Error(message));
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.kind).toBe(kind);
    expect(error.ambiguous).toBe(ambiguous);
  });

  it('looks through cause chains and details fields like viem errors carry', () => {
    const inner = Object.assign(new Error('RPC Request failed.'), { details: 'nonce too low' });
    const outer = new Error('Transaction failed', { cause: inner });
    expect(classifyRpcError(outer).kind).toBe('nonce-too-low');
  });

  it('classifies by error name, e.g. a TimeoutError', () => {
    const error = Object.assign(new Error('The request took too long'), { name: 'TimeoutError' });
    expect(classifyRpcError(error).kind).toBe('timeout');
  });

  it('passes ProviderErrors through and keeps the original as cause', () => {
    const original = new ProviderError('network', 'down');
    expect(classifyRpcError(original)).toBe(original);
    const wrapped = classifyRpcError('plain string');
    expect(wrapped.kind).toBe('unknown');
  });
});

describe('guardRpc', () => {
  it('turns a hanging call into a timeout ProviderError', async () => {
    const hang = () => new Promise<never>(() => undefined);
    await expect(guardRpc('getBlockNumber', 10, hang)).rejects.toMatchObject({
      kind: 'timeout',
      ambiguous: true,
    });
  });

  it('normalizes foreign errors and synchronous throws', async () => {
    await expect(
      guardRpc('send', 1_000, () => Promise.reject(new TypeError('fetch failed'))),
    ).rejects.toMatchObject({ kind: 'network' });
    await expect(
      guardRpc('send', 1_000, () => {
        throw new Error('nonce too low');
      }),
    ).rejects.toMatchObject({ kind: 'nonce-too-low' });
  });
});
