// tests/wake-start-diff-role-hash.test.ts
// The doctor said "running with old settings (role_hash)" for every wake window: role_hash is the role prompt hash that
// scripts/window-env.ts records, not an env value, so wakeStartDiff must not compare it with the environment.
import { describe, expect, it } from 'vitest';
import { wakeStartDiff, wakeStartValues } from '../src/scheduler/wakeWindowStart.js';

describe('wakeStartDiff', () => {
  it('ignores role_hash (not an env value)', () => {
    const env = { JOBBER_DRY_RUN: '' } as Record<string, string>;
    const rec = { ...wakeStartValues(env), role_hash: 'abc123', at: '2026-12-02T00:00:00Z' };
    expect(wakeStartDiff(rec, env)).toEqual([]);
  });

  it('still reports a changed env value', () => {
    const rec = { ...wakeStartValues({ JOBBER_DRY_RUN: '' }), role_hash: 'abc123' };
    expect(wakeStartDiff(rec, { JOBBER_DRY_RUN: '1' })).toEqual(['JOBBER_DRY_RUN']);
  });
});
