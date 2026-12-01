import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { languageGate, type LanguageConfig } from './languageGate.js';
import { ageDays, deadlinePassed, staleFlag } from './freshness.js';
import { assessLegitimacy, type Legitimacy } from './legitimacy.js';
import { mentionedTargetRegion, specificTargets, targetRegionEvidence, type TargetRegions } from './targetRegions.js';
import { hasRequirementSignal, POST_EMPTY_REASON, POST_SOURCE, POST_THIN_FLAG, POST_TITLE_FALLBACK_PREFIX } from './lib/postSignals.js';
import { NO_COMPANY_FLAG, NO_COMPANY_REASON, WELLFOUND_SOURCE } from './wellfound/company.js';
import { checkRole, type RoleGateConfig } from './roleGate.js';
import { onsiteCityVerdict } from './onsiteCities.js';
import { findRestriction, isRemotePosting, REGION_WORD } from './remotePolicy.js';

// Why a model location FAIL may be shown as a FLAG, or null (FAIL stays). Never when a restriction marker (src/remotePolicy.ts) is in the
// location, title or the first 20000 characters of the description. Otherwise: real target-region evidence (targetRegionEvidence), or, with
// remote_anywhere on, a remote posting (isRemotePosting; on-site mentions win, so on-site elsewhere stays FAIL).
function locationDowngrade(rawJob: { title: string; description: string; location?: string | null; remote?: boolean }, tr: TargetRegions): { flag: string } | null {
  // Board jobs carry their location in the first description line ("Location: Remote, US only (remote)"): it is the location string here,
  // so the location-scope markers ("only", "based in", "-based") run on it. A job.location parameter, when given, is added to it.
  const line = /^Location: ([^\n]{0,300})/.exec(String(rawJob.description ?? ''))?.[1] ?? '';
  const job = { ...rawJob, location: [rawJob.location, line].filter((x) => x && String(x).trim()).join('; ') };
  const specific = specificTargets(tr.targets);
  const exempt = [...specific, ...tr.home]; // a marker whose subject is a target or home place ("must be located in the UAE", "within India") is no restriction
  const restricted = findRestriction(job.location, { scope: 'location', targets: exempt })
    ?? findRestriction(`${job.title}\n${job.description}`, { scope: 'posting', targets: exempt });
  if (restricted) return null;
  // a bare continent or region in the location ("Remote, Europe") means the role is restricted to it, unless it is also worldwide
  const lowLoc = job.location.toLowerCase();
  if (REGION_WORD.test(lowLoc) && !/(?<![a-z])(?:worldwide|global|anywhere in the world)(?![a-z])/.test(lowLoc) && !mentionedTargetRegion(job.location, tr.home)) return null;
  const hit = targetRegionEvidence(job, tr.targets);
  if (hit) return { flag: `location FLAG: the matcher said FAIL but the posting names target region "${hit}" (relocation, visa or residency may be needed: check the posting)` };
  if (tr.remote_anywhere === true && isRemotePosting(job)) return { flag: 'location FLAG: remote role based elsewhere: verify eligibility' };
  return null;
}

export type Verdict = 'PASS' | 'FAIL' | 'FLAG';

export interface JobFacts { company?: string | null; source?: string | null; url?: string | null; apply_url?: string | null; posted_at?: string | null; deadline?: string | null; acted?: boolean; overridden?: boolean; hard_stops?: string[]; repost_count?: number; snapshot_chars?: number; hard_stops_unreadable?: boolean }
/** `languagesInvalid` (with `languages: null`) = config file present but an entry is invalid; null alone = file missing. */
export interface VetoExtras {
  facts?: JobFacts; now?: Date; languages?: LanguageConfig | null; languagesInvalid?: string;
  // Target regions (user-data/target-regions.json). undefined = caller does not use them; null (+ targetRegionsInvalid) = the file is invalid: no downgrade, a flag.
  targetRegions?: TargetRegions | null; targetRegionsInvalid?: string;
  // Role gate (src/roleGate.ts). undefined = caller does not use it. `roleGateInvalid` = the config file is invalid and the built-in defaults ran: a flag.
  roleGate?: RoleGateConfig; roleGateInvalid?: string;
}
/** `gate_flags` (excluded jobs only): the soft flags computed anyway, persisted by saveGateResults while `flags` stays empty. */
export interface VetoResult { excluded: boolean; reason?: string; flags: string[]; gate_flags?: string[]; legitimacy?: Legitimacy; language_note?: string | null }

export function applyVetoes(
  m: { job_id: string; score: number; location_verdict?: Verdict; language_gate?: Verdict },
  job: { title: string; description: string; location?: string | null; remote?: boolean },
  dealBreakers: string[],
  extras?: VetoExtras,
): VetoResult {
  const flags: string[] = [];
  const now = extras?.now ?? new Date();
  const ts = extras?.languages ? languageGate(job.description, extras.languages.declared, { confirmed: extras.languages.confirmed }) : null;
  // No facts at all (unknown job id, no db row): skip fact-based legitimacy so old-call-shape callers see no new noise.
  const hasFacts = !!extras?.facts && Object.keys(extras.facts).length > 0;
  const legit = extras && hasFacts ? assessLegitimacy({
    id: m.job_id, title: job.title, description: job.description, url: extras.facts?.url, apply_url: extras.facts?.apply_url,
    repost_count: extras.facts?.repost_count, age_days: ageDays(extras.facts?.posted_at, now),
    source: extras.facts?.source, snapshot_chars: extras.facts?.snapshot_chars,
  }) : undefined;
  const more = extras ? { legitimacy: legit, language_note: ts?.note ?? null } : {};
  // Soft flags are computed up front so an exclusion keeps them in gate_flags (the returned `flags` stay empty on exclusion).
  const soft: string[] = [];
  // Backstop for the model's location verdict: a FAIL on a posting that names a target region (Gulf by default) is shown as a FLAG, never passed silently.
  let locationVerdict = m.location_verdict;
  // Owner rule (src/onsiteCities.ts): on-site or hybrid India work outside home_onsite (Pune, Hyderabad, Bangalore) fails whatever the model said;
  // an unclear work mode in such a city is a visible FLAG. Gulf and remote roles are untouched.
  const city = extras?.targetRegions ? onsiteCityVerdict(job, extras.targetRegions) : null;
  if (city?.verdict === 'FAIL') locationVerdict = 'FAIL';
  else if (city?.verdict === 'FLAG' && locationVerdict !== 'FAIL') { locationVerdict = 'FLAG'; soft.push(city.reason); }
  // A restriction marker (residency, "US only", right to work in a non-target place...) in the location, title or the posting text keeps the FAIL.
  const down = locationVerdict === 'FAIL' && city?.verdict !== 'FAIL' && extras?.targetRegions ? locationDowngrade(job, extras.targetRegions) : null;
  if (down) {
    locationVerdict = 'FLAG';
    soft.push(down.flag);
  } else if (locationVerdict === 'FLAG' && city?.verdict !== 'FLAG') soft.push('location FLAG');
  if (extras?.targetRegions === null) soft.push(`target regions config invalid: ${extras.targetRegionsInvalid ?? 'unreadable'}`);
  if (m.language_gate === 'FLAG' || ts?.verdict === 'FLAG') soft.push(ts?.verdict === 'FLAG' ? `language FLAG: ${ts.note}` : 'language FLAG');
  if (extras?.languages === null) soft.push(extras.languagesInvalid ? `language gate config invalid: ${extras.languagesInvalid}` : 'language gate config missing');
  const stale = extras ? staleFlag(extras.facts?.posted_at, now) : null;
  if (stale) soft.push(stale);
  // LinkedIn hiring posts: the extractor leaves company empty and titles the job "Hiring post by <author>" when it could not read them.
  let emptyPost = false;
  if (extras?.facts?.source === POST_SOURCE) {
    const noCompany = !String(extras.facts.company ?? '').trim();
    const noRole = !job.title.trim() || job.title.startsWith(POST_TITLE_FALLBACK_PREFIX);
    emptyPost = noCompany && noRole;
    if (!emptyPost && (noCompany || !hasRequirementSignal(job.description))) soft.push(POST_THIN_FLAG);
  }
  // Wellfound jobs: the page script may fail to read the company (selectors unverified live). Flag it, and exclude when the role is missing too.
  let emptyWellfound = false;
  if (extras?.facts?.source === WELLFOUND_SOURCE && !String(extras.facts.company ?? '').trim()) {
    emptyWellfound = !job.title.trim();
    if (!emptyWellfound) soft.push(NO_COMPANY_FLAG);
  }
  if (legit?.tier === 'caution') for (const s of legit.signals.filter((x) => !x.startsWith('info:'))) soft.push(`legitimacy caution: ${s}`);
  const out = (r: Omit<VetoResult, 'legitimacy' | 'language_note'>): VetoResult =>
    ({ ...r, ...more, ...(extras && r.excluded ? { gate_flags: soft } : {}) });

  // Role gate: the title is not a target role, or a deny word / pay-model phrase hit. It runs here too so a manual or already-matched job
  // cannot skip it (the listing sweep in db.listUnscoredJobs normally excludes such a job before the matcher). A borderline title is a flag.
  if (extras?.roleGate) {
    const role = checkRole(job, extras.roleGate);
    if (role.verdict === 'reject') return out({ excluded: true, reason: role.reason, flags });
    if (role.verdict === 'borderline') soft.push(`role gate borderline: ${role.note}`);
  }
  if (extras && 'roleGateInvalid' in extras && extras.roleGateInvalid) soft.push(`role gate config invalid: ${extras.roleGateInvalid}`);
  if (locationVerdict === 'FAIL') return out({ excluded: true, reason: city?.verdict === 'FAIL' ? `location FAIL: ${city.reason.replace(/^location: /, '')}` : 'location FAIL', flags });
  if (m.language_gate === 'FAIL') return out({ excluded: true, reason: 'language FAIL', flags });
  if (ts?.verdict === 'FAIL') return out({ excluded: true, reason: `language FAIL: ${ts.note}`, flags });
  const hay = `${job.title}\n${job.description}`.toLowerCase();
  for (const raw of dealBreakers) {
    const kw = raw?.trim();
    if (kw && hay.includes(kw.toLowerCase())) return out({ excluded: true, reason: `deal-breaker: ${kw}`, flags });
  }
  if (extras?.facts?.hard_stops_unreadable) return out({ excluded: true, reason: 'gate data unreadable: hard_stops', flags });
  const stops = extras?.facts?.hard_stops ?? [];
  if (stops.length) return out({ excluded: true, reason: `hard stop: ${stops.join('; ')}`, flags });
  // A passed deadline excludes in the first run too (same rule as sweepDeadlines), unless we already acted on the job.
  if (extras?.facts?.deadline && !extras.facts.acted && !extras.facts.overridden && deadlinePassed(extras.facts.deadline, now)) {
    return out({ excluded: true, reason: `deadline passed: ${extras.facts.deadline.trim()}`, flags });
  }
  if (emptyPost) return out({ excluded: true, reason: POST_EMPTY_REASON, flags });
  if (emptyWellfound) return out({ excluded: true, reason: NO_COMPANY_REASON, flags });
  if (legit?.tier === 'suspicious') return out({ excluded: true, reason: `legitimacy: ${legit.signals.filter((s) => !s.startsWith('info:')).join('; ')}`, flags });

  return out({ excluded: false, flags: soft });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dealBreakersPath = path.join(path.resolve(__dirname, '..'), 'config', 'deal-breakers.json');

/** Load trimmed, non-blank deal-breaker keywords; [] if the file is missing or unparsable. */
export function loadDealBreakers(file: string = dealBreakersPath): string[] {
  try {
    const kws: unknown = JSON.parse(readFileSync(file, 'utf8'))?.keywords;
    if (!Array.isArray(kws)) return [];
    return kws.filter((k): k is string => typeof k === 'string').map((k) => k.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** Run applyVetoes per result. `keywords` overrides the config file (for tests). */
export function vetoResults(
  results: { job_id: string; score: number; location_verdict?: Verdict; language_gate?: Verdict }[],
  jobs: { id: string; title: string; description?: string | null; location?: string | null; remote?: boolean | null }[],
  keywords?: string[],
  ctx?: { facts?: Map<string, JobFacts>; now?: Date; languages?: LanguageConfig | null; languagesInvalid?: string; targetRegions?: TargetRegions | null; targetRegionsInvalid?: string; roleGate?: RoleGateConfig; roleGateInvalid?: string },
): Array<{ job_id: string } & VetoResult> {
  const dealBreakers = (keywords ?? loadDealBreakers()).map((k) => k.trim()).filter(Boolean);
  const byId = new Map(jobs.map((j) => [j.id, { title: j.title, description: j.description ?? '', location: j.location ?? null, remote: j.remote ?? undefined }]));
  return results.map((r) => {
    const job = byId.get(r.job_id) ?? { title: '', description: '' };
    const extras = ctx ? { facts: ctx.facts?.get(r.job_id), now: ctx.now, languages: ctx.languages, languagesInvalid: ctx.languagesInvalid, targetRegions: ctx.targetRegions, targetRegionsInvalid: ctx.targetRegionsInvalid, roleGate: ctx.roleGate, roleGateInvalid: ctx.roleGateInvalid } : undefined;
    return { job_id: r.job_id, ...applyVetoes(r, job, dealBreakers, extras) };
  });
}
