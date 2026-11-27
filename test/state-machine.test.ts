import { describe, expect, it } from 'vitest';
import type { TxState } from '../src/index.js';
import {
  IllegalTransitionError,
  TERMINAL_STATES,
  TRANSITIONS,
  assertTransition,
  canTransition,
  isTerminal,
} from '../src/index.js';

const ALL = Object.keys(TRANSITIONS) as TxState[];

describe('state machine', () => {
  it('follows the documented happy path', () => {
    const path: TxState[] = ['created', 'submitted', 'pending', 'included', 'confirmed'];
    for (let i = 1; i < path.length; i += 1) {
      expect(() => {
        assertTransition(path[i - 1]!, path[i]!);
      }).not.toThrow();
    }
  });

  it('allows a reorg to move an included transaction back to pending', () => {
    expect(canTransition('included', 'pending')).toBe(true);
  });

  it('allows rebroadcast from pending but never re-signing', () => {
    expect(canTransition('pending', 'submitted')).toBe(true);
    for (const from of ALL.filter((s) => s !== 'created')) {
      expect(canTransition(from, 'created')).toBe(false);
    }
  });

  it('treats confirmed, failed, replaced and dropped as terminal', () => {
    expect(ALL.filter(isTerminal).sort()).toEqual([...TERMINAL_STATES].sort());
    for (const from of TERMINAL_STATES) {
      for (const to of ALL) expect(canTransition(from, to)).toBe(false);
    }
  });

  it('throws IllegalTransitionError for every transition not in the table', () => {
    let illegal = 0;
    for (const from of ALL) {
      for (const to of ALL) {
        const allowed = from === to ? !isTerminal(from) : TRANSITIONS[from].includes(to);
        if (allowed) continue;
        illegal += 1;
        expect(() => {
          assertTransition(from, to, 'tx-1');
        }).toThrow(IllegalTransitionError);
      }
    }
    expect(illegal).toBeGreaterThan(40);
  });

  it('cannot skip straight to confirmed', () => {
    for (const from of ['created', 'submitted', 'pending'] as const) {
      expect(canTransition(from, 'confirmed')).toBe(false);
    }
  });
});
