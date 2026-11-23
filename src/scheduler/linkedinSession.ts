// src/scheduler/linkedinSession.ts
// LinkedIn "session run" mode (LINKEDIN_DRIP_MODE=session, the default): instead of ONE action per 8 to 20 minute tick, the lane does one long run
// (LINKEDIN_SESSION_RUN_MIN, default 35) in the long-lived `linkedin` window: one item after the other, a small random gap between items
// (LINKEDIN_SESSION_ITEM_GAP_MIN_SEC..MAX_SEC, default 20 to 90 seconds), then a break (LINKEDIN_SESSION_BREAK_MIN_MIN..MAX_MIN, default 30 to 60)
// before the next run. The 30 second daemon tick only decides "is a run due and are all gates open"; once a run starts, THIS code keeps picking items.
//
// Nothing about safety changes: every item is chosen in code by pickLinkedinItem (fairness streaks, recentlyTried, ceilings), dispatched through the
// same runOne (one `linkedin-operator` item per Agent call, /clear after it by the WindowDispatcher), and the kill switch, halts, quiet hours,
// LINKEDIN_ACTIVE_HOURS, usage backoff and wake collision are re-checked BEFORE EVERY item (the same `gate` as the tick mode, minus the spacing).
// The run stops on the first closed gate, a usage limit or killed result, an empty queue, a spent time budget or three failed items in a row.
// The break end lives in scheduler_state, so a restart never resets it; each run is one `scheduler_runs` row (trigger linkedin_session).
import { acquireLock } from '../platform/lock.js';
import { E, b, clean, code, headline, html, line, lines } from '../platform/tgHtml.js';
import { isDryRun } from '../safety/dryRun.js';
import { markSearchTried } from '../linkedin/discoverRotation.js';
import type { DriverDeps } from './driver.js';
import { recordDiscoverRun } from './discoverNext.js';
import { withDripRequest } from './dripRequest.js';
import { notifyTg } from './dripNotice.js';
import { notifyLinkedinInbox } from './linkedinNotice.js';
import {
  gate, itemKey, linkedinDripTick, LI_DRIP_LOCK, LI_DRIP_TICK_MS, LI_STATE_INBOX_AT, LI_STATE_LAST_ACTION,
  LI_STATE_TRIED, linkedinRunNotice, loadLinkedinDripConfig, markInboxDueAtStart, markTried, pickLinkedinItem, runOne, safeMsg, updateFairStreaks,
  type LinkedinDripConfig, type PickResult,
} from './linkedinDrip.js';
import {
  drawBreakMs, drawItemGapMs, LI_SESSION_LAST, LI_SESSION_NEXT_AT, LI_SESSION_TRIGGER, readSessionNextAt, readSessionRun, totalCount, writeSessionRun,
  type SessionRunRecord,
} from './linkedinSessionConfig.js';
import { finishRun, getState, setState, startRun, type RunStatus } from './runLog.js';

/** After this many failed items in a row the run ends (a broken page or session must not turn into a loop of failures). */
export const LI_SESSION_MAX_CONSEC_FAILS = 3;
/** The in-run gap is slept in pieces this long, so a daemon stop is seen quickly. */
const SLEEP_CHUNK_MS = 15_000;

export interface LiSessionResult {
  status: 'skipped' | 'ran';
  /** Skip reason, or (ran) why the run ended. */
  reason?: string;
  summary?: SessionRunRecord;
}

/** The first word of a gate result (`state_error: ...` becomes `state_error`). */
const reasonCode = (s: string): string => (s.split(':')[0] ?? s).trim().replace(/[^a-z0-9_]/gi, '_').slice(0, 40) || 'unknown';

async function pause(d: DriverDeps, ms: number, abort?: () => boolean): Promise<void> {
  let left = ms;
  while (left > 0 && !abort?.()) {
    const step = Math.min(left, SLEEP_CHUNK_MS);
    await d.sleep(step);
    left -= step;
  }
}

/** A stored run record at tick start belongs to a process that died mid-run (the loop is single): close it and start the break. */
function recoverCrashedRun(d: DriverDeps, cfg: LinkedinDripConfig, now: Date): void {
  const rec = readSessionRun(d.db);
  if (!rec) return;
  try {
    const done: SessionRunRecord = { ...rec, ended_at: now.toISOString(), end_reason: 'crashed' };
    setState(d.db, LI_SESSION_LAST, JSON.stringify(done), now);
    writeSessionRun(d.db, null, now);
    try { finishRun(d.db, rec.run_id, { at: now, status: 'crashed', stopReason: 'crashed', summary: JSON.stringify(done) }); } catch { /* the row may not exist */ }
    const next = readSessionNextAt(d.db);
    if (!next || Date.parse(next) <= now.getTime()) setState(d.db, LI_SESSION_NEXT_AT, new Date(now.getTime() + drawBreakMs(d.rng, cfg.session)).toISOString(), now);
  } catch { /* advisory */ }
}

function countsLines(c: Record<string, number>): string {
  const parts = Object.entries(c).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`);
  return parts.length ? parts.join(', ') : 'none';
}

async function startNotice(d: DriverDeps, rec: SessionRunRecord, cfg: LinkedinDripConfig, first: string): Promise<void> {
  try {
    const dry = isDryRun(d.env);
    await notifyTg(d, 'linkedin', html(lines([
      headline(dry ? E.paused : E.ok, dry ? 'LinkedIn session run started (dry run)' : 'LinkedIn session run started'),
      line('Run', code(rec.run_id)),
      line('Budget', `about ${cfg.session.runMin} min, ${cfg.session.itemGapMinSec} to ${cfg.session.itemGapMaxSec} s between items`),
      line('First item', clean(first, 60)),
    ])), undefined, true);
  } catch { /* a notice never breaks the lane */ }
}

async function endNotice(d: DriverDeps, rec: SessionRunRecord, nextAt: string | null, bad: boolean): Promise<void> {
  try {
    const dry = isDryRun(d.env);
    await notifyTg(d, 'linkedin', html(lines([
      headline(bad ? E.warn : dry ? E.paused : E.ok, dry ? 'LinkedIn session run ended (dry run)' : 'LinkedIn session run ended'),
      line('Run', code(rec.run_id)),
      line('Items', b(String(totalCount(rec)))),
      line('By kind', countsLines(rec.counts)),
      rec.failed ? line('Failed', String(rec.failed)) : null,
      line('Ended', clean(rec.end_reason, 60)),
      line('Next run', nextAt ? `not before ${nextAt}` : 'when the gates allow'),
    ])), undefined, true);
  } catch { /* a notice never breaks the lane */ }
}

/**
 * One lane tick in session mode. Returns quickly with a skip reason when no run is due; when one is due it takes the `linkedin` lock for the
 * WHOLE run and returns when the run is over. An owner `/drip linkedin now` request only lifts the break timer; every gate still applies.
 */
export async function linkedinSessionTick(d: DriverDeps, opts: { abort?: () => boolean } = {}): Promise<LiSessionResult> {
  return withDripRequest(d.db, 'linkedin', d.now, (bypassBreak) => sessionTickInner(d, opts, bypassBreak));
}

async function sessionTickInner(d: DriverDeps, opts: { abort?: () => boolean }, bypassBreak: boolean): Promise<LiSessionResult> {
  const cfg = loadLinkedinDripConfig(d.env);
  if (cfg.problems.length > 0) return { status: 'skipped', reason: 'bad_config' };
  if (!cfg.enabled) return { status: 'skipped', reason: 'disabled' };
  if (cfg.mode !== 'session') return { status: 'skipped', reason: 'not_session_mode' };
  const now = d.now();
  recoverCrashedRun(d, cfg, now);
  const next = readSessionNextAt(d.db);
  if (!bypassBreak && next && Date.parse(next) > now.getTime()) return { status: 'skipped', reason: 'break' };
  const why = gate(d, cfg, now, false, true); // inboxOnly = skip only the one-per-tick spacing, which session mode does not use
  if (why) return { status: 'skipped', reason: reasonCode(why) };
  let first: PickResult;
  try {
    first = await pickLinkedinItem(d, now, cfg);
  } catch (e) {
    return { status: 'skipped', reason: `pick_error: ${safeMsg(e)}` };
  }
  if (!first.item) return { status: 'skipped', reason: first.reason };

  let lock;
  try {
    lock = acquireLock(d.lockRoot, LI_DRIP_LOCK, 'linkedin-session', d.lockDeps);
  } catch {
    return { status: 'skipped', reason: 'lock_error' };
  }
  if (!lock) return { status: 'skipped', reason: 'locked' };
  try {
    return await runSession(d, cfg, lock, first, opts);
  } finally {
    try { lock.release(); } catch { /* ignore */ }
  }
}

async function runSession(
  d: DriverDeps, cfg: LinkedinDripConfig, lock: { heartbeat: () => void }, first: PickResult & { item: NonNullable<PickResult['item']> }, opts: { abort?: () => boolean },
): Promise<LiSessionResult> {
  const start = d.now();
  const rec: SessionRunRecord = {
    run_id: d.newRunId(), started_at: start.toISOString(), ends_at: new Date(start.getTime() + cfg.session.runMin * 60_000).toISOString(), counts: {}, failed: 0,
  };
  const endsAt = Date.parse(rec.ends_at);
  // tasks stays empty on purpose: the wake collision check (wakeUsesLinkedin) looks for `linkedin-operator` in running rows of other triggers.
  try { startRun(d.db, { id: rec.run_id, at: start, trigger: LI_SESSION_TRIGGER, dryRun: isDryRun(d.env), tasks: [], status: 'running', window: 'linkedin' }); } catch { /* the log is advisory */ }
  writeSessionRun(d.db, rec, start);
  await startNotice(d, rec, cfg, itemKey(first.item));
  const beat = setInterval(() => { try { lock.heartbeat(); } catch { /* ignore */ } }, 30_000);
  beat.unref?.();

  let endReason = 'queue_empty';
  let status: RunStatus = 'ok';
  let consecFails = 0;
  let pending: PickResult | null = first;
  try {
    for (;;) {
      const t = d.now();
      if (opts.abort?.()) { endReason = 'daemon_stopping'; break; }
      if (t.getTime() >= endsAt) { endReason = 'time_budget'; break; }
      // Every item: the same gates as a tick (kill switch, halts, quiet hours, active hours, usage backoff, wake collision), then the picker's ceilings.
      const g = gate(d, cfg, t, false, true);
      if (g) { endReason = reasonCode(g); if (endReason === 'killed') status = 'killed'; break; }
      let p: PickResult;
      if (pending) { p = pending; pending = null; } else {
        try { p = await pickLinkedinItem(d, t, cfg); } catch (e) { endReason = `pick_error: ${safeMsg(e)}`; status = 'failed'; break; }
      }
      if (!p.item) { endReason = p.reason === 'nothing_to_do' ? 'queue_empty' : p.reason; break; }
      const item = p.item;
      const key = itemKey(item);
      const waitingKinds = 'waiting' in p && p.waiting ? p.waiting : [];
      const prevInbox = getState(d.db, LI_STATE_INBOX_AT);
      const prevTried = getState(d.db, LI_STATE_TRIED);
      // Stamp before the dispatch, whatever comes out: the inbox is not read twice inside its gap and a failing item is not retried at once.
      if (item.kind === 'inbox') setState(d.db, LI_STATE_INBOX_AT, t.toISOString(), t);
      else markTried(d.db, key, t);
      const run = await runOne(d, lock, item, opts);
      const end = d.now();
      if (!run.skipped && (item.kind === 'discover_posts' || item.kind === 'discover_jobs')) {
        try {
          markSearchTried(d.db, item.kind === 'discover_posts' ? 'search_posts' : 'search_jobs', item.search, end);
          recordDiscoverRun(d.db, end, d.rng);
        } catch { /* advisory */ }
      }
      if (run.skipped) {
        // Nothing was typed (window busy, unavailable or refused): the item stays due, the run ends.
        try {
          setState(d.db, LI_STATE_INBOX_AT, prevInbox ?? '', end);
          setState(d.db, LI_STATE_TRIED, prevTried ?? '{}', end);
        } catch { /* the stamps stay: the item is simply not offered again soon */ }
        endReason = `window_unavailable: ${clean(run.reason, 80)}`;
        if (totalCount(rec) === 0) status = 'incomplete';
        break;
      }
      updateFairStreaks(d.db, item.kind, waitingKinds, end);
      await linkedinRunNotice(d, item, run);
      if (item.kind === 'inbox' && run.status === 'ok') await notifyLinkedinInbox(d);
      setState(d.db, LI_STATE_LAST_ACTION, JSON.stringify({ at: t.toISOString(), kind: item.kind, key, run_id: run.runId, status: run.status }), end);
      rec.counts[item.kind] = (rec.counts[item.kind] ?? 0) + 1;
      if (run.status === 'ok') consecFails = 0; else { rec.failed += 1; consecFails += 1; }
      writeSessionRun(d.db, rec, end);
      if (run.status === 'usage_limit') { endReason = 'usage_limit'; status = 'usage_limit'; break; }
      if (run.status === 'killed') { endReason = 'killed'; status = 'killed'; break; }
      if (run.status !== 'ok' && run.reason && /\b(halted|killed|rate_limited|limit_reached|limit reached|outside_active_hours)\b/i.test(run.reason)) { endReason = reasonCode(run.reason); break; }
      if (consecFails >= LI_SESSION_MAX_CONSEC_FAILS) { endReason = 'too_many_failures'; break; }
      const gap = drawItemGapMs(d.rng, cfg.session);
      if (d.now().getTime() + gap >= endsAt) { endReason = 'time_budget'; break; }
      await pause(d, gap, opts.abort);
    }
  } catch (e) {
    endReason = `error: ${safeMsg(e)}`;
    status = 'failed';
  } finally {
    clearInterval(beat);
  }

  const end = d.now();
  rec.ended_at = end.toISOString();
  rec.end_reason = endReason;
  let nextAt: string | null = null;
  try {
    nextAt = new Date(end.getTime() + drawBreakMs(d.rng, cfg.session)).toISOString();
    setState(d.db, LI_SESSION_NEXT_AT, nextAt, end);
    setState(d.db, LI_SESSION_LAST, JSON.stringify(rec), end);
    writeSessionRun(d.db, null, end);
  } catch { /* advisory: the next tick recovers */ }
  try { finishRun(d.db, rec.run_id, { at: end, status, stopReason: endReason, summary: JSON.stringify(rec) }); } catch { /* advisory */ }
  const bad = status !== 'ok' || rec.failed > 0;
  await endNotice(d, rec, nextAt, bad);
  return { status: 'ran', reason: endReason, summary: rec };
}

/**
 * The daemon's concurrent LinkedIn lane loop: every LI_DRIP_TICK_MS one tick of the configured mode (session run or the old tick), until stopped.
 * The mode is read again each time. A tick never throws.
 */
export async function linkedinLaneLoop(d: DriverDeps, stop: { stopped: boolean }): Promise<void> {
  markInboxDueAtStart(d.db);
  while (!stop.stopped) {
    try {
      if (loadLinkedinDripConfig(d.env).mode === 'session') await linkedinSessionTick(d, { abort: () => stop.stopped });
      else await linkedinDripTick(d, { abort: () => stop.stopped });
    } catch (e) {
      try { await d.notifier.notify({ level: 'warn', title: 'LinkedIn drip tick failed', detail: safeMsg(e) }); } catch { /* ignore */ }
    }
    if (stop.stopped) break;
    await d.sleep(LI_DRIP_TICK_MS);
  }
}
