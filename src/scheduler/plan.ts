// src/scheduler/plan.ts
import type { CeilingStatus, LimitKey } from '../outreach/limits.js';
import { inQuietHours, type QuietConfig } from '../outreach/quiet.js';
import type { ControlState, Platform } from './control.js';
import type { DueCounts, DuePlatform } from './due.js';
import { ACCEPT_CHECK_MAX_PER_WAKE } from '../linkedin/acceptCheck.js';
import { switchOn, type SwitchName } from './platformSwitch.js';

export type Operator = 'linkedin-operator' | 'naukri-operator' | 'wellfound-operator';
/**
 * discover_scripts: the code pass over the script providers (zero LLM, no agent). discover_agent: `source-operator` for queued source_tasks.
 * discover: LinkedIn / Naukri discovery by their operators. pipeline: sweep, reply check, match, vetoes, contacts, prepare.
 * mail: `mail-operator` (email send and email follow-ups). apply: `apply-operator` (queued apply rows, its own quota).
 */
export type TaskKind =
  | 'inbox' | 'followups' | 'new_outreach' | 'discover'
  | 'discover_scripts' | 'discover_agent' | 'pipeline' | 'mail' | 'apply'
  // manual: owner-submitted job URLs and careers pages, ingested by the scheduler in code before the session (always the first step).
  | 'manual'
  // manual_url: one owner-submitted job page for a platform operator (LinkedIn, Naukri, Wellfound); the operator's typed `<platform>_manual_job` tool reads and saves it.
  | 'manual_url'
  // accept_check: LinkedIn only; the operator calls the typed `linkedin_check_accepted` tool (no argument) once per quota unit (the per-profile fallback).
  | 'accept_check'
  // accept_recent: LinkedIn only; ONE call of `linkedin_check_accepted_recent` (no argument) reads the recent-connections page, at most once per 24 hours.
  | 'accept_recent'
  // jd_fetch: Naukri (always) and LinkedIn (only when its drip lane is off); the operator's typed `<platform>_fetch_jd` tool reads the full job description of a job found without one. Read-only; runs BEFORE the pipeline.
  | 'jd_fetch';
/** Who executes a wake stage that is not a platform operator. `code` is run by the scheduler itself before the claude run starts. */
export type StageOperator = 'code' | 'source-operator' | 'pipeline' | 'mail-operator' | 'apply-operator';
export interface Stage { operator: StageOperator; kind: TaskKind; quota: number }
/** One step of the wake, in execution order (see `stepOrder`). */
export interface Step {
  operator: Operator | StageOperator; kind: TaskKind; quota: number; platform?: Platform; searches?: DiscoverSearches;
  /** Sending steps only: the quota split into the quotas of separate sequential Agent calls (see `CHUNK_SIZE`); the calls sum to `quota`. */
  chunks?: number[];
}
/** Names of the searches the discover tasks may run: LinkedIn from user-data/linkedin-discovery.json, Naukri (`naukri`) from user-data/naukri-discovery.json. */
export interface DiscoverSearches { jobs: string[]; posts: string[]; naukri?: string[]; wellfound?: string[] }
/** `quota` of a LinkedIn discover task is the number of searches it may run this wake; of a Naukri one, the job pages it may open for descriptions. `searches` names them. */
export interface OperatorTask { kind: TaskKind; quota: number; searches?: DiscoverSearches }
export interface Assignment { operator: Operator; platform: Platform; tasks: OperatorTask[] }
export type SkipReason = 'killed' | 'halted' | 'quiet_hours' | 'ceilings_exhausted' | 'nothing_due';
export type WakeDecision =
  | { kind: 'skip'; reason: SkipReason; detail?: string }
  | { kind: 'run'; tasks: Assignment[]; stages?: Stage[] };
export interface PlanKnobs {
  inboxEveryMin: number;
  naukriDiscoverEveryHours: number;
  /** Hours between LinkedIn discover tasks; absent means the default (a constant, no env key). */
  linkedinDiscoverEveryHours?: number;
  /** Hours between Wellfound discover tasks (WELLFOUND_DISCOVER_EVERY_HOURS); absent means WELLFOUND_DISCOVER_EVERY_HOURS_DEFAULT. */
  wellfoundDiscoverEveryHours?: number;
}

/** Most items one Agent call of a sending step may handle (a constant, no env key): a longer quota is split into separate sequential calls, each a fresh subagent context. */
export const CHUNK_SIZE = 5;
export const INBOX_QUOTA = 5;
/** LinkedIn's messaging page is opened at most this often (minutes), a floor under INBOX_EVERY_MIN. */
export const LINKEDIN_INBOX_MIN_GAP_MIN = 60;
export const NAUKRI_DETAIL_QUOTA = 5;
export const WELLFOUND_DETAIL_QUOTA = 5;
export const WELLFOUND_DISCOVER_EVERY_HOURS_DEFAULT = 6;
/** Fallback age in hours when `due.linkedinDiscoverDue` is not given; the real schedule is next_at, a random 45 to 90 minutes (discoverNext.ts). */
export const LINKEDIN_DISCOVER_EVERY_HOURS = 1;
/** Most LinkedIn searches one wake may run (spreads the daily LINKEDIN_MAX_DISCOVER_PER_DAY ceiling over several wakes; never raises it). */
export const LINKEDIN_DISCOVER_MAX_PER_WAKE = 2;

/**
 * The names a discover task carries: at most `quota`, taken alternately from posts then jobs (each list is already ordered
 * least recently tried first by the caller). When everything fits, both lists are returned unchanged.
 */
export function pickDiscoverNames(names: DiscoverSearches, quota: number): DiscoverSearches {
  if (names.jobs.length + names.posts.length <= quota) return names;
  const posts: string[] = [];
  const jobs: string[] = [];
  for (let k = 0; posts.length + jobs.length < quota; k++) {
    if (k < names.posts.length && posts.length + jobs.length < quota) posts.push(names.posts[k]);
    if (k < names.jobs.length && posts.length + jobs.length < quota) jobs.push(names.jobs[k]);
  }
  return { ...names, jobs, posts };
}
/** Hours between code passes over the script providers (a constant, no env key). */
export const SCRIPT_DISCOVER_EVERY_HOURS = 6;
/** The pipeline stage considers every unscored job saved in the last PIPELINE_WINDOW_HOURS hours (no fixed count), read in pages of PIPELINE_LIST_PAGE (one list_unscored_jobs result must stay one tool result: 22KB passed, 54KB did not), up to a hard ceiling. Defined in src/pipelineWork.ts beside the window and dedupe rules. */
export { PIPELINE_WINDOW_HOURS, PIPELINE_MAX_JOBS_PER_WAKE_CEILING } from '../pipelineWork.js';
import { PIPELINE_MAX_JOBS_PER_WAKE_CEILING as JOBS_CEILING } from '../pipelineWork.js';
/** Matcher agents dispatched at once; the wake waits for a wave to finish before the next. */
export const PIPELINE_MATCH_WAVE = 6;
/** Unscored jobs read per `db.list_unscored_jobs` call (kind unscored, offset 0, 20, 40 ...). */
export const PIPELINE_LIST_PAGE = 20;
/** Most matched jobs one wake sends to outreach-preparer (about 7 calls and a PDF render each): the highest stored scores; only jobs with a contact, a profile or apply_capable count toward it. The rest stay matched without an outreach row and come back as already_matched. */
export const PIPELINE_MAX_PREPARE_PER_WAKE = 15;
/** Most source_tasks one source-operator task may work per wake. */
export const SOURCE_TASK_QUOTA = 10;
/** Most Naukri job pages one wake reads for descriptions (also the tool's own per-run cap). */
export const JD_FETCH_NAUKRI_PER_WAKE = 15;
/** Most LinkedIn job pages a wake reads for descriptions, only when the LinkedIn drip lane is off (the lane reads one per tick otherwise). */
export const JD_FETCH_LINKEDIN_PER_WAKE = 3;

function posInt(v: string | undefined, fallback: number): number {
  if (v === undefined || v.trim() === '') return fallback;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 10000 ? n : fallback;
}

export function loadPlanKnobs(env: NodeJS.ProcessEnv = process.env): PlanKnobs {
  return {
    inboxEveryMin: posInt(env.INBOX_EVERY_MIN, 60),
    naukriDiscoverEveryHours: posInt(env.NAUKRI_DISCOVER_EVERY_HOURS, 6),
    ...(env.WELLFOUND_DISCOVER_EVERY_HOURS !== undefined
      ? { wellfoundDiscoverEveryHours: posInt(env.WELLFOUND_DISCOVER_EVERY_HOURS, WELLFOUND_DISCOVER_EVERY_HOURS_DEFAULT) }
      : {}),
  };
}

export function planWake(i: {
  now: Date;
  quiet: QuietConfig;
  control: ControlState;
  ceilings: Record<LimitKey, CeilingStatus>;
  due: DueCounts;
  knobs: PlanKnobs;
  /** Named discovery searches; absent or empty means no discover task is planned. */
  discoverSearches?: DiscoverSearches;
  // The scheduler can run the code pass over the script providers (the driver has a `codePass`); without it no discover_scripts stage is planned.
  codePassEnabled?: boolean;
  /** False when `now` is outside LINKEDIN_ACTIVE_HOURS: no LinkedIn task is planned at all (inbox included). Absent: active. */
  linkedinActive?: boolean;
  /**
   * True when the LinkedIn drip lane is on (LINKEDIN_DRIP, default true; src/scheduler/linkedinDrip.ts): the lane does the LinkedIn inbox, accept
   * check, follow-ups and new outreach one action at a time, so a wake plans NONE of them, nor LinkedIn discover (it keeps the LinkedIn manual_url task,
   * the pipeline and apply). Absent or false: today's wake behaviour.
   */
  linkedinDrip?: boolean;
  /**
   * JOBBER_PLATFORMS (src/scheduler/platformSwitch.ts): the parts that may run. Null or absent means everything (today's plan). It only narrows:
   * a platform not listed is dropped from `allowed` like a halted one, `sources` gates the code pass and the source-operator, `apply` the apply-operator,
   * `mail` the email follow-up pull-in of the pipeline. Never widens what the control state allows.
   */
  platforms?: ReadonlySet<SwitchName> | null;
}): WakeDecision {
  const { control, ceilings, due, knobs } = i;
  if (control.killed) return { kind: 'skip', reason: 'killed', detail: control.killReason ?? undefined };
  if (control.allowed.length === 0) {
    const detail = Object.entries(control.halted)
      .filter(([, r]) => r)
      .map(([p, r]) => `${p}: ${r}`)
      .join('; ');
    return { kind: 'skip', reason: 'halted', detail: detail || undefined };
  }
  if (inQuietHours(i.now, i.quiet)) return { kind: 'skip', reason: 'quiet_hours' };

  const allowed = new Set<Platform>(control.allowed);
  const liDrip = i.linkedinDrip === true;
  // Outside the LinkedIn active hours LinkedIn is treated like a halted platform for planning: nothing is planned for it.
  if (i.linkedinActive === false) allowed.delete('linkedin');
  // JOBBER_PLATFORMS narrows the same set (intersection, never widening); the drip lane of LinkedIn is not touched by naukri or wellfound entries.
  for (const p of ['linkedin', 'naukri', 'wellfound'] as const) if (!switchOn(i.platforms, p)) allowed.delete(p);
  const sourcesOn = switchOn(i.platforms, 'sources');
  const applyOn = switchOn(i.platforms, 'apply');
  const mailOn = switchOn(i.platforms, 'mail');
  const ok = (k: LimitKey): boolean => ceilings[k].ok;
  const plats = (pairs: [DuePlatform, LimitKey[]][]): DuePlatform[] =>
    pairs.filter(([p, keys]) => allowed.has(p) && !(liDrip && p === 'linkedin') && keys.some(ok)).map(([p]) => p);

  const ORDER: Platform[] = ['linkedin', 'naukri', 'wellfound']; // stable order: linkedin first
  const byPlatform: Record<Platform, OperatorTask[]> = { linkedin: [], naukri: [], wellfound: [] };
  // Quota per task = what is due, bounded by the room left under the real ceiling (daily counter) of the action's key.
  // naukri_message is shared by Naukri follow-ups and Naukri new outreach, so room is tracked per key and spent in order.
  const room: Partial<Record<LimitKey, number>> = {};
  const roomLeft = (k: LimitKey): number => room[k] ?? Math.max(0, ceilings[k].limit - ceilings[k].used);
  const spend = (k: LimitKey, n: number): void => { room[k] = roomLeft(k) - n; };

  // Wellfound is planned only when its discovery config names a search (the scheduler passes the names only when
  // its session file exists): no session, no dispatch, so no operator call is wasted before the owner logs in.
  const wellfoundNames = i.discoverSearches?.wellfound ?? [];
  const wellfoundOn = wellfoundNames.length > 0 && allowed.has('wellfound');

  // Owner-submitted job pages for a platform operator. Planned even when nothing else is due, for every platform that is allowed
  // (not halted) and, for Wellfound, switched on (its session exists). Reading and saving a page sends nothing, so it spends no ceiling.
  const mp = due.manualPlatformTasks;
  if (mp) for (const p of ORDER) if ((mp[p] ?? 0) > 0 && allowed.has(p) && (p !== 'wellfound' || wellfoundOn)) byPlatform[p].push({ kind: 'manual_url', quota: mp[p] });

  // LinkedIn accept check: reads profiles of sent invites and marks accepted ones, so the followups task can message them.
  // Reads only, spends no ceiling; the quota is already bounded in code (ACCEPT_CHECK_MAX_PER_WAKE) by countDue.
  // The main detection is ONE read of the recent-connections page (accept_recent, at most once per 24 hours, decided in due.ts);
  // accept_check (a few profile pages, each profile at most once per 72 hours) is only the fallback for older invites.
  if (!liDrip && allowed.has('linkedin') && due.acceptRecentDue === true) byPlatform.linkedin.push({ kind: 'accept_recent', quota: 1 });
  const acceptDue = due.acceptCheckDue ?? 0;
  if (!liDrip && allowed.has('linkedin') && acceptDue > 0) {
    byPlatform.linkedin.push({ kind: 'accept_check', quota: Math.min(acceptDue, ACCEPT_CHECK_MAX_PER_WAKE) });
  }

  const inboxAge = due.inboxLastCheckedMinAgo;
  const inboxDue = inboxAge === null || inboxAge >= knobs.inboxEveryMin;
  // LinkedIn's messaging page is opened at most every LINKEDIN_INBOX_MIN_GAP_MIN minutes whatever INBOX_EVERY_MIN says.
  const linkedinInboxDue = inboxAge === null || inboxAge >= Math.max(knobs.inboxEveryMin, LINKEDIN_INBOX_MIN_GAP_MIN);
  for (const p of control.allowed) {
    if (!allowed.has(p)) continue; // only the JOBBER_PLATFORMS switch differs here (a halted platform is already out of control.allowed)
    if (p === 'linkedin' ? liDrip || !linkedinInboxDue : !inboxDue) continue;
    if (p !== 'wellfound' || wellfoundOn) byPlatform[p].push({ kind: 'inbox', quota: INBOX_QUOTA });
  }

  const withWork = (ps: DuePlatform[], by: Record<DuePlatform, number>): DuePlatform[] => ps.filter((p) => by[p] > 0);
  const followPlats = withWork(
    plats([
      ['linkedin', ['linkedin_message']],
      ['naukri', ['naukri_message']],
    ]),
    due.followupsDueByPlatform,
  );
  const outreachPlats = withWork(
    plats([
      ['linkedin', ['linkedin_invite']],
      ['naukri', ['naukri_message']],
    ]),
    due.newOutreachReadyByPlatform,
  );
  const naukriNames = i.discoverSearches?.naukri ?? [];
  const discoverPlats = naukriNames.length > 0 ? plats([['naukri', ['naukri_apply']]]) : [];

  // Each platform takes min(its due, the room left under its ceiling), in stable order.
  for (const p of followPlats) {
    const key: LimitKey = p === 'linkedin' ? 'linkedin_message' : 'naukri_message';
    const q = Math.min(due.followupsDueByPlatform[p], roomLeft(key));
    if (q > 0) {
      byPlatform[p].push({ kind: 'followups', quota: q });
      spend(key, q);
    }
  }
  for (const p of outreachPlats) {
    const key: LimitKey = p === 'linkedin' ? 'linkedin_invite' : 'naukri_message';
    const q = Math.min(due.newOutreachReadyByPlatform[p], roomLeft(key));
    if (q > 0) {
      byPlatform[p].push({ kind: 'new_outreach', quota: q });
      spend(key, q);
    }
  }
  // Newly accepted people become due for their first message in this same wake: the accept check pulls in a LinkedIn followups task
  // even when none was due at plan time (the operator reads its real queue and reports done 0 when empty).
  if (byPlatform.linkedin.some((t) => t.kind === 'accept_check' || t.kind === 'accept_recent') && !byPlatform.linkedin.some((t) => t.kind === 'followups') && ok('linkedin_message')) {
    const q = Math.min(roomLeft('linkedin_message'), CHUNK_SIZE);
    if (q > 0) byPlatform.linkedin.push({ kind: 'followups', quota: q });
  }
  const naukriDiscoverDue =
    due.naukriSearchLastHoursAgo === null || due.naukriSearchLastHoursAgo >= knobs.naukriDiscoverEveryHours;
  if (naukriDiscoverDue && discoverPlats.length > 0) {
    byPlatform.naukri.push({ kind: 'discover', quota: NAUKRI_DETAIL_QUOTA, searches: { jobs: naukriNames, posts: [] } });
  }
  // Job descriptions: a job from a snippet-only source waits for its JD before it is matched, so the fetch runs before the pipeline.
  // Naukri: bounded by what waits, JD_FETCH_NAUKRI_PER_WAKE and the room left under the daily naukri_jd_fetch ceiling. LinkedIn: one job per drip tick
  // in the lane (src/scheduler/linkedinDrip.ts); only when the lane is off does a wake read a few (also bounded by the profile-view ceiling).
  const jdw = due.jdWaiting;
  if (jdw && allowed.has('naukri') && ceilings.naukri_jd_fetch?.ok) {
    const q = Math.min(jdw.naukri, JD_FETCH_NAUKRI_PER_WAKE, roomLeft('naukri_jd_fetch'));
    if (q > 0) { byPlatform.naukri.push({ kind: 'jd_fetch', quota: q }); spend('naukri_jd_fetch', q); }
  }
  if (jdw && !liDrip && allowed.has('linkedin') && ceilings.linkedin_jd_fetch?.ok && ceilings.linkedin_profile_view?.ok) {
    const q = Math.min(jdw.linkedin, JD_FETCH_LINKEDIN_PER_WAKE, roomLeft('linkedin_jd_fetch'), roomLeft('linkedin_profile_view'));
    if (q > 0) { byPlatform.linkedin.push({ kind: 'jd_fetch', quota: q }); spend('linkedin_jd_fetch', q); spend('linkedin_profile_view', q); }
  }
  // Wellfound discovery: a named search, the daily wellfound_discover ceiling, and a last-run age (undefined: not tracked, never due).
  const wellfoundAge = due.wellfoundDiscoverLastHoursAgo;
  const wellfoundDiscoverDue =
    wellfoundAge === null || (wellfoundAge !== undefined && wellfoundAge >= (knobs.wellfoundDiscoverEveryHours ?? WELLFOUND_DISCOVER_EVERY_HOURS_DEFAULT));
  if (wellfoundOn && wellfoundDiscoverDue && ceilings.wellfound_discover?.ok !== false) {
    byPlatform.wellfound.push({ kind: 'discover', quota: WELLFOUND_DETAIL_QUOTA, searches: { jobs: wellfoundNames, posts: [] } });
  }

  // Discovery reads and saves jobs, it sends nothing, so it spends no ceiling. It needs the
  // linkedin_discover ceiling, a named search and a last-run age (undefined: not tracked, never due).
  const names = i.discoverSearches ?? { jobs: [], posts: [] };
  const nameCount = names.jobs.length + names.posts.length;
  const discoverEvery = knobs.linkedinDiscoverEveryHours ?? LINKEDIN_DISCOVER_EVERY_HOURS;
  const discoverAge = due.linkedinDiscoverLastHoursAgo;
  const discoverDue = due.linkedinDiscoverDue ?? (discoverAge === null || (discoverAge !== undefined && discoverAge >= discoverEvery));
  const discoverRoom = ceilings.linkedin_discover ? ceilings.linkedin_discover.limit - ceilings.linkedin_discover.used : 0;
  if (allowed.has('linkedin') && !liDrip && discoverDue && nameCount > 0 && ceilings.linkedin_discover?.ok && discoverRoom > 0) {
    const quota = Math.min(nameCount, discoverRoom, LINKEDIN_DISCOVER_MAX_PER_WAKE);
    byPlatform.linkedin.push({ kind: 'discover', quota, searches: pickDiscoverNames(names, quota) });
  }

  // Non-platform stages. Absent due fields mean "not tracked": nothing is planned from them.
  const stages: Stage[] = [];
  const scriptAge = due.scriptDiscoverLastHoursAgo;
  const scriptDue = sourcesOn && i.codePassEnabled === true && (scriptAge === null || (scriptAge !== undefined && scriptAge >= SCRIPT_DISCOVER_EVERY_HOURS));
  // Owner-submitted requests: ingested in code at the start of the wake. They may create manual_url source tasks (unknown hosts), so
  // the source-operator and the pipeline are planned for them even though the rows do not exist yet at plan time.
  const manualPending = due.manualRequestsPending ?? 0;
  if (manualPending > 0) stages.push({ operator: 'code', kind: 'manual', quota: manualPending });
  if (scriptDue) stages.push({ operator: 'code', kind: 'discover_scripts', quota: 1 });
  const sourceTasks = sourcesOn ? (due.sourceTasksQueued ?? 0) + manualPending : 0;
  if (sourceTasks > 0) stages.push({ operator: 'source-operator', kind: 'discover_agent', quota: Math.min(sourceTasks, SOURCE_TASK_QUOTA) });
  const newJobsExpected =
    scriptDue || sourceTasks > 0 || manualPending > 0 || ORDER.some((p) => byPlatform[p].some((t) => t.kind === 'manual_url')) || byPlatform.linkedin.some((t) => t.kind === 'discover') || byPlatform.naukri.some((t) => t.kind === 'discover') || byPlatform.wellfound.some((t) => t.kind === 'discover') || byPlatform.naukri.some((t) => t.kind === 'jd_fetch') || byPlatform.linkedin.some((t) => t.kind === 'jd_fetch');
  const unmatched = due.unmatchedJobs ?? 0;
  const matchedWaiting = due.matchedAwaitingPrepare ?? 0;
  // Email follow-ups need the reply check the pipeline stage starts with (step 0b), so they pull the stage in.
  const pipelineDue = unmatched > 0 || matchedWaiting > 0 || newJobsExpected || (due.ownerInstructionsPending ?? 0) > 0 || (mailOn && (due.emailFollowupsReady ?? 0) > 0) || (due.priorityWaiting ?? 0) > 0;

  // The pipeline creates work in this same wake (matches, enqueued outreach rows), so like mail it pulls in LinkedIn
  // new_outreach even when the due count was 0 at plan time. The operator reads its real queue (outreach.next_contacts)
  // and reports done 0 when nothing is ready. Never for Naukri: cold Naukri outreach is not possible by design.
  if (!liDrip && pipelineDue && allowed.has('linkedin') && ceilings.linkedin_invite?.ok && !byPlatform.linkedin.some((t) => t.kind === 'new_outreach')) {
    const q = roomLeft('linkedin_invite');
    if (q > 0) byPlatform.linkedin.push({ kind: 'new_outreach', quota: q });
  }

  const tasks: Assignment[] = ORDER.filter((p) => byPlatform[p].length > 0).map((p) => ({
    operator: `${p}-operator` as Operator,
    platform: p,
    tasks: byPlatform[p],
  }));

  if (pipelineDue) stages.push({ operator: 'pipeline', kind: 'pipeline', quota: Math.max(Math.min(unmatched + matchedWaiting, JOBS_CEILING), manualPending > 0 ? 1 : 0) });
  // No mail stage: the wake only enqueues email. Cold emails and email follow-ups are sent one at a time by the mail drip lane
  // (src/scheduler/mailDrip.ts), never inside a wake, so queued email alone is not wake work.
  // Apply: its own quota = the smaller of what is left of MAX_APPLIES_PER_DAY and of APPLY_MAX_ATTEMPTS_PER_DAY.
  // Emitted last, only when queued apply rows exist and quota remains (plan 8G-2 task 21).
  const applyQueued = due.applyQueued ?? 0;
  const attempt = ceilings.apply_attempt;
  const applyQuota = Math.min(due.appliesLeftToday ?? 0, attempt ? Math.max(0, attempt.limit - attempt.used) : 0);
  // The pipeline pulls apply in too (it may enqueue apply rows this wake); the operator reads db.list_queued_outreach.
  if (applyOn && (applyQueued > 0 || pipelineDue) && applyQuota > 0) stages.push({ operator: 'apply-operator', kind: 'apply', quota: applyQuota });

  if (tasks.length > 0 || stages.length > 0) return { kind: 'run', tasks, ...(stages.length > 0 ? { stages } : {}) };

  const allowedTotal = (by: Record<DuePlatform, number>): number => control.allowed.filter((p) => allowed.has(p) && !(liDrip && p === 'linkedin')).reduce((n, p) => n + (p === 'wellfound' ? 0 : by[p]), 0);
  const workExists =
    allowedTotal(due.followupsDueByPlatform) > 0 ||
    allowedTotal(due.newOutreachReadyByPlatform) > 0 ||
    (naukriDiscoverDue && naukriNames.length > 0 && allowed.has('naukri')) ||
    (wellfoundOn && wellfoundDiscoverDue) ||
    (applyOn && applyQueued > 0);
  return { kind: 'skip', reason: workExists ? 'ceilings_exhausted' : 'nothing_due' };
}

/** The call sizes of a sending step: `quota` split into pieces of at most CHUNK_SIZE (12 gives 5, 5, 2). */
export function chunkQuota(quota: number): number[] {
  const out: number[] = [];
  for (let left = quota; left > 0; left -= CHUNK_SIZE) out.push(Math.min(left, CHUNK_SIZE));
  return out;
}

/**
 * The wake in execution order: 0 manual requests (code, only when some are pending), 1 code pass over the script providers, 2 source-operator, 3 LinkedIn then Naukri discover,
 * 4 pipeline (sweep, reply check, match, vetoes, contacts, prepare), 5 mail-operator, 6 linkedin-operator then naukri-operator
 * for inbox, followups and new_outreach, 7 apply-operator.
 */
export function stepOrder(d: Extract<WakeDecision, { kind: 'run' }>): Step[] {
  const out: Step[] = [];
  const stage = (kind: TaskKind): void => {
    const s = d.stages?.find((x) => x.kind === kind);
    if (s) out.push({ operator: s.operator, kind: s.kind, quota: s.quota });
  };
  stage('manual');
  stage('discover_scripts');
  stage('discover_agent');
  for (const a of d.tasks) for (const t of a.tasks) if (t.kind === 'manual_url') out.push({ operator: a.operator, platform: a.platform, kind: t.kind, quota: t.quota });
  for (const a of d.tasks) for (const t of a.tasks) if (t.kind === 'discover') out.push({ operator: a.operator, platform: a.platform, kind: t.kind, quota: t.quota, searches: t.searches });
  // jd_fetch reads the full job description of jobs found without one; it runs before the pipeline so those jobs are matched in the same wake.
  for (const a of d.tasks) for (const t of a.tasks) if (t.kind === 'jd_fetch') out.push({ operator: a.operator, platform: a.platform, kind: t.kind, quota: t.quota });
  // accept_recent (one page) and accept_check (a few profiles) read only and must run before the followups steps so a newly accepted person can be messaged in the same wake.
  for (const a of d.tasks) for (const t of a.tasks) if (t.kind === 'accept_recent') out.push({ operator: a.operator, platform: a.platform, kind: t.kind, quota: t.quota });
  for (const a of d.tasks) for (const t of a.tasks) if (t.kind === 'accept_check') out.push({ operator: a.operator, platform: a.platform, kind: t.kind, quota: t.quota });
  stage('pipeline');
  stage('mail');
  for (const a of d.tasks) for (const t of a.tasks) {
    if (t.kind === 'discover' || t.kind === 'manual_url' || t.kind === 'accept_check' || t.kind === 'accept_recent' || t.kind === 'jd_fetch') continue;
    const sending = t.kind === 'followups' || t.kind === 'new_outreach';
    out.push({ operator: a.operator, platform: a.platform, kind: t.kind, quota: t.quota, ...(sending ? { chunks: chunkQuota(t.quota) } : {}) });
  }
  stage('apply');
  const apply = out[out.length - 1];
  if (apply?.kind === 'apply') apply.chunks = chunkQuota(apply.quota);
  return out;
}
