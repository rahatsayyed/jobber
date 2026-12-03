// defaultVerify (src/heal/land.ts): only NEW test failures block a landing; old ones that fail on the live checkout too are ignored.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { defaultVerify, failedTestKeys } from '../src/heal/land.js';
import type { Run } from '../src/platform/tmux.js';

const report = (failed: Array<[string, string]>): string => JSON.stringify({
  testResults: [...new Set(failed.map((f) => f[0]))].map((file) => ({
    name: `/x/tests/${file}`, status: 'failed',
    assertionResults: failed.filter((f) => f[0] === file).map((f) => ({ fullName: f[1], status: 'failed' })),
  })),
});

// A fake runner: tsc result, the worktree report and the live-checkout report come from the arguments.
function fakeRun(o: { tsc?: number; wt: Array<[string, string]>; base: Array<[string, string]> }): { run: Run; calls: string[] } {
  const calls: string[] = [];
  const run: Run = async (cmd, args, opts) => {
    if (args[0] === 'tsc') { calls.push('tsc'); return { stdout: '', code: o.tsc ?? 0 }; }
    const out = args.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
    const inBase = opts?.cwd === '/live';
    calls.push(inBase ? `vitest-base ${args.filter((a) => a.endsWith('.ts')).join(',')}` : 'vitest-wt');
    const failed = inBase ? o.base : o.wt;
    if (out) writeFileSync(out, report(failed));
    return { stdout: '', code: failed.length > 0 ? 1 : 0 };
  };
  return { run, calls };
}

describe('defaultVerify baseline compare', () => {
  it('parses failed tests and a failed suite', () => {
    const keys = failedTestKeys(JSON.stringify({ testResults: [{ name: '/a/b.test.ts', status: 'failed', assertionResults: [] }, { name: '/a/c.test.ts', status: 'failed', assertionResults: [{ fullName: 'x y', status: 'failed' }, { fullName: 'ok', status: 'passed' }] }] }));
    expect([...keys].sort()).toEqual(['b.test.ts :: <suite>', 'c.test.ts :: x y']);
    expect(failedTestKeys('not json').size).toBe(0);
  });

  it('passes when everything passes, without touching the live checkout', async () => {
    const { run, calls } = fakeRun({ wt: [], base: [] });
    expect((await defaultVerify(run, '/wt', '/live')).ok).toBe(true);
    expect(calls).toEqual(['tsc', 'vitest-wt']);
  });

  it('ignores a failure that also fails on the live checkout', async () => {
    const { run, calls } = fakeRun({ wt: [['a.test.ts', 'old one']], base: [['a.test.ts', 'old one']] });
    const r = await defaultVerify(run, '/wt', '/live');
    expect(r.ok).toBe(true);
    expect(r.tail).toMatch(/1 old failures ignored/);
    expect(calls[2]).toBe('vitest-base a.test.ts');
  });

  it('blocks a NEW failure, also in a file that has an old failure', async () => {
    const { run } = fakeRun({ wt: [['a.test.ts', 'old one'], ['a.test.ts', 'new one'], ['b.test.ts', 'new two']], base: [['a.test.ts', 'old one']] });
    const r = await defaultVerify(run, '/wt', '/live');
    expect(r.ok).toBe(false);
    expect(r.step).toBe('vitest');
    expect(r.tail).toMatch(/new failures \(2\)/);
    expect(r.tail).toMatch(/a\.test\.ts :: new one/);
  });

  it('blocks on a tsc error and never runs the tests', async () => {
    const { run, calls } = fakeRun({ tsc: 2, wt: [], base: [] });
    const r = await defaultVerify(run, '/wt', '/live');
    expect(r).toMatchObject({ ok: false, step: 'tsc' });
    expect(calls).toEqual(['tsc']);
  });

  it('blocks when the test run fails but its report is unreadable, or no live checkout is given', async () => {
    const bad: Run = async (_c, args) => (args[0] === 'tsc' ? { stdout: '', code: 0 } : { stdout: 'boom', code: 1 });
    expect((await defaultVerify(bad, '/wt', '/live')).ok).toBe(false);
    const { run } = fakeRun({ wt: [['a.test.ts', 'x']], base: [['a.test.ts', 'x']] });
    expect((await defaultVerify(run, '/wt')).ok).toBe(false);
  });
});
