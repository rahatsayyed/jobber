// src/scheduler/linkedinSessionConfig.ts
// Leaf module of the LinkedIn "session run" mode: the env keys, the scheduler_state keys and the stored run record. It imports nothing from the
// lane itself, so linkedinDrip.ts (config + status) and linkedinSession.ts (the run) can both use it without a cycle.
//
// LINKEDIN_DRIP_MODE=session (default): one long run (LINKEDIN_SESSION_RUN_MIN, default 35) inside the `linkedin` window, one item after the other with a
// small random gap (LINKEDIN_SESSION_ITEM_GAP_MIN_SEC..MAX_SEC, default 20..90 s), then a break (LINKEDIN_SESSION_BREAK_MIN_MIN..MAX_MIN, default 30..60).
// LINKEDIN_DRIP_MODE=tick: the old one-action-per-tick behaviour, unchanged.
import type BetterSqlite3 from 'better-sqlite3';
import { getState, setState } from './runLog.js';

type Db = BetterSqlite3.Database;

export type DripMode = 'tick' | 'session';

export interface SessionConfig {
  runMin: number;
  itemGapMinSec: number;
  itemGapMaxSec: number;
  breakMinMin: number;
  breakMaxMin: number;
}

export const SESSION_DEFAULTS = { runMin: 35, itemGapMinSec: 20, itemGapMaxSec: 90, breakMinMin: 30, breakMaxMin: 60 } as const;
export const SESSION_RUN_MIN_RANGE = [10, 60] as const;

/** Run trigger written to `scheduler_runs` (one row per session run). */
export const LI_SESSION_TRIGGER = 'linkedin_session';

/** The stored end of the break: no new session run before this time (survives a daemon restart). */
export const LI_SESSION_NEXT_AT = 'linkedin_session_next_at';
/** The run in progress (JSON of SessionRunRecord) or empty. A record found at tick start belongs to a dead process (the loop is single). */
export const LI_SESSION_RUN = 'linkedin_session_run';
/** The summary of the last finished run (JSON of SessionRunRecord with ended_at and end_reason). */
export const LI_SESSION_LAST = 'linkedin_session_last';

export interface SessionRunRecord {
  run_id: string;
  started_at: string;
  /** When the time budget of the run is spent. */
  ends_at: string;
  /** Items dispatched per kind (inbox, jd_fetch, dm, invite, ...). */
  counts: Record<string, number>;
  /** Items whose window run did not end `ok`. */
  failed: number;
  ended_at?: string;
  end_reason?: string;
}

/** Parses LINKEDIN_DRIP_MODE: blank is `session`; tick or session in any case; anything else is `session` AND a problem. */
export function parseDripMode(raw: string | undefined, problems: string[]): DripMode {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'session') return 'session';
  if (v === 'tick') return 'tick';
  problems.push('LINKEDIN_DRIP_MODE must be tick or session');
  return 'session';
}

function intIn(raw: string | undefined, lo: number, hi: number): number | null | 'blank' {
  if (raw === undefined || raw.trim() === '') return 'blank';
  const s = raw.trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return n >= lo && n <= hi ? n : null;
}

/** Reads the LINKEDIN_SESSION_* keys. A blank value is the default; an invalid value is the default AND a problem. Min above max is a problem. */
export function loadSessionConfig(env: NodeJS.ProcessEnv, problems: string[]): SessionConfig {
  const int = (key: string, dflt: number, lo: number, hi: number): number => {
    const r = intIn(env[key], lo, hi);
    if (r === 'blank') return dflt;
    if (r === null) {
      problems.push(`${key} must be an integer ${lo}..${hi}`);
      return dflt;
    }
    return r;
  };
  const cfg: SessionConfig = {
    runMin: int('LINKEDIN_SESSION_RUN_MIN', SESSION_DEFAULTS.runMin, SESSION_RUN_MIN_RANGE[0], SESSION_RUN_MIN_RANGE[1]),
    itemGapMinSec: int('LINKEDIN_SESSION_ITEM_GAP_MIN_SEC', SESSION_DEFAULTS.itemGapMinSec, 0, 600),
    itemGapMaxSec: int('LINKEDIN_SESSION_ITEM_GAP_MAX_SEC', SESSION_DEFAULTS.itemGapMaxSec, 0, 600),
    breakMinMin: int('LINKEDIN_SESSION_BREAK_MIN_MIN', SESSION_DEFAULTS.breakMinMin, 1, 1440),
    breakMaxMin: int('LINKEDIN_SESSION_BREAK_MAX_MIN', SESSION_DEFAULTS.breakMaxMin, 1, 1440),
  };
  if (cfg.itemGapMinSec > cfg.itemGapMaxSec) problems.push('LINKEDIN_SESSION_ITEM_GAP_MIN_SEC must not exceed LINKEDIN_SESSION_ITEM_GAP_MAX_SEC');
  if (cfg.breakMinMin > cfg.breakMaxMin) problems.push('LINKEDIN_SESSION_BREAK_MIN_MIN must not exceed LINKEDIN_SESSION_BREAK_MAX_MIN');
  return cfg;
}

/** Random in-run gap in ms, uniform between the two second bounds (rng in [0,1)). */
export function drawItemGapMs(rng: () => number, cfg: SessionConfig): number {
  return Math.round((cfg.itemGapMinSec + rng() * (cfg.itemGapMaxSec - cfg.itemGapMinSec)) * 1000);
}

/** Random break in ms, uniform between the two minute bounds. */
export function drawBreakMs(rng: () => number, cfg: SessionConfig): number {
  return Math.round((cfg.breakMinMin + rng() * (cfg.breakMaxMin - cfg.breakMinMin)) * 60_000);
}

function parseRecord(raw: string | null): SessionRunRecord | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<SessionRunRecord> | null;
    if (!v || typeof v.run_id !== 'string' || typeof v.started_at !== 'string' || typeof v.ends_at !== 'string') return null;
    const counts: Record<string, number> = {};
    for (const [k, n] of Object.entries(v.counts ?? {})) if (typeof n === 'number' && Number.isFinite(n)) counts[k] = n;
    return {
      run_id: v.run_id, started_at: v.started_at, ends_at: v.ends_at, counts, failed: Number(v.failed) || 0,
      ...(typeof v.ended_at === 'string' ? { ended_at: v.ended_at } : {}),
      ...(typeof v.end_reason === 'string' ? { end_reason: v.end_reason } : {}),
    };
  } catch {
    return null;
  }
}

/** Never throws: an unreadable state reads as no run. */
export function readSessionRun(db: Db): SessionRunRecord | null {
  try { return parseRecord(getState(db, LI_SESSION_RUN)); } catch { return null; }
}

export function readSessionLast(db: Db): SessionRunRecord | null {
  try { return parseRecord(getState(db, LI_SESSION_LAST)); } catch { return null; }
}

export function writeSessionRun(db: Db, rec: SessionRunRecord | null, now: Date): void {
  setState(db, LI_SESSION_RUN, rec ? JSON.stringify(rec) : '', now);
}

export function readSessionNextAt(db: Db): string | null {
  try { return getState(db, LI_SESSION_NEXT_AT) || null; } catch { return null; }
}

/** Total items dispatched in a record. */
export function totalCount(rec: Pick<SessionRunRecord, 'counts'>): number {
  return Object.values(rec.counts).reduce((a, n) => a + n, 0);
}
