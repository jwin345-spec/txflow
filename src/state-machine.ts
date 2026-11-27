import { IllegalTransitionError } from './errors.js';
import type { TxState } from './types.js';

/**
 * Allowed state changes. Same-state writes (e.g. updating the confirmation count of an
 * `included` transaction) are allowed for every non-terminal state.
 */
export const TRANSITIONS: Readonly<Record<TxState, readonly TxState[]>> = {
  created: ['submitted', 'failed'],
  submitted: ['pending', 'failed', 'replaced', 'dropped'],
  pending: ['included', 'submitted', 'replaced', 'dropped'],
  included: ['pending', 'confirmed', 'failed'],
  confirmed: [],
  failed: [],
  replaced: [],
  dropped: [],
};

export const TERMINAL_STATES: readonly TxState[] = ['confirmed', 'failed', 'replaced', 'dropped'];

/** States in which the record holds a nonce that may still be used on-chain. */
export const NONCE_HOLDING_STATES: readonly TxState[] = ['submitted', 'pending', 'included'];

export const NON_TERMINAL_STATES: readonly TxState[] = ['created', ...NONCE_HOLDING_STATES];

export function isTerminal(state: TxState): boolean {
  return TRANSITIONS[state].length === 0;
}

export function canTransition(from: TxState, to: TxState): boolean {
  if (from === to) return !isTerminal(from);
  return TRANSITIONS[from].includes(to);
}

/** Throws `IllegalTransitionError` unless `from -> to` is allowed. */
export function assertTransition(from: TxState, to: TxState, txId?: string): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to, txId);
}
