// tests/window-idle-stop.test.ts
// Step 2 of the lighter Jobber: on-demand worker windows (boards, sources, apply, fixer) are not started by `npm run up` and are
// stopped by the scheduler's upkeep tick when idle. Config fields, idleStopWindow and the upkeep wiring.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { idleStopWindow, loadManagerConfig, type ManagerConfig } from '../src/platform/manager.js';
import type { Run } from '../src/platform/tmux.js';
import { takeWindowLock } from '../src/platform/windowLock.js';
import { windowUpkeep } from '../src/scheduler/windowTick.js';

const NOW = Date.parse('2026-12-02T10:00:00Z');
const MIN = 60_000;

let root: string;
let claudeHome: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'win-idle-'));
  claudeHome = path.join(root, 'claude-home');
  mkdirSync(path.join(root, '.jobber'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const CONFIG = {
  session: 'Jobber',
  protected: ['manager', 'bridge', 'chat'],
  windows: {
    mail: { kind: 'worker' },
    boards: { kind: 'worker', on_demand: true, idle_stop_min: 15 },
    apply: { kind: 'worker', on_demand: true },
  },
};
const cfg = (): ManagerConfig => loadManagerConfig(JSON.stringify(CONFIG));

interface Win { name: string; activityMs: number }
function fake(wins: Win[]): { run: Run; calls: string[][]; wins: Win[] } {
  const f = { calls: [] as string[][], wins, run: undefined as unknown as Run };
  const winOf = (t: string): string => /:=?(.*)$/.exec(t)?.[1] ?? '';
  f.run = async (cmd, args) => {
    f.calls.push([cmd, ...args]);
    if (cmd !== 'tmux') return { stdout: '', code: 1 };
    const t = args[args.indexOf('-t') + 1] ?? '';
    switch (args[0]) {
      case 'has-session': return { stdout: '', code: 0 };
      case 'list-windows': return { stdout: wins.map((w, i) => `${i}|${w.name}|0|claude`).join('\n'), code: 0 };
      case 'display-message': {
        const w = wins.find((x) => x.name === winOf(t));
        if (!w) return { stdout: '', code: 1 };
        return { stdout: `${Math.floor(w.activityMs / 1000)}\n`, code: 0 };
      }
      case 'kill-window': {
        const i = wins.findIndex((x) => x.name === winOf(t));
        if (i >= 0) wins.splice(i, 1);
        return { stdout: '', code: 0 };
      }
      default: return { stdout: '', code: 0 };
    }
  };
  return f;
}
const d = (over: Record<string, unknown> = {}) => ({ root, killed: () => false, now: () => NOW, claudeHome, ...over });
const killed = (f: { calls: string[][] }): boolean => f.calls.some((c) => c[1] === 'kill-window');

describe('config fields', () => {
  it('accepts on_demand and idle_stop_min on a worker window', () => {
    const c = cfg();
    expect(c.windows.boards.on_demand).toBe(true);
    expect(c.windows.boards.idle_stop_min).toBe(15);
    expect(c.windows.mail.on_demand).toBeUndefined();
  });
  it('rejects bad values and non-worker windows', () => {
    const bad = (w: object): string => { try { loadManagerConfig(JSON.stringify({ ...CONFIG, windows: { x: w } })); return 'ok'; } catch (e) { return (e as Error).message; } };
    expect(bad({ kind: 'worker', on_demand: 'yes' })).toMatch(/on_demand must be true or false/);
    expect(bad({ kind: 'worker', idle_stop_min: 4 })).toMatch(/idle_stop_min must be an integer 5..240/);
    expect(bad({ kind: 'worker', idle_stop_min: 241 })).toMatch(/5..240/);
    expect(bad({ argv: ['bash', 'scripts/claude-session.sh'], on_demand: true })).toMatch(/worker fields but kind is not worker/);
  });
  it('the real config marks apply, boards, sources and fixer as on demand and the lanes that must stay warm as not', async () => {
    const { readFileSync } = await import('node:fs');
    const real = loadManagerConfig(readFileSync(path.resolve(__dirname, '..', 'config', 'manager-windows.json'), 'utf8'));
    for (const w of ['apply', 'boards', 'sources', 'fixer']) expect(real.windows[w].on_demand, w).toBe(true);
    for (const w of ['mail', 'linkedin', 'pipeline']) expect(real.windows[w].on_demand, w).toBeUndefined();
  });
});

describe('idleStopWindow', () => {
  it('stops an on-demand window that was idle longer than idle_stop_min', async () => {
    const f = fake([{ name: 'boards', activityMs: NOW - 20 * MIN }]);
    expect(await idleStopWindow(f.run, cfg(), {}, 'boards', d())).toMatchObject({ status: 'stopped' });
    expect(killed(f)).toBe(true);
  });
  it('leaves a recently active window alone', async () => {
    const f = fake([{ name: 'boards', activityMs: NOW - 3 * MIN }]);
    expect(await idleStopWindow(f.run, cfg(), {}, 'boards', d())).toEqual({ status: 'skipped', reason: 'active' });
    expect(killed(f)).toBe(false);
  });
  it('uses the default 15 minutes when idle_stop_min is not set', async () => {
    const f = fake([{ name: 'apply', activityMs: NOW - 10 * MIN }]);
    expect(await idleStopWindow(f.run, cfg(), {}, 'apply', d())).toEqual({ status: 'skipped', reason: 'active' });
    f.wins[0].activityMs = NOW - 16 * MIN;
    expect(await idleStopWindow(f.run, cfg(), {}, 'apply', d())).toMatchObject({ status: 'stopped' });
  });
  it('never touches a window that is not on demand', async () => {
    const f = fake([{ name: 'mail', activityMs: NOW - 600 * MIN }]);
    expect(await idleStopWindow(f.run, cfg(), {}, 'mail', d())).toEqual({ status: 'skipped', reason: 'not_on_demand' });
    expect(killed(f)).toBe(false);
  });
  it('skips while the dispatcher holds the window lock', async () => {
    const f = fake([{ name: 'boards', activityMs: NOW - 60 * MIN }]);
    const lock = takeWindowLock(root, 'boards', 'dispatch:boards');
    expect(await idleStopWindow(f.run, cfg(), {}, 'boards', d())).toEqual({ status: 'skipped', reason: 'busy' });
    lock?.release();
    expect(killed(f)).toBe(false);
  });
  it('does nothing while the kill switch is on, or when the window is absent', async () => {
    const f = fake([{ name: 'boards', activityMs: NOW - 60 * MIN }]);
    expect(await idleStopWindow(f.run, cfg(), {}, 'boards', d({ killed: () => true }))).toEqual({ status: 'skipped', reason: 'killed' });
    expect(await idleStopWindow(f.run, cfg(), {}, 'apply', d())).toEqual({ status: 'skipped', reason: 'absent' });
    expect(killed(f)).toBe(false);
  });
});

describe('windowUpkeep', () => {
  it('stops an idle on-demand window and does not recycle it; the warm lanes are untouched', async () => {
    const f = fake([{ name: 'boards', activityMs: NOW - 30 * MIN }, { name: 'mail', activityMs: NOW - 30 * MIN }]);
    const r = await windowUpkeep({
      root, env: {}, run: f.run, config: () => cfg(), killed: () => false, inQuiet: () => true,
      alert: async () => ({ ok: true }), now: () => NOW,
    });
    expect(r.stopped).toEqual(['boards']);
    expect(r.recycled).toEqual([]);
    expect(f.wins.map((w) => w.name)).toEqual(['mail']);
  });
});
