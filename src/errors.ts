import type { TxState } from './types.js';

/** Base class for every error txflow throws. */
export class TxflowError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** A state change that the transaction state machine does not allow. */
export class IllegalTransitionError extends TxflowError {
  constructor(
    readonly from: TxState,
    readonly to: TxState,
    readonly txId?: string,
  ) {
    super(`Illegal transaction state transition ${from} -> ${to}${txId ? ` (tx ${txId})` : ''}`);
  }
}

/** A store write was based on a stale version of the record. */
export class VersionConflictError extends TxflowError {
  constructor(
    readonly txId: string,
    readonly expectedVersion: number,
    readonly actualVersion: number | null,
  ) {
    super(
      `Version conflict for tx ${txId}: expected ${expectedVersion}, found ${actualVersion ?? 'none'}`,
    );
  }
}

/** Another record with the same id or idempotency key already exists. */
export class DuplicateTxError extends TxflowError {
  constructor(
    readonly field: 'id' | 'idempotencyKey',
    readonly value: string,
  ) {
    super(`A transaction with ${field} "${value}" already exists`);
  }
}

/** Another in-flight record of the same sender already holds this nonce. */
export class NonceConflictError extends TxflowError {
  constructor(
    readonly from: string,
    readonly nonce: number,
  ) {
    super(`Nonce ${nonce} of ${from} is already held by another in-flight transaction`);
  }
}

export class UnknownTxError extends TxflowError {
  constructor(readonly txId: string) {
    super(`Unknown transaction ${txId}`);
  }
}

/**
 * Normalized failure categories for chain RPC calls.
 *
 * Ambiguous kinds (`timeout`, `network`, `unknown`) mean the request may or may not have taken
 * effect. For `sendRawTransaction` that is the dangerous case: the transaction might be in the
 * mempool even though the call failed.
 */
export type ProviderErrorKind =
  | 'timeout'
  | 'network'
  | 'unknown'
  | 'already-known'
  | 'nonce-too-low'
  | 'replacement-underpriced'
  | 'insufficient-funds'
  | 'execution-reverted'
  | 'rejected';

const AMBIGUOUS_KINDS: ReadonlySet<ProviderErrorKind> = new Set(['timeout', 'network', 'unknown']);

/** The only error type that crosses the chain-client boundary into txflow. */
export class ProviderError extends TxflowError {
  readonly ambiguous: boolean;

  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.ambiguous = AMBIGUOUS_KINDS.has(kind);
  }
}

const RULES: readonly (readonly [RegExp, ProviderErrorKind])[] = [
  [
    /already known|known transaction|already imported|alreadyknown|tx already in mempool/i,
    'already-known',
  ],
  [
    /nonce too low|nonce is too low|nonce has already been used|oldnonce|invalid nonce/i,
    'nonce-too-low',
  ],
  [
    /replacement transaction underpriced|replacement fee too low|replaceunderpriced/i,
    'replacement-underpriced',
  ],
  [/insufficient funds/i, 'insufficient-funds'],
  [/execution reverted|reverted/i, 'execution-reverted'],
  [
    /intrinsic gas too low|transaction underpriced|fee cap less than block base fee|max fee per gas less than block base fee|exceeds block gas limit|invalid sender|invalid signature|chain ?id mismatch|nonce too high|gas limit reached|tip higher than fee cap/i,
    'rejected',
  ],
  [/timed? ?out|timeout|etimedout|aborted|aborterror/i, 'timeout'],
  [
    /fetch failed|econnrefused|econnreset|enotfound|eai_again|socket hang up|network|http request failed|status:? 5\d\d|bad gateway|service unavailable|gateway timeout|rate limit|429/i,
    'network',
  ],
];

function collectMessages(error: unknown, depth = 0): string[] {
  if (depth > 5 || error === null || error === undefined) return [];
  if (typeof error === 'string') return [error];
  if (typeof error !== 'object') return [];
  const parts: string[] = [];
  const record = error as Record<string, unknown>;
  for (const key of ['name', 'shortMessage', 'message', 'details', 'code'] as const) {
    const value = record[key];
    if (typeof value === 'string' || typeof value === 'number') parts.push(String(value));
  }
  return parts.concat(collectMessages(record.cause, depth + 1));
}

/**
 * Maps an arbitrary error thrown by an RPC library into a `ProviderError`. Unrecognized errors
 * become `unknown`, which is treated as ambiguous: when in doubt, txflow reconciles instead of
 * assuming a send failed.
 */
export function classifyRpcError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const text = collectMessages(error).join(' | ');
  const match = RULES.find(([pattern]) => pattern.test(text));
  const kind = match?.[1] ?? 'unknown';
  const message = error instanceof Error ? error.message : text || 'Unknown RPC error';
  return new ProviderError(kind, message, { cause: error });
}
