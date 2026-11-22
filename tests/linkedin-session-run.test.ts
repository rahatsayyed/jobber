// LinkedIn session-run mode (src/scheduler/linkedinSession.ts): fake clock, fake dispatcher, in-memory db. Nothing touches LinkedIn, no tmux, no claude.
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { loadOutreachConfig } from '../src/outreach/config.js';
import { loadTuning } from '../src/outreach/tuning.js';
import { haltPlatform, recordEvent } from '../src/outreach/limits.js';
import { upsertPerson } from '../src/outreach/people.js';
import type { DriverDeps } from '../src/scheduler/driver.js';
import type { Notice } from '../src/scheduler/notify.js';
import { writeDripRequest, readRefusal } from '../src/scheduler/dripRequest.js';
import {
  linkedinDripStatus, loadLinkedinDripConfig, renderLinkedinDripLines, LI_STATE_INBOX_AT,
} from '../src/scheduler/linkedinDrip.js';
import { linkedinLaneLoop, linkedinSessionTick } from '../src/scheduler/linkedinSession.js';
import { renderDripStatus } from '../src/telegram/drip.js';
import {
  LI_SESSION_LAST, LI_SESSION_NEXT_AT, LI_SESSION_RUN, readSessionLast, readSessionRun, type SessionRunRecord,
} from '../src/scheduler/linkedinSessionConfig.js';
import { getState, listRuns, setState } from '../src/scheduler/runLog.js';
import type { DispatchInput, DispatchResult, WindowDispatcher } from '../src/scheduler/windowDispatch.js';

const NOON_IST = new Date('2026-10-15T08:00:00.000Z'); // 13:30 IST, inside the active hours 09:30-20:30
const LATE = new Date('2026-10-15T14:59:00.000Z'); // 20:29 IST, one minute before the active hours end
const DAY = 86400_000;
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true }); });

class FakeDispatcher {
  inputs: DispatchInput[] = [];
  at: number[] = [];
  finished: string[] = [];
  onDispatch: (n: number, i: DispatchInput) => DispatchResult | void = () => undefined;
  constructor(private readonly clock: () => number) {}
  async dispatch(i: DispatchInput): Promise<DispatchResult> {
    this.inputs.push(i);
    this.at.push(this.clock());
    return this.onDispatch(this.inputs.length, i) ?? { status: 'ok', stopReason: 'end_turn', summary: '', toolCalls: 1, runId: `w-run-${this.inputs.length}` };
  }
  async finish(id: string): Promise<{ cleared: boolean }> { this.finished.push(id); return { cleared: true }; }
}

function setup(opts: { start?: Date; env?: NodeJS.ProcessEnv; rng?: () => number; db?: ReturnType<typeof openDb>; stopExists?: () => boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'li-sess-'));
  dirs.push(dir);
  let t = (opts.start ?? NOON_IST).getTime();
  const env = opts.env ?? {};
  const notices: Notice[] = [];
  const tg: { topic: string; text: string; silent?: boolean }[] = [];
  const db = opts.db ?? openDb(':memory:');
  const fake = new FakeDispatcher(() => t);
  const d: DriverDeps = {
    db, now: () => new Date(t), rng: opts.rng ?? (() => 0), sleep: async (ms) => { t += ms; },
    cfg: loadOutreachConfig(env), tuning: loadTuning(env), env,
    lockRoot: join(dir, 'locks'), stopFile: join(dir, 'STOP'), projectRoot: dir,
    notifier: { notify: async (n) => void notices.push(n) },
    tg: async (topic, text, o) => void tg.push({ topic, text, silent: o?.silent }),
    newRunId: (() => { let i = 0; return () => `lisess${String(++i).padStart(6, '0')}`; })(),
    control: opts.stopExists ? { exists: opts.stopExists, read: () => 'stop it' } : undefined,
    windows: fake as unknown as WindowDispatcher,
  };
  return { d, db, dir, fake, notices, tg, advance: (ms: number) => void (t += ms), now: () => new Date(t), t0: t };
}
type S = ReturnType<typeof setup>;

const person = (s: S, slug: string): number => {
  const id = upsertPerson(s.db, { platform: 'linkedin', profileKey: `linkedin.com/in/${slug}`, name: `Person ${slug}`, headline: 'Recruiter at Acme', company: 'Acme', category: 'recruiter' });
  s.db.prepare('UPDATE contact_state SET stage = ?, cycle_started_at = ? WHERE person_id = ?').run('active', new Date(s.now().getTime() - 30 * DAY).toISOString(), id);
  return id;
};
/** A connected person whose first DM (role_ask) is due. */
const dmDue = (s: S, slug: string): void => {
  const id = person(s, slug);
  s.db.prepare("INSERT INTO touches (person_id, kind, idempotency_key, status, sent_at) VALUES (?, 'connect', ?, 'sent', ?)").run(id, `c-${slug}`, new Date(s.now().getTime() - 10 * DAY).toISOString());
  s.db.prepare("INSERT INTO connections (profile_url, status) VALUES (?, 'connected')").run(`https://www.linkedin.com/in/${slug}`);
};
const dmsDue = (s: S, n: number): void => { for (let i = 0; i < n; i++) dmDue(s, `p${i}`); };
const inboxRead = (s: S): void => setState(s.db, LI_STATE_INBOX_AT, s.now().toISOString(), s.now());
const runs = (s: S) => listRuns(s.db, 50).filter((r) => r.trigger === 'linkedin_session');

describe('session config', () => {
  it('defaults: session mode, 35 min, 20 to 90 s, break 30 to 60 min', () => {
    const c = loadLinkedinDripConfig({});
    expect(c).toMatchObject({ mode: 'session', problems: [], session: { runMin: 35, itemGapMinSec: 20, itemGapMaxSec: 90, breakMinMin: 30, breakMaxMin: 60 } });
    expect(loadLinkedinDripConfig({ LINKEDIN_DRIP_MODE: ' TICK ' }).mode).toBe('tick');
  });
  it('bad_config: an invalid value is a problem in session mode (run length outside 10..60, min above max, bad mode)', () => {
    expect(loadLinkedinDripConfig({ LINKEDIN_SESSION_RUN_MIN: '5' }).problems.join()).toMatch(/LINKEDIN_SESSION_RUN_MIN/);
    expect(loadLinkedinDripConfig({ LINKEDIN_SESSION_RUN_MIN: '61' }).problems.length).toBe(1);
    expect(loadLinkedinDripConfig({ LINKEDIN_SESSION_ITEM_GAP_MIN_SEC: '90', LINKEDIN_SESSION_ITEM_GAP_MAX_SEC: '20' }).problems.join()).toMatch(/ITEM_GAP_MIN_SEC must not exceed/);
    expect(loadLinkedinDripConfig({ LINKEDIN_SESSION_BREAK_MIN_MIN: '60', LINKEDIN_SESSION_BREAK_MAX_MIN: '30' }).problems.join()).toMatch(/BREAK_MIN_MIN must not exceed/);
    expect(loadLinkedinDripConfig({ LINKEDIN_DRIP_MODE: 'burst' }).problems.join()).toMatch(/LINKEDIN_DRIP_MODE/);
    expect(loadLinkedinDripConfig({ LINKEDIN_SESSION_RUN_MIN: '35', LINKEDIN_SESSION_ITEM_GAP_MIN_SEC: '5' }).problems).toEqual([]);
  });
  it('tick mode ignores the session keys (a stale bad value does not stop the old behaviour)', () => {
    expect(loadLinkedinDripConfig({ LINKEDIN_DRIP_MODE: 'tick', LINKEDIN_SESSION_RUN_MIN: '5' }).problems).toEqual([]);
  });
  it('the session tick does nothing with a bad config, when off, or in tick mode', async () => {
    const bad = setup({ env: { LINKEDIN_SESSION_RUN_MIN: '5' } });
    expect(await linkedinSessionTick(bad.d)).toMatchObject({ status: 'skipped', reason: 'bad_config' });
    const off = setup({ env: { LINKEDIN_DRIP: 'false' } });
    expect(await linkedinSessionTick(off.d)).toMatchObject({ status: 'skipped', reason: 'disabled' });
    const tick = setup({ env: { LINKEDIN_DRIP_MODE: 'tick' } });
    expect(await linkedinSessionTick(tick.d)).toMatchObject({ status: 'skipped', reason: 'not_session_mode' });
    expect(bad.fake.inputs.length + off.fake.inputs.length + tick.fake.inputs.length).toBe(0);
  });
});

describe('a session run', () => {
  it('does several items in one run with small random gaps inside the bounds, one scheduler_runs row, start and end notices', async () => {
    const s = setup({ rng: () => 0.5 });
    inboxRead(s);
    dmsDue(s, 3);
    const r = await linkedinSessionTick(s.d);
    expect(r).toMatchObject({ status: 'ran', reason: 'queue_empty' });
    expect(s.fake.inputs).toHaveLength(3);
    for (const i of s.fake.inputs) expect(i).toMatchObject({ window: 'linkedin', lane: 'linkedin', trigger: 'linkedin_drip', item: { operator: 'linkedin-operator', kind: 'dm', quota: 1 } });
    const gaps = s.fake.at.slice(1).map((x, k) => (x - (s.fake.at[k] as number)) / 1000);
    expect(gaps).toHaveLength(2);
    for (const g of gaps) { expect(g).toBeGreaterThanOrEqual(20); expect(g).toBeLessThanOrEqual(90); expect(g).toBe(55); }
    expect(s.fake.finished).toHaveLength(3); // one finish() (the /clear) per item, as today
    const rows = runs(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'ok', stop_reason: 'queue_empty', window: 'linkedin' });
    expect(JSON.parse(rows[0]?.summary as string)).toMatchObject({ counts: { dm: 3 }, failed: 0, end_reason: 'queue_empty' });
    expect(readSessionRun(s.db)).toBeNull();
    expect(readSessionLast(s.db)).toMatchObject({ end_reason: 'queue_empty', counts: { dm: 3 } });
    expect(s.tg.filter((m) => m.topic === 'linkedin' && /session run (started|ended)/.test(m.text))).toHaveLength(2);
    expect(s.tg.filter((m) => /session run/.test(m.text)).every((m) => m.silent === true)).toBe(true);
    expect(s.tg.find((m) => /session run ended/.test(m.text))?.text).toMatch(/dm 3/);
  });

  it('stops at the time budget (LINKEDIN_SESSION_RUN_MIN) and starts the break', async () => {
    const s = setup({ env: { LINKEDIN_SESSION_RUN_MIN: '10', LINKEDIN_SESSION_ITEM_GAP_MIN_SEC: '90', LINKEDIN_SESSION_ITEM_GAP_MAX_SEC: '90' } });
    inboxRead(s);
    dmsDue(s, 20);
    const r = await linkedinSessionTick(s.d);
    expect(r).toMatchObject({ status: 'ran', reason: 'time_budget' });
    const n = s.fake.inputs.length;
    expect(n).toBeGreaterThan(5);
    expect(n).toBeLessThan(9);
    expect(((s.fake.at[n - 1] as number) - s.t0) / 1000).toBeLessThan(600);
    expect(s.fake.at.every((x) => x - s.t0 < 10 * 60_000)).toBe(true);
    // break: rng 0 gives the 30 minute minimum
    expect(Date.parse(getState(s.db, LI_SESSION_NEXT_AT) as string)).toBe(s.now().getTime() + 30 * 60_000);
  });

  it('re-checks the halt before every item and stops on the first one', async () => {
    const s = setup();
    inboxRead(s);
    dmsDue(s, 6);
    s.fake.onDispatch = (n) => { if (n === 2) haltPlatform(s.db, 'linkedin', 'checkpoint', s.now()); };
    const r = await linkedinSessionTick(s.d);
    expect(r).toMatchObject({ status: 'ran', reason: 'halted' });
    expect(s.fake.inputs).toHaveLength(2);
    expect(runs(s)[0]).toMatchObject({ stop_reason: 'halted' });
  });

  it('re-checks the kill switch before every item (killed run row)', async () => {
    let killed = false;
    const s = setup({ stopExists: () => killed });
    inboxRead(s);
    dmsDue(s, 6);
    s.fake.onDispatch = (n) => { if (n === 2) killed = true; };
    const r = await linkedinSessionTick(s.d);
    expect(r).toMatchObject({ status: 'ran', reason: 'killed' });
    expect(s.fake.inputs).toHaveLength(2);
    expect(runs(s)[0]).toMatchObject({ status: 'killed' });
  });

  it('re-checks the daily message ceiling before every item (the picker offers no DM once it is full)', async () => {
    const s = setup({ env: { LINKEDIN_MAX_MESSAGES_PER_DAY: '2' } });
    inboxRead(s);
    dmsDue(s, 6);
    s.fake.onDispatch = () => { recordEvent(s.db, 'linkedin_message', s.now()); };
    const r = await linkedinSessionTick(s.d);
    expect(r).toMatchObject({ status: 'ran', reason: 'queue_empty' });
    expect(s.fake.inputs).toHaveLength(2);
  });

  it('re-checks LINKEDIN_ACTIVE_HOURS before every item (the run ends when the hours close mid-run)', async () => {
    const s = setup({ start: LATE, env: { LINKEDIN_SESSION_ITEM_GAP_MIN_SEC: '90', LINKEDIN_SESSION_ITEM_GAP_MAX_SEC: '90' } });
    inboxRead(s);
    dmsDue(s, 6);
    const r = await linkedinSessionTick(s.d);
    expect(r).toMatchObject({ status: 'ran', reason: 'outside_active_hours' });
    expect(s.fake.inputs).toHaveLength(1);
  });

  it('a usage limit ends the run and sets the backoff', async () => {
    const s = setup({ env: { USAGE_LIMIT_BACKOFF_MIN: '60' } });
    inboxRead(s);
    dmsDue(s, 4);
    s.fake.onDispatch = () => ({ status: 'usage_limit', stopReason: 'usage_limit', summary: '', toolCalls: 0, runId: 'w1' });
    const r = await linkedinSessionTick(s.d);
    expect(r).toMatchObject({ status: 'ran', reason: 'usage_limit' });
    expect(s.fake.inputs).toHaveLength(1);
    expect(runs(s)[0]).toMatchObject({ status: 'usage_limit' });
    expect(getState(s.db, 'usage_backoff_until')).not.toBeNull();
  });

  it('three failed items in a row end the run', async () => {
    const s = setup();
    inboxRead(s);
    dmsDue(s, 8);
    s.fake.onDispatch = (n) => ({ status: 'failed', stopReason: 'failed', summary: '', toolCalls: 1, runId: `w${n}` });
    const r = await linkedinSessionTick(s.d);
    expect(r).toMatchObject({ status: 'ran', reason: 'too_many_failures' });
    expect(s.fake.inputs).toHaveLength(3);
    expect(r.summary?.failed).toBe(3);
    expect(s.tg.find((m) => /session run ended/.test(m.text))?.text).toMatch(/⚠️/);
  });

  it('window unavailable (nothing typed): the item stays due, the run ends, the break starts', async () => {
    const s = setup();
    dmsDue(s, 2);
    s.fake.onDispatch = () => ({ status: 'unavailable', stopReason: 'busy', summary: '', toolCalls: 0, runId: '' });
    const r = await linkedinSessionTick(s.d);
    expect(r.status).toBe('ran');
    expect(r.reason).toMatch(/^window_unavailable/);
    expect(s.fake.inputs).toHaveLength(1);
    expect(getState(s.db, LI_STATE_INBOX_AT)).toBe(''); // never stamped: the inbox read is still due
    expect(runs(s)[0]).toMatchObject({ status: 'incomplete' });
  });

  it('an empty queue starts no run (no row, no notice, no break)', async () => {
    const s = setup();
    inboxRead(s);
    expect(await linkedinSessionTick(s.d)).toMatchObject({ status: 'skipped', reason: 'nothing_to_do' });
    expect(runs(s)).toHaveLength(0);
    expect(s.tg).toHaveLength(0);
    expect(getState(s.db, LI_SESSION_NEXT_AT)).toBeNull();
  });
});

describe('break and restart', () => {
  it('the break timer survives a restart: a new daemon over the same database waits, then runs again', async () => {
    const db = openDb(':memory:');
    const a = setup({ db });
    inboxRead(a);
    dmsDue(a, 2);
    expect(await linkedinSessionTick(a.d)).toMatchObject({ status: 'ran' });
    const next = Date.parse(getState(db, LI_SESSION_NEXT_AT) as string);
    expect(next).toBeGreaterThan(a.now().getTime());
    // "restart": a fresh deps object (new clock, new dispatcher), same db
    const b = setup({ db, start: new Date(a.now().getTime() + 10 * 60_000) });
    for (let k = 0; k < 3; k++) dmDue(b, `q${k}`);
    expect(await linkedinSessionTick(b.d)).toMatchObject({ status: 'skipped', reason: 'break' });
    expect(b.fake.inputs).toHaveLength(0);
    b.advance(next - b.now().getTime() + 1000);
    inboxRead(b);
    expect(await linkedinSessionTick(b.d)).toMatchObject({ status: 'ran' });
    expect(b.fake.inputs.length).toBeGreaterThan(0);
  });

  it('a run record left by a dead process is closed as crashed and the break starts', async () => {
    const s = setup();
    inboxRead(s);
    const rec: SessionRunRecord = { run_id: 'dead01', started_at: new Date(s.now().getTime() - 60_000).toISOString(), ends_at: new Date(s.now().getTime() + 600_000).toISOString(), counts: { dm: 1 }, failed: 0 };
    setState(s.db, LI_SESSION_RUN, JSON.stringify(rec), s.now());
    const r = await linkedinSessionTick(s.d);
    expect(r).toMatchObject({ status: 'skipped', reason: 'break' });
    expect(readSessionRun(s.db)).toBeNull();
    expect(readSessionLast(s.db)).toMatchObject({ run_id: 'dead01', end_reason: 'crashed' });
    expect(getState(s.db, LI_SESSION_LAST)).toMatch(/crashed/);
  });
});

describe('/drip run now', () => {
  it('starts a session run now, lifting only the break timer', async () => {
    const s = setup();
    inboxRead(s);
    dmsDue(s, 2);
    setState(s.db, LI_SESSION_NEXT_AT, new Date(s.now().getTime() + 50 * 60_000).toISOString(), s.now());
    expect(await linkedinSessionTick(s.d)).toMatchObject({ status: 'skipped', reason: 'break' });
    writeDripRequest(s.db, 'linkedin', s.now());
    expect(await linkedinSessionTick(s.d)).toMatchObject({ status: 'ran' });
    expect(s.fake.inputs).toHaveLength(2);
    expect(readRefusal(s.db, 'linkedin')).toBeNull();
  });

  it('every other gate still applies: a halt refuses the request and says why', async () => {
    const s = setup();
    inboxRead(s);
    dmsDue(s, 2);
    haltPlatform(s.db, 'linkedin', 'checkpoint', s.now());
    writeDripRequest(s.db, 'linkedin', s.now());
    expect(await linkedinSessionTick(s.d)).toMatchObject({ status: 'skipped', reason: 'halted' });
    expect(readRefusal(s.db, 'linkedin')).toMatchObject({ reason: 'halted' });
    expect(s.fake.inputs).toHaveLength(0);
  });
});

describe('the lane loop picks the mode', () => {
  const once = async (s: S): Promise<void> => {
    const stop = { stopped: false };
    const base = s.d.sleep;
    s.d.sleep = async (ms) => { if (ms === 30_000) stop.stopped = true; else await base(ms); }; // stop only at the lane's own 30 s tick sleep
    await linkedinLaneLoop(s.d, stop);
  };
  it('tick mode: exactly the old behaviour, ONE item, no session row, no session state', async () => {
    const s = setup({ env: { LINKEDIN_DRIP_MODE: 'tick' } });
    dmsDue(s, 3);
    await once(s);
    expect(s.fake.inputs).toHaveLength(1);
    expect((s.fake.inputs[0]?.item as { kind: string }).kind).toBe('inbox');
    expect(runs(s)).toHaveLength(0);
    expect(getState(s.db, LI_SESSION_NEXT_AT)).toBeNull();
    expect(getState(s.db, 'linkedin_drip_next_at')).not.toBeNull();
  });
  it('session mode: one run does the inbox and then the DMs', async () => {
    const s = setup();
    dmsDue(s, 3);
    await once(s);
    expect(s.fake.inputs.map((i) => (i.item as { kind: string }).kind)).toEqual(['inbox', 'dm', 'dm', 'dm']);
    expect(runs(s)).toHaveLength(1);
    expect(getState(s.db, 'linkedin_drip_next_at')).toBeNull(); // the tick spacing keys stay untouched
  });
});

describe('status lines', () => {
  it('session mode: shows the mode, the break end, the last run, and a run in progress with the time left', () => {
    const s = setup();
    const idle = renderLinkedinDripLines(linkedinDripStatus(s.db, {}, { now: s.now(), tuning: s.d.tuning }), s.now()).join('\n');
    expect(idle).toMatch(/mode session/);
    expect(idle).toMatch(/no run now/);
    expect(idle).toMatch(/next run: due when the gates allow/);
    setState(s.db, LI_SESSION_NEXT_AT, new Date(s.now().getTime() + 40 * 60_000).toISOString(), s.now());
    setState(s.db, LI_SESSION_LAST, JSON.stringify({ run_id: 'r0', started_at: '2026-10-15T06:00:00.000Z', ends_at: '2026-10-15T06:35:00.000Z', counts: { dm: 2, invite: 1 }, failed: 1, ended_at: '2026-10-15T06:35:00.000Z', end_reason: 'time_budget' }), s.now());
    const brk = renderLinkedinDripLines(linkedinDripStatus(s.db, {}, { now: s.now(), tuning: s.d.tuning }), s.now()).join('\n');
    expect(brk).toMatch(/next run not before /);
    expect(brk).toMatch(/last run: .*3 item\(s\) \(dm 2, invite 1\), 1 failed, ended: time_budget/);
    const rec: SessionRunRecord = { run_id: 'r1', started_at: s.now().toISOString(), ends_at: new Date(s.now().getTime() + 20 * 60_000).toISOString(), counts: { inbox: 1, dm: 2 }, failed: 0 };
    setState(s.db, LI_SESSION_RUN, JSON.stringify(rec), s.now());
    const live = renderLinkedinDripLines(linkedinDripStatus(s.db, {}, { now: s.now(), tuning: s.d.tuning }), s.now()).join('\n');
    expect(live).toMatch(/run in progress .*about 20 min left/);
    expect(live).toMatch(/this run: 3 item\(s\) \(inbox 1, dm 2\)/);
  });
  it('/drip shows the mode, the run in progress with the time left and its counts, then the next run', () => {
    const s = setup();
    const rec: SessionRunRecord = { run_id: 'r1', started_at: s.now().toISOString(), ends_at: new Date(s.now().getTime() + 12 * 60_000).toISOString(), counts: { inbox: 1, dm: 2 }, failed: 1 };
    setState(s.db, LI_SESSION_RUN, JSON.stringify(rec), s.now());
    const live = renderDripStatus(s.db, {}, s.now());
    expect(live).toContain('**mode:** session run');
    expect(live).toContain('**run in progress:** about **12** min left, **3** item(s) (inbox 1, dm 2), 1 failed');
    setState(s.db, LI_SESSION_RUN, '', s.now());
    setState(s.db, LI_SESSION_NEXT_AT, new Date(s.now().getTime() + 40 * 60_000).toISOString(), s.now());
    expect(renderDripStatus(s.db, {}, s.now())).toMatch(/\*\*next run:\*\* not before .*\(in 40 min\)/);
    expect(renderDripStatus(s.db, { LINKEDIN_DRIP_MODE: 'tick' }, s.now())).toContain('**mode:** tick');
  });
  it('tick mode keeps the old first line', () => {
    const s = setup();
    const t = renderLinkedinDripLines(linkedinDripStatus(s.db, { LINKEDIN_DRIP_MODE: 'tick' }, { now: s.now(), tuning: s.d.tuning }), s.now()).join('\n');
    expect(t).toMatch(/linkedin drip lane: on, next tick: due when the gates allow \(mode tick\)/);
  });
});
