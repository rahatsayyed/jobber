// src/setup/limitsCatalog.ts
// One catalog of every env-configurable limit. Defaults and ranges are copied from the code
// (src/outreach/config.ts, src/outreach/tuning.ts, src/outreach/cadence.ts and the direct
// process.env readers); tests/setup-limits-catalog.test.ts fails if they drift.
import { GAPS_DAYS } from '../outreach/cadence.js';
import { parseMatchThreshold } from '../matchRubric.js';
import {
  APPLY_HOST_PLATFORM_IDS, DEFAULT_HOST_CAP, MAX_HOST_CAP, MIN_HOST_CAP, TOP_LEVEL_KEY, hostCapKey,
} from '../webcore/hostCaps.js';

export type LimitGroup =
  | 'daily-caps'
  | 'per-company'
  | 'quiet-hours'
  | 'spacing'
  | 'cooldowns'
  | 'matching';

export interface LimitSpec {
  key: string; // env var name
  group: LimitGroup;
  default: number | string; // string only for the comma-list settings (CADENCE_GAPS_DAYS, EMAIL_FOLLOWUP_GAPS_DAYS)
  min: number;
  max: number;
  unit: string; // 'per day', 'hour 0-23', 'seconds', 'minutes', 'days', 'percent', 'score'
  what: string;
  raiseNote?: string;
}

export const LIMITS: LimitSpec[] = [
  // matching and sending
  { key: 'MATCH_THRESHOLD', group: 'matching', default: 4, min: 0, max: 100, unit: 'score',
    what: 'Jobs scoring below this match score are skipped and never contacted. The score is the career-ops Global score on the 1 to 5 scale (one decimal), so 4 is 4.0 of 5, career-ops "good match, worth applying" (3.5 to 3.9 is "decent but not ideal", below 3.5 is a skip). Write it on the 1 to 5 scale (3.5, 4, 4.5). An old 0 to 100 value (60, 80) still works: it is divided by 20 (60 is 3.0, 80 is 4.0) and the doctor warns you to rewrite it.',
    raiseNote: 'Lowering it sends outreach for weaker matches (3.5 is "decent but not ideal", which career-ops recommends against).' },
  { key: 'SEND_LIMIT_PER_RUN', group: 'daily-caps', default: 1, min: 0, max: 100, unit: 'per day',
    what: 'Daily cap on cold emails and follow-ups sent by wakes and /followups (a daily counter shared by every run that day). The mail drip lane is capped by EMAIL_MAX_PER_DAY instead and ignores this number, except that a value of 0 is the emergency brake: it stops ALL email, drip included.',
    raiseNote: 'More email from one address raises spam-folder and bounce risk.' },
  { key: 'EMAIL_MAX_PER_DAY', group: 'daily-caps', default: 0, min: 0, max: 100000, unit: 'per day',
    what: 'Optional daily cap on emails sent by the mail drip lane (0 or unset means no cap; the slow spacing is the protection). This is the drip cap; SEND_LIMIT_PER_RUN does not limit the drip, but setting it to 0 still stops all email. Counted in the shared send_email daily counter.',
    raiseNote: 'More email from one address raises spam-folder and bounce risk.' },
  { key: 'EMAIL_DRIP_MIN_BATCH', group: 'spacing', default: 2, min: 1, max: 20, unit: 'emails',
    what: 'Fewest emails the mail drip lane sends in one tick (the batch size is drawn between the min and the max).',
    raiseNote: 'Bigger batches look more like a flood to the mail provider.' },
  { key: 'EMAIL_DRIP_MAX_BATCH', group: 'spacing', default: 3, min: 1, max: 20, unit: 'emails',
    what: 'Most emails the mail drip lane sends in one tick.',
    raiseNote: 'Bigger batches look more like a flood to the mail provider.' },
  { key: 'EMAIL_DRIP_MIN_GAP_MIN', group: 'spacing', default: 5, min: 1, max: 1440, unit: 'minutes',
    what: 'Shortest random wait between two mail drip ticks (a tick sends one small batch).',
    raiseNote: 'A shorter gap sends email faster and raises spam-folder risk.' },
  { key: 'EMAIL_DRIP_MAX_GAP_MIN', group: 'spacing', default: 8, min: 1, max: 1440, unit: 'minutes',
    what: 'Longest random wait between two mail drip ticks. Must not be below the minimum.',
    raiseNote: 'A shorter gap sends email faster and raises spam-folder risk.' },
  { key: 'EMAIL_DRIP_INTRA_PAUSE_MIN_SEC', group: 'spacing', default: 10, min: 0, max: 3600, unit: 'seconds',
    what: 'Shortest random pause between two emails inside one drip tick.',
    raiseNote: 'Back-to-back sends look like a flood to the mail provider.' },
  { key: 'EMAIL_DRIP_INTRA_PAUSE_MAX_SEC', group: 'spacing', default: 40, min: 0, max: 3600, unit: 'seconds',
    what: 'Longest random pause between two emails inside one drip tick. Must not be below the minimum.',
    raiseNote: 'Back-to-back sends look like a flood to the mail provider.' },
  { key: 'LINKEDIN_DRIP_MIN_GAP_MIN', group: 'spacing', default: 8, min: 1, max: 1440, unit: 'minutes',
    what: 'Shortest random wait between two LinkedIn drip actions (the LinkedIn drip lane does exactly ONE action per tick: an inbox read, a reply, an accept check, a DM or an invite).',
    raiseNote: 'A shorter gap makes LinkedIn activity burstier, which is what drew the LinkedIn warning.' },
  { key: 'LINKEDIN_DRIP_MAX_GAP_MIN', group: 'spacing', default: 20, min: 1, max: 1440, unit: 'minutes',
    what: 'Longest random wait between two LinkedIn drip actions. Must not be below the minimum.',
    raiseNote: 'A shorter gap makes LinkedIn activity burstier, which is what drew the LinkedIn warning.' },
  { key: 'LINKEDIN_INBOX_MIN_GAP_MIN', group: 'spacing', default: 60, min: 5, max: 1440, unit: 'minutes',
    what: 'The LinkedIn messaging inbox is read at most this often by the LinkedIn drip lane (the inbox read comes first when it is due, so replies are seen before anything is sent).',
    raiseNote: 'Reading the inbox more often adds LinkedIn page loads.' },
  { key: 'LINKEDIN_SESSION_RUN_MIN', group: 'spacing', default: 35, min: 10, max: 60, unit: 'minutes',
    what: 'LinkedIn session run mode (LINKEDIN_DRIP_MODE=session, the default): how long ONE session run lasts. Inside it the linkedin window does one item after another (inbox, replies, searches, JD reads, accept check, DMs, invites, Easy Apply), then rests for a break. A value outside 10 to 60 stops the lane (bad_config).',
    raiseNote: 'A longer run puts more LinkedIn activity in one sitting.' },
  { key: 'LINKEDIN_SESSION_ITEM_GAP_MIN_SEC', group: 'spacing', default: 20, min: 0, max: 600, unit: 'seconds',
    what: 'Shortest random pause between two items inside one LinkedIn session run (session mode only).',
    raiseNote: 'A shorter pause makes the run look less human.' },
  { key: 'LINKEDIN_SESSION_ITEM_GAP_MAX_SEC', group: 'spacing', default: 90, min: 0, max: 600, unit: 'seconds',
    what: 'Longest random pause between two items inside one LinkedIn session run. Must not be below the minimum.',
    raiseNote: 'A shorter pause makes the run look less human.' },
  { key: 'LINKEDIN_SESSION_BREAK_MIN_MIN', group: 'spacing', default: 30, min: 1, max: 1440, unit: 'minutes',
    what: 'Shortest random break between two LinkedIn session runs (the window is cleared first). Stored in the database, so a restart does not reset it.',
    raiseNote: 'A shorter break means LinkedIn is active for a larger part of the day.' },
  { key: 'LINKEDIN_SESSION_BREAK_MAX_MIN', group: 'spacing', default: 60, min: 1, max: 1440, unit: 'minutes',
    what: 'Longest random break between two LinkedIn session runs. Must not be below the minimum.',
    raiseNote: 'A shorter break means LinkedIn is active for a larger part of the day.' },
  { key: 'EMAIL_REPLY_NUDGE_DAYS', group: 'cooldowns', default: 3, min: 1, max: 30, unit: 'days',
    what: 'Days of silence after an automatic email reply before the one nudge follow-up for that thread is drafted (only when EMAIL_REPLY_NUDGE=true).',
    raiseNote: 'A shorter wait nudges recruiters sooner and can feel pushy.' },
  { key: 'REPLY_CHECK_EVERY_MIN', group: 'spacing', default: 60, min: 10, max: 1440, unit: 'minutes',
    what: 'How often the drip lanes look for replies: the mail lane reads Gmail (at daemon start and then this often) and tells you on Telegram; the LinkedIn inbox follows it unless LINKEDIN_INBOX_MIN_GAP_MIN is set. Replies come before any send. A reply check sends nothing.',
    raiseNote: 'A longer gap means you hear about a reply later; a shorter one reads Gmail more often.' },
  { key: 'WAKE_IDLE_MAX_MIN', group: 'spacing', default: 60, min: 10, max: 240, unit: 'minutes',
    what: 'Longest wait between two wakes. Wakes start 10 minutes apart; after a wake that did nothing at all the wait doubles (10, 20, 40) up to this value, and any progress, a manual request, an owner forced wake or a daemon start resets it to 10. 10 turns the adaptive wait off (fixed 10 minutes).',
    raiseNote: 'A longer cap saves model runs, but new work that is not a manual request or new jobs waits longer for the next wake.' },
  { key: 'MAX_APPLIES_PER_DAY', group: 'daily-caps', default: 100, min: 0, max: 100000, unit: 'per day',
    what: 'Applications submitted per day by the browser (company-site ATS) applier. LinkedIn Easy Apply, Naukri and Wellfound each have their own daily cap.',
    raiseNote: 'High volume on the LinkedIn account can trigger LinkedIn restrictions.' },
  { key: 'MAX_LINKEDIN_SEARCHES_PER_DAY', group: 'daily-caps', default: 10, min: 0, max: 100000, unit: 'per day',
    what: 'LinkedIn people-search PAGES opened per day from the main account (the last-resort source of linkedin_find_profiles; search-engine, Google PSE, Tavily and Serper lookups do not count here).',
    raiseNote: 'Heavy searching is a common trigger for LinkedIn rate limits.' },
  { key: 'HUNTER_MONTHLY_CAP', group: 'daily-caps', default: 50, min: 0, max: 100000, unit: 'per month',
    what: 'Hunter.io credits spent per month on email lookups (last-resort source).',
    raiseNote: 'Hunter credits cost money beyond the plan.' },
  { key: 'SERPER_DAILY_BUDGET', group: 'daily-caps', default: 20, min: 0, max: 100000, unit: 'per day',
    what: 'Serper searches per day for contact finding (reached only after the cache and browser dorking miss).',
    raiseNote: 'Serper credits cost money beyond the free allowance.' },
  { key: 'GOOGLE_PSE_DAILY_BUDGET', group: 'daily-caps', default: 90, min: 0, max: 100000, unit: 'per day',
    what: 'Google Programmable Search queries per day (contact finding and LinkedIn people search). The free tier is 100 queries a day.',
    raiseNote: 'Google bills queries beyond the free 100 per day.' },
  { key: 'TAVILY_DAILY_BUDGET', group: 'daily-caps', default: 30, min: 0, max: 100000, unit: 'per day',
    what: 'Tavily searches per day (contact finding and LinkedIn people search).',
    raiseNote: 'Tavily credits cost money beyond the free allowance.' },
  { key: 'SERPER_MONTHLY_BUDGET', group: 'daily-caps', default: 200, min: 0, max: 1000000, unit: 'per month',
    what: 'Serper searches per calendar month for contact finding.',
    raiseNote: 'Serper credits cost money beyond the free allowance.' },

  // outreach config
  { key: 'LINKEDIN_MAX_INVITES_PER_DAY', group: 'daily-caps', default: 25, min: 0, max: 100000, unit: 'per day',
    what: 'LinkedIn connection invitations sent per day.',
    raiseNote: 'LinkedIn itself limits invitations; going above its limit risks a restriction.' },
  { key: 'LINKEDIN_MAX_MESSAGES_PER_DAY', group: 'daily-caps', default: 25, min: 0, max: 100000, unit: 'per day',
    what: 'LinkedIn direct messages sent per day.',
    raiseNote: 'Many messages to people you just met look like spam.' },
  { key: 'LINKEDIN_MAX_EASY_APPLIES_PER_DAY', group: 'daily-caps', default: 30, min: 0, max: 100000, unit: 'per day',
    what: 'LinkedIn Easy Apply applications submitted per day by the LinkedIn drip lane (Easy Apply is on by default; set APPLY_LINKEDIN_EASY=false to turn it off). 0 means none.',
    raiseNote: 'Many Easy Apply submissions in a day look automated to LinkedIn; keep it low.' },
  { key: 'NAUKRI_MAX_APPLIES_PER_DAY', group: 'daily-caps', default: 30, min: 0, max: 100000, unit: 'per day',
    what: 'Naukri applications per day.' },
  { key: 'NAUKRI_MAX_MESSAGES_PER_DAY', group: 'daily-caps', default: 40, min: 0, max: 100000, unit: 'per day',
    what: 'Naukri recruiter messages per day.' },
  { key: 'WELLFOUND_MAX_APPLIES_PER_DAY', group: 'daily-caps', default: 30, min: 0, max: 100000, unit: 'per day',
    what: 'Wellfound applications per day.' },
  { key: 'WELLFOUND_MAX_MESSAGES_PER_DAY', group: 'daily-caps', default: 20, min: 0, max: 100000, unit: 'per day',
    what: 'Wellfound thread messages per day (replies on a verified thread only; no cold messages).' },
  { key: 'WELLFOUND_MAX_DISCOVER_PER_DAY', group: 'daily-caps', default: 12, min: 0, max: 100000, unit: 'per day',
    what: 'Wellfound named job searches per day from the logged-in account.',
    raiseNote: 'Heavy searching on a logged-in account can trigger a bot wall.' },
  { key: 'APPLY_MAX_ATTEMPTS_PER_DAY', group: 'daily-caps', default: 30, min: 0, max: 100000, unit: 'per day',
    what: 'Browser application attempts per day across all company sites and ATS hosts (submitted or not).',
    raiseNote: 'Keep it above the per-host cap, or it undercuts it.' },
  { key: 'APPLY_MAX_EXTERNAL_RESOLVES_PER_DAY', group: 'daily-caps', default: 100, min: 0, max: 100000, unit: 'per day',
    what: 'Naukri, Wellfound and LinkedIn jobs per day whose company-site apply link is resolved (one click on the platform control) so the generic applier can take them.',
    raiseNote: 'Each resolve loads a company page and counts as an apply click on the platform; keep it near the daily apply caps.' },
  { key: 'SITE_MAX_ACCOUNTS_PER_DAY', group: 'daily-caps', default: 2, min: 0, max: 100000, unit: 'per day',
    what: 'New accounts created on company sites and ATS hosts per day.',
    raiseNote: 'Many new accounts in a day look automated and get blocked.' },
  { key: 'LINKEDIN_MAX_DISCOVER_PER_DAY', group: 'daily-caps', default: 6, min: 0, max: 100000, unit: 'per day',
    what: 'LinkedIn job and post discovery searches per day from the main account.',
    raiseNote: 'Heavy searching is a common trigger for LinkedIn rate limits.' },
  { key: 'LINKEDIN_MAX_PROFILE_VIEWS_PER_DAY', group: 'daily-caps', default: 40, min: 0, max: 100000, unit: 'per day',
    what: 'LinkedIn profile pages (/in/) opened per day by the main account session (linkedin_open and the accepted-invite check).',
    raiseNote: 'High-volume profile viewing is what LinkedIn warns about as automated data access.' },
  { key: 'NAUKRI_MAX_JD_FETCH_PER_DAY', group: 'daily-caps', default: 60, min: 0, max: 100000, unit: 'per day',
    what: 'Naukri job pages opened per day to read the full job description of a job found without one (typed read, nothing is sent). A job waits for its description before it is matched, tailored, emailed or applied to.',
    raiseNote: 'Each fetch loads a job page from the logged-in account; the wake also reads at most 15 per run, 3 to 8 seconds apart.' },
  { key: 'LINKEDIN_MAX_JD_FETCH_PER_DAY', group: 'daily-caps', default: 20, min: 0, max: 100000, unit: 'per day',
    what: 'LinkedIn job pages opened per day by the drip lane to read the full job description of a job found without one (one per tick, typed read, nothing is sent). Each fetch also counts as a profile view.',
    raiseNote: 'Opening many job pages from the main account is automated-looking traffic; keep it low.' },
  { key: 'LINKEDIN_MAX_CARD_CLICKS_PER_DAY', group: 'daily-caps', default: 150, min: 0, max: 100000, unit: 'per day',
    what: 'Job cards clicked per day in the LinkedIn jobs search to read the job description from the right-hand pane (and a job id when the card has none). A click loads no extra page; it does not use the job page fetch ceiling.',
    raiseNote: 'Many fast clicks look automated; the search also waits 1.5 to 3.5 seconds between clicks and stops on any warning page.' },
  { key: TOP_LEVEL_KEY, group: 'daily-caps', default: DEFAULT_HOST_CAP, min: MIN_HOST_CAP, max: MAX_HOST_CAP, unit: 'per host per day',
    what: 'Applications per day to one company or ATS host, used for every platform without its own APPLY_MAX_PER_HOST_<ID> value.',
    raiseNote: 'Many applications to one host in a day can get the account flagged.' },
  ...APPLY_HOST_PLATFORM_IDS.map((id): LimitSpec => ({
    key: hostCapKey(id), group: 'daily-caps', default: DEFAULT_HOST_CAP, min: MIN_HOST_CAP, max: MAX_HOST_CAP, unit: 'per host per day',
    what: `Applications per day to one ${id} host. Unset or invalid falls back to APPLY_MAX_PER_HOST, then ${DEFAULT_HOST_CAP}.`,
  })),
  { key: 'COMPANY_CONTACT_LIMIT', group: 'per-company', default: 2, min: 0, max: 100000, unit: 'people',
    what: 'Most people contacted at one company, so a team is not flooded.' },
  { key: 'SPECULATIVE_COMPANY_LIMIT', group: 'per-company', default: 2, min: 0, max: 100000, unit: 'people',
    what: 'Most people contacted at one company when there is no open posting (speculative outreach).' },
  { key: 'QUIET_HOURS_START', group: 'quiet-hours', default: 1, min: 0, max: 23, unit: 'hour 0-23',
    what: 'Hour (local time) when quiet hours begin and no outreach is sent.' },
  { key: 'QUIET_HOURS_END', group: 'quiet-hours', default: 7, min: 0, max: 23, unit: 'hour 0-23',
    what: 'Hour (local time) when quiet hours end and outreach may resume.' },

  // spacing
  { key: 'APPLY_MAX_STEPS', group: 'spacing', default: 12, min: 1, max: 50, unit: 'steps',
    what: 'Next, back and save clicks one browser application may make before the applier stops.',
    raiseNote: 'A form that needs more steps than this is usually a loop or the wrong page.' },
  { key: 'APPLY_HOST_COOLDOWN_DAYS', group: 'spacing', default: 7, min: 1, max: 90, unit: 'days',
    what: 'Days the browser applier leaves a host alone after two blocks (captcha, MFA, phone check, bot wall) within 7 days.',
    raiseNote: 'Shorter cooldowns retry a site that already stopped us.' },

  // cooldowns and cadence
  { key: 'COOLDOWN_IGNORED_DAYS', group: 'cooldowns', default: 75, min: 1, max: 3650, unit: 'days',
    what: 'Days before contacting someone again after a sequence they ignored.' },
  { key: 'COOLDOWN_NOT_NOW_DAYS', group: 'cooldowns', default: 75, min: 1, max: 3650, unit: 'days',
    what: 'Days before contacting someone again after they said not now.' },
  { key: 'COOLDOWN_EXPLICIT_STOP_DAYS', group: 'cooldowns', default: 120, min: 1, max: 3650, unit: 'days',
    what: 'Days before contacting someone again after they asked you to stop.',
    raiseNote: 'Lowering it risks re-contacting people who asked to be left alone.' },
  { key: 'CADENCE_GAPS_DAYS', group: 'cooldowns', default: GAPS_DAYS.join(','), min: 1, max: 365, unit: 'days',
    what: 'Comma list of days between touches in a sequence, one number per follow-up gap (5 values, each 1 to 365).',
    raiseNote: 'Shorter gaps feel pushy.' },
  { key: 'EMAIL_FOLLOWUP_GAPS_DAYS', group: 'cooldowns', default: '3,4,5,7', min: 1, max: 365, unit: 'days',
    what: 'Comma list of quiet days before each autonomous email follow-up (4 values: three follow-ups, then the feedback message). Used only when FOLLOWUPS_AUTONOMOUS=true; independent of CADENCE_GAPS_DAYS.',
    raiseNote: 'Shorter gaps feel pushy.' },
  { key: 'FOLLOWUP_CHECK_MAX_AGE_MIN', group: 'cooldowns', default: 30, min: 5, max: 240, unit: 'minutes',
    what: 'Longest age of the last clean reply check that still lets an autonomous email follow-up be claimed for sending.',
    raiseNote: 'A longer window lets a follow-up go out after a reply that arrived since the last check.' },
];

export function specFor(key: string): LimitSpec | undefined {
  return LIMITS.find((l) => l.key === key);
}

function intIn(raw: string, min: number, max: number): string | null {
  const t = raw.trim();
  if (t === '') return 'value is empty';
  if (!/^\d+$/.test(t)) return `"${t}" is not a whole number`;
  const n = Number(t);
  if (n < min || n > max) return `${n} is outside ${min}..${max}`;
  return null;
}

// null = ok, else the reason. Mirrors the loaders: whole numbers only, inside min..max.
export function validateLimit(spec: LimitSpec, raw: string): string | null {
  if (spec.key === 'MATCH_THRESHOLD') return raw.trim() === '' ? 'value is empty' : (parseMatchThreshold(raw).invalid ?? null); // 4.0 on the 1 to 5 scale; an old 80 is read as 4.0
  if (typeof spec.default === 'string') {
    if (raw.trim() === '') return 'value is empty';
    const want = String(spec.default).split(',').length;
    const parts = raw.split(',');
    if (parts.length !== want) return `needs exactly ${want} comma-separated numbers`;
    for (const p of parts) {
      const r = intIn(p, spec.min, spec.max);
      if (r) return r;
    }
    return null;
  }
  return intIn(raw, spec.min, spec.max);
}

const PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['EMAIL_DRIP_MIN_BATCH', 'EMAIL_DRIP_MAX_BATCH'],
  ['EMAIL_DRIP_MIN_GAP_MIN', 'EMAIL_DRIP_MAX_GAP_MIN'],
  ['EMAIL_DRIP_INTRA_PAUSE_MIN_SEC', 'EMAIL_DRIP_INTRA_PAUSE_MAX_SEC'],
  ['LINKEDIN_DRIP_MIN_GAP_MIN', 'LINKEDIN_DRIP_MAX_GAP_MIN'],
  ['LINKEDIN_SESSION_ITEM_GAP_MIN_SEC', 'LINKEDIN_SESSION_ITEM_GAP_MAX_SEC'],
  ['LINKEDIN_SESSION_BREAK_MIN_MIN', 'LINKEDIN_SESSION_BREAK_MAX_MIN'],
];

// The mail and LinkedIn drip lanes stop (bad_config) when a min is above its max, so say it out loud.
export function validatePairs(values: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [lo, hi] of PAIRS) {
    const a = values[lo];
    const b = values[hi];
    if (a === undefined || b === undefined) continue;
    const x = Number(a);
    const y = Number(b);
    if (Number.isFinite(x) && Number.isFinite(y) && x > y) {
      out.push(`${lo} (${x}) is above ${hi} (${y}); the drip lane that reads them would stop (bad_config) until fixed`);
    }
  }
  return out;
}
