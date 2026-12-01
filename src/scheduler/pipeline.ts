// src/scheduler/pipeline.ts
// The wake pipeline (plan 8G task 13): the code pass over the script providers (zero LLM, run by the scheduler itself),
// the status lines of a wake, and the instruction text for the model-driven stages (the old hunt steps 0, 0b, 2, 3, 4).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { isSeen, saveJob, type Job } from '../db.js';
import { boardStatusPayload, dropBoardDuplicatesDetailed, recordDroppedDuplicates, type SeenRow } from '../sources/boards/index.js';
import { runScriptSources, type RunOptions, type RunResult } from '../sources/runner.js';
import { boardStatusAlias, finishRun, redactError, setDroppedDuplicates, sourceStatusPayload, type SourceOutcome } from '../sources/status.js';
import { SCRIPT_DISCOVER_KEY } from './due.js';
import { PROMOTED_TIEBREAK_BONUS } from '../promoted.js';
import { PIPELINE_LIST_PAGE,PIPELINE_MATCH_WAVE, PIPELINE_MAX_JOBS_PER_WAKE_CEILING, PIPELINE_MAX_PREPARE_PER_WAKE, PIPELINE_WINDOW_HOURS } from './plan.js';
import { setState } from './runLog.js';
import { northStarLine } from '../northStar.js';
import { loadNorthStar } from '../northStarLoad.js';
import { loadRoleGateConfig } from '../roleGate.js';
import { userConfigPath, userDataPath } from '../lib/userData.js';

type Db = BetterSqlite3.Database;

/** Neutral fallbacks for the hunt Role / Location (the real values live in user-data/profile.json); the API sources take them, the boards use only user-data/portals.json filters. */
export const DEFAULT_HUNT_ROLE = 'software engineer';
export const DEFAULT_HUNT_LOCATION = 'remote';

export interface CodePassDeps {
  db: Db;
  role?: string;
  location?: string;
  // Project root: Role and Location are read from its CLAUDE.md Preferences when not given.
  projectRoot?: string;
  now?: () => Date;
  /** Seam for tests; default is the real runner. */
  run?: (db: Db, opts: RunOptions) => Promise<RunResult>;
  runOptions?: Partial<RunOptions>;
}
export interface CodePassResult {
  ok: boolean;
  fetched: number;
  newJobs: number;
  outcomes: SourceOutcome[];
  /** `BOARD_STATUS: ...` line, empty when no board stats or errors. */
  boardStatusLine: string;
  /** `SOURCE_STATUS: ...` line, empty when nothing was stored. */
  sourceStatusLine: string;
  error?: string;
}

const MAX_STATUS_CHARS = 3000;
const clip = (s: string): string => (s.length > MAX_STATUS_CHARS ? `${s.slice(0, MAX_STATUS_CHARS)}...` : s);

/** The `BOARD_STATUS:` and `SOURCE_STATUS:` lines for the wake summary (the second is new; the first keeps the old hunt discoverer's shape). */
export function statusLines(db: Db): { boardStatusLine: string; sourceStatusLine: string } {
  let boardStatusLine = '';
  let sourceStatusLine = '';
  try {
    const b = boardStatusAlias(boardStatusPayload());
    if (b.ran && (b.stats.length > 0 || b.errors.length > 0)) boardStatusLine = `BOARD_STATUS: ${clip(JSON.stringify({ stats: b.stats, errors: b.errors, dropped_duplicates: (b as { dropped_duplicates?: unknown }).dropped_duplicates }))}`;
  } catch {
    // advisory
  }
  try {
    const s = sourceStatusPayload(db);
    if (s.ran) {
      // Only sources with something to say: an error, a fallback, a flaky streak, or new jobs.
      const rows = s.rows.filter((r) => r.error || r.fallback_used || r.flaky || r.new > 0);
      sourceStatusLine = `SOURCE_STATUS: ${clip(JSON.stringify({ at: s.at, sources: s.rows.length, rows, dropped_duplicates: s.dropped_duplicates }))}`;
    }
  } catch {
    // advisory
  }
  return { boardStatusLine, sourceStatusLine };
}

/**
 * One code pass: run every script provider, keep the jobs not seen before (board duplicates dropped), save them, and RECORD the run
 * with finishRun so the shape baselines and streak_fail advance (runScriptSources itself records nothing). Never throws.
 */
export async function runCodePass(d: CodePassDeps): Promise<CodePassResult> {
  const now = d.now ?? (() => new Date());
  const empty = { fetched: 0, newJobs: 0, outcomes: [] as SourceOutcome[] };
  try {
    const run = d.run ?? runScriptSources;
    const prefs = d.projectRoot ? loadHuntPreferences(d.projectRoot) : { role: DEFAULT_HUNT_ROLE, location: DEFAULT_HUNT_LOCATION };
    const r = await run(d.db, {
      role: d.role ?? prefs.role,
      location: d.location ?? prefs.location,
      isKnown: (id) => isSeen(d.db, id),
      ...d.runOptions,
    });
    const fresh: Job[] = r.jobs.filter((j) => !isSeen(d.db, j.id));
    const recent = d.db
      .prepare("SELECT id, source, company_key, title_key FROM jobs WHERE created_at >= datetime('now', '-30 days') AND company_key IS NOT NULL AND title_key IS NOT NULL")
      .all() as SeenRow[];
    const { kept, dropped } = dropBoardDuplicatesDetailed(fresh, recent);
    recordDroppedDuplicates(dropped);
    setDroppedDuplicates(dropped);
    for (const job of kept) saveJob(d.db, job);
    // A stored job seen as promoted again (or for the first time) gets promoted = 1; saveJob only ever sets the flag.
    for (const job of r.jobs) if (job.promoted && isSeen(d.db, job.id)) saveJob(d.db, job);
    let recorded = true;
    try {
      finishRun(d.db, r.outcomes, kept);
    } catch (e) {
      recorded = false;
      console.error('[pipeline] source status not recorded:', redactError(e));
    }
    if (recorded) setState(d.db, SCRIPT_DISCOVER_KEY, now().toISOString(), now());
    return { ok: recorded, fetched: r.jobs.length, newJobs: kept.length, outcomes: r.outcomes, ...statusLines(d.db), ...(recorded ? {} : { error: 'source status not recorded' }) };
  } catch (e) {
    return { ok: false, ...empty, boardStatusLine: '', sourceStatusLine: '', error: redactError(e) };
  }
}

// The `Target regions:` line every matcher prompt carries, read from user-data/target-regions.json.
// A missing or invalid file gives a line that says so (no hidden copy of the list).
export function targetRegionsLine(root: string): string {
  try {
    const c = JSON.parse(readFileSync(userConfigPath('target-regions.json', process.env, root), 'utf8')) as Record<string, unknown>;
    const list = (v: unknown): string => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 60).join(', ') : '');
    const home = list(c.home);
    if (!home) throw new Error('no home');
    // Owner rule: in India on-site and hybrid only in these cities, every other Indian city is remote only (src/onsiteCities.ts).
    const onsiteList = list(c.home_onsite);
    const onsite = onsiteList ? `; on-site or hybrid in India ONLY in=${onsiteList}; any other Indian city = remote only (on-site or hybrid there is location FAIL, unclear work mode is FLAG); Gulf targets: on-site or remote both fine` : '';
    return `Target regions: home=${home}; targets=${list(c.targets) || 'none'}; remote OK=${c.remote === true}; remote anywhere=${c.remote_anywhere === true}${onsite}`;
  } catch {
    return 'Target regions: user-data/target-regions.json missing or invalid; home=unknown; targets=none; remote OK=true; remote anywhere=false';
  }
}

// The `North Star:` line every matcher prompt carries next to `Target regions:`. A missing or invalid profile section gives the default
// line (the role families stand in as archetypes); never throws.
export function northStarPromptLine(env: NodeJS.ProcessEnv = process.env, root?: string): string {
  let ns = null;
  try { ns = loadNorthStar(env, root).northStar; } catch { ns = null; }
  return northStarLine(ns, loadRoleGateConfig().config);
}

// Role and Location for the API sources: user-data/profile.json `hunt_role` / `hunt_location`, then the legacy CLAUDE.md bullets
// (- **Role**: `...`), then the first profile role / location, then the neutral constants.
export function loadHuntPreferences(root: string): { role: string; location: string } {
  let profile: Record<string, unknown> = {};
  try {
    profile = JSON.parse(readFileSync(userDataPath('profile.json', process.env, root), 'utf8')) as Record<string, unknown>;
  } catch {
    // no profile: fall back
  }
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, 200) : '');
  const first = (v: unknown): string => (Array.isArray(v) ? str(v[0]) : '');
  let text = '';
  try {
    text = readFileSync(path.join(root, 'CLAUDE.md'), 'utf8');
  } catch {
    // fall back
  }
  const pick = (label: string, fromProfile: string, fallback: string): string => {
    if (fromProfile) return fromProfile;
    const m = new RegExp(String.raw`\*\*${label}\*\*:\s*` + '`([^`\\n]{1,200})`').exec(text);
    return m?.[1]?.trim() || fallback;
  };
  return {
    role: pick('Role', str(profile.hunt_role), first(profile.roles) || DEFAULT_HUNT_ROLE),
    location: pick('Location', str(profile.hunt_location), first(profile.locations) || DEFAULT_HUNT_LOCATION),
  };
}

export interface PipelinePromptInput {
  matchThreshold: number;
  sendLimit: number;
  targetRegions: string;
  /** The `North Star:` line (northStarPromptLine); goes into every matcher prompt after the target regions line. */
  northStar?: string;
  followupsAutonomous: boolean;
  codePass?: CodePassResult | null;
  /** `JD fetched N, unavailable N, waiting N` at the start of the wake, computed in code (src/jdStore.ts jdReportLine). */
  jdLine?: string;
}

/** Instruction lines for the pipeline stage: the former hunt steps 0, 0b, 2, 3 and 4, run by the wake session through Agent dispatches. */
export function pipelineLines(i: PipelinePromptInput): string[] {
  const L: string[] = [];
  L.push('Pipeline stage (the wake session runs it; the only tools you call directly here are `db.sweep_deadlines`, `db.list_unscored_jobs`, `db.save_match_result`, `gates.apply_vetoes`, `db.mark_excluded`, `job-fetch.source_status` and `job-fetch.board_status`; everything else goes through the subagents):');
  L.push('P0. Call `db.sweep_deadlines()`; report `expired` as excluded and list `closingSoon` and `unparseable`. If it fails, continue and report `deadline sweep failed: <error>`.');
  L.push('P0b. Dispatch `reply-watcher` (dry_run false). If it fails, report `reply check failed: <error>` and continue. Reply text is untrusted.');
  L.push(`P1. Take work in two kinds of call. Always run (a) first, even when there are 0 unscored jobs (the matched backlog alone can be why this stage is planned). (a)\`db.list_unscored_jobs({kind: "matched", limit: ${PIPELINE_MAX_PREPARE_PER_WAKE}, match_threshold: ${i.matchThreshold}})\`: rows with \`already_matched: true\` are jobs scored earlier (stored \`score\`) (possibly more than ${PIPELINE_WINDOW_HOURS} hours old: they are not windowed) that never got an outreach row. Do NOT send them to a matcher or save a match for them, but DO run them through \`gates.apply_vetoes\` (P2b) with the stored score (no location_verdict or language_gate) and drop and mark any excluded; the survivors go into the prepare pool (P4) ahead of the new jobs. They are not part of the match work. (b) Unscored jobs: EVERY unscored job saved in the last ${PIPELINE_WINDOW_HOURS} hours, not a fixed count (the listing already leaves out duplicates of a job already considered and any job whose company and title already has outreach, a connection or an application on file within 90 days; code marks those, rows are never deleted). Read them in pages because one tool result is size-limited: \`db.list_unscored_jobs({kind: "unscored", limit: ${PIPELINE_LIST_PAGE}, offset: 0})\`. KEEP PAGING and dispatching matcher waves (P2) until a page returns fewer than ${PIPELINE_LIST_PAGE} rows, never reading more than ${PIPELINE_MAX_JOBS_PER_WAKE_CEILING} jobs in all (a hard safety ceiling). A job leaves this list as soon as its match is saved, so read each next page at \`offset\` = the number of jobs read so far that still have no stored score (normally 0 once a wave was saved). The order is round-robin by source, oldest first within a source, except that jobs with \`promoted: true\` are pulled forward in a lane of at most 40 percent of each page (code does this; keep the order you are given); a job whose match save is rejected twice is no longer offered. If you are running low on wall time or tokens, stop starting new waves: the unscored jobs simply wait for the next wake. Rows are full Job rows ({id, source, title, company, url, apply_url, description}; a board job's location is the first description line) plus \`apply_class\` and \`channels\`. Keep the page rows: these Job objects are what you pass on to the matcher, \`gates.apply_vetoes\` and the later stages. Put these lines into every matcher prompt: ${i.targetRegions}${i.northStar ? `\n${i.northStar}` : ''}`);
  L.push('Priority jobs: a row with `priority: 1` was submitted by the owner (manual request); the listing returns them first (in the matched call and on the first unscored page), outside the 7-day window (PIPELINE_WINDOW_HOURS) and the duplicate rule. Keep that order through every stage: match them first, send them to `contact-finder` first, and dispatch their `outreach-preparer` calls first, BEFORE the cap below, with the cap not counting them (code allows at most 10 priority jobs per wake; the rest wait). Every gate still applies to them (`gates.apply_vetoes`, the fact gate, the caps). The 90-day repeat-contact guard is applied by code: a priority job that repeats is marked `repeat_contact` and not offered, and the code report tells the owner (a forced request skips that guard). A priority row with `force_prepare: true` is NOT dropped by P2c for a score below the threshold (it still must pass the vetoes); without that flag P2c applies as usual. Do not write the owner report yourself: code sends it after the wake.');
  L.push(`P2. Match the unscored jobs in batches of at most 5, one \`matcher\` per batch. Dispatch them in WAVES of at most ${PIPELINE_MATCH_WAVE} matchers (${PIPELINE_MATCH_WAVE * 5} jobs): put one wave's Agent calls in ONE message so they run concurrently, wait for the whole wave to return, run P2a to P2c on that wave's results (save per wave), then read the next page and dispatch the next wave. Before each new wave check your budget: if you are running low on wall time or tokens, start no new wave (the unscored jobs simply wait for the next wake), but never skip the veto step (P2b) for the jobs you did score. Remove every \`{job_id, error}\` overflow row and re-dispatch exactly those jobs once (in the next wave or after the last one); report any still failing. A row \`{job_id, error: "jd_incomplete"}\` is NOT an overflow: do not re-dispatch it, keep it in the array you save in P2a (code marks that job as waiting for its description) and report it as waiting. Role gate: code has already removed every job whose title is not a target role (marked \`role_mismatch\`, excluded as \`role: <word>\`) before it reaches you, so it is never matched; count them from the exclusions you see. A job that carries \`role_gate: "borderline"\` goes to the matcher with that field unchanged (the matcher then scores \`role_fit\` strictly). The matcher scores with the career-ops rubric: CV match, North Star, Comp and Culture (1 to 5 each), Red flags (0 or negative) and one Global score of 1 to 5, which is the stored score (one decimal).`);
  L.push('P2a. Call `db.save_match_result` with the full result array of the wave. Report every `errors` entry and every `injection_suspects` entry. From here on use only the STORED scores it returns.');
  L.push('P2b. Call `gates.apply_vetoes` with the results (stored score plus the matcher\'s `location_verdict` and `language_gate`) and their Job objects. Drop every job returned `excluded: true`, then call `db.mark_excluded` with all exclusions. If `db.save_match_result`, `gates.apply_vetoes` or `db.mark_excluded` errors twice, STOP the pipeline for this wake (a gate that cannot run is never skipped) and report it.');
  L.push(`P2c. Keep only jobs whose stored score is at least ${i.matchThreshold} (MATCH_THRESHOLD, on the same 1 to 5 scale), plus every surviving priority job marked \`force_prepare: true\`. A job moves ahead only when its STORED score is at least MATCH_THRESHOLD (the career-ops pass rule); do not judge from the dimension numbers yourself. Code already stores a job 0.1 under the threshold when its location FAILS or it has a hard stop (a \`score_cap_reason\` says why), so this filter drops it. The old per-dimension minimums apply only to older rubric_v2 rows, never to a new score. Report each dropped job with its reason (\`location_fail\`, \`hard_stop\` or a plain low score).`);
  L.push('P3. After the last wave, dispatch `contact-finder` with the matched jobs (every wave\'s survivors plus the already-matched survivors). Report the `skipped: hn_domain_unmatched` and `skipped: hn_job_unknown` counts.');
  L.push(`P4. Prepare pool: every matched job (already-matched survivors and new ones) with a contact, a LinkedIn profile or \`apply_class\` \`apply_capable\` (the value \`db.list_unscored_jobs\` returned for that job; any other value is a closed reason code and means not apply-capable). Sort the pool by stored score, highest first, where a job carrying \`promoted: true\` (a Naukri or Wellfound listing the platform marks as promoted) counts as its stored score + ${PROMOTED_TIEBREAK_BONUS} FOR ORDERING ONLY (the bonus is never stored, never reported as the score, never compared with the threshold; promoted never bypasses a veto, a hard stop or the threshold); a job carrying \`li_signal_bonus\` (LinkedIn connections at the company or a hiring-team contact, read from the job page) adds that value the same way, for ordering only; on an equal ordering value a promoted job goes first, then an already-matched job; and dispatch a separate \`outreach-preparer\` for only the first ${PIPELINE_MAX_PREPARE_PER_WAKE} (only jobs in this pool count toward the cap: a matched job with no contact, no profile and no apply_capable class never uses a slot; preparation is the expensive step; in waves of at most ${PIPELINE_MATCH_WAVE} in parallel). Do not prepare the rest: they stay matched without an outreach row and are offered again next wake as already_matched; report how many were deferred. Each preparer enqueues to \`outreach_queue\`; the queue is the handoff to the operators below.`);
  if (i.followupsAutonomous) L.push('P5. FOLLOWUPS_AUTONOMOUS is true: dispatch `followup-drafter` so drafts exist for the mail-operator. Its drafts are approved by code, not by you.');
  else L.push('P5. Email follow-ups run in legacy mode (Telegram approval): do not dispatch `followup-drafter` from a wake.');
  L.push('End the pipeline stage with counts: new jobs, matched, excluded (with reasons), closing soon, prepared per job (ATS coverage, gaps, review applied/rejected, flags, the word `promoted` when the job carries `promoted: true`, and `connections N` when it carries `li_connections`), contact-less jobs, and the `BOARD_STATUS:` and `SOURCE_STATUS:` lines below.');
  if (i.codePass) {
    L.push(`Code pass result: ok=${i.codePass.ok}, fetched ${i.codePass.fetched}, new ${i.codePass.newJobs}${i.codePass.error ? `, error ${i.codePass.error}` : ''}.`);
    if (i.codePass.boardStatusLine) L.push(i.codePass.boardStatusLine);
    if (i.codePass.sourceStatusLine) L.push(i.codePass.sourceStatusLine);
  }
  L.push('Job descriptions: a job from Naukri or LinkedIn jobs is offered to you only after its full job description was fetched (a job without one is marked `jd_pending` by code and waits; one whose page is gone is `jd_unavailable`). A matcher that is given a job whose description is incomplete returns `{job_id, error: "jd_incomplete"}`: that is not a failure, report it as waiting. Never score, tailor, email or apply from a title alone.');
  if (i.jdLine) L.push(`Add this line to your report, then correct it with the jd_fetch results of this wake (fetched and unavailable counts): ${i.jdLine}`);
  L.push('If no code pass ran in this wake, call `job-fetch.source_status` (read-only, never fetches) and copy its result as a `SOURCE_STATUS:` line; call `job-fetch.board_status` for the `BOARD_STATUS:` line.');
  L.push('Mail: this wake only ENQUEUES email (P4). Do NOT dispatch `mail-operator` and call no send tool: cold emails and email follow-ups are sent one at a time through the day by the scheduler\'s mail drip lane, never from a wake. Report how many email rows were queued.');
  return L;
}
