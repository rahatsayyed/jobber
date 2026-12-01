import BetterSqlite3 from 'better-sqlite3';
import { z } from 'zod';
import { normalizeMatchRow, type MatchRowInput } from './score.js';
import { MATCHED_SQL, matchedBinds } from './matchRubric.js';
import { assertDbNotNewer, ensureMatchScale } from './scoreScale.js';
import { classifyDeadlines, type DeadlineSweep } from './freshness.js';
import type { Legitimacy } from './legitimacy.js';
import { dbPath } from './dbPath.js';
import { companyKey, repostCount, titleIdentityKey } from './reposts.js';
import { cleanJobTitle } from './lib/jobTitle.js';
import { isApplyBlockedSource, isHeldSource } from './lib/discoverOnly.js';
import { classifyApplyUrl } from './apply/registry.js';
import { channelsFor, type ChannelVerdict } from './lib/channels.js';
import { checkRole, sweepRoleGate, type RoleGateConfig } from './roleGate.js';
import { applyPipelineSkips, applyPriorityRepeats, JOB_STATUS_JD_PENDING, JOB_STATUS_REPEAT_CONTACT, planPipelineWork, QUEUE_NOT_REPREP_SQL, PIPELINE_MAX_JOBS_PER_WAKE_CEILING, PIPELINE_SKIP_SQL, PIPELINE_WINDOW_HOURS, PREP_OFFER_LIMIT, PREP_OFFER_LIMIT_APPLY, prepOfferLimitFor, sqlTime } from './pipelineWork.js';
import { laneOrder, linkedinSignalBonus } from './promoted.js';
import { detectNoDm } from './lib/postNoDm.js';
import { UNVERIFIED_ADDRESS, isVerifiedAddress } from './lib/verifiedAddress.js';
import { migrateOutreachTables } from './outreach/schema.js';
import { migrateSchedulerTables } from './scheduler/runLog.js';
import { buildEmailParts, loadEmailLinks, stripMarkers, type EmailLink } from './emailHtml.js';
import { applyJdNote } from './atsJd.js';
import { needsJdFetch } from './jdComplete.js';
import { markJdPending } from './jdStore.js';
import { migrateApplyQuestions } from './apply/questions.js';
import { migrateOwnerInstructions } from './owner/instructions.js';
import { migrateEmailReplies } from './outreach/emailRepliesSchema.js';
import { resolveApplyEscalationsForJob } from './outreach/applyEscalations.js';
import { composeReason, needsReason, recordMissingReason, unspecifiedReason } from './failureReason.js';

/** enqueue_outreach.ats_coverage: an integer percentage, or null when the final render had no keywords (tailor contract). */
export const atsCoverageSchema = z.number().int().min(0).max(100).nullable().optional();

export function openDb(path: string = dbPath()): BetterSqlite3.Database {
  const db = new BetterSqlite3(path);
  db.pragma('busy_timeout = 5000');
  // A db written by newer code (user_version above what this code knows) is never opened: see src/scoreScale.ts.
  try { assertDbNotNewer(db); } catch (e) { db.close(); throw e; }

  // Create tables if they don't exist
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      source TEXT,
      title TEXT,
      company TEXT,
      url TEXT,
      apply_url TEXT,
      description TEXT,
      score REAL,
      status TEXT,
      excluded_reason TEXT,
      posted_at TEXT,
      deadline TEXT,
      deadline_reported TEXT,
      language_note TEXT,
      score_dims TEXT,
      requirements TEXT,
      strengths TEXT,
      gaps TEXT,
      hard_stops TEXT,
      confidence TEXT,
      title_key TEXT,
      company_key TEXT,
      legitimacy TEXT,
      legitimacy_signals TEXT,
      gate_flags TEXT,
      jd_snapshot TEXT,
      jd_snapshot_at TEXT,
      score_cap_reason TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company TEXT,
      email TEXT,
      type TEXT,
      verified INTEGER,
      source TEXT,
      confidence REAL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS outreach (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT,
      contact_email TEXT,
      subject TEXT,
      body TEXT,
      resume_path TEXT,
      sent_at TEXT,
      status TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS daily_counters (
      day TEXT,
      key TEXT,
      count INTEGER DEFAULT 0,
      PRIMARY KEY (day, key)
    );

    CREATE TABLE IF NOT EXISTS applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT,
      platform TEXT,
      method TEXT,
      account TEXT,
      status TEXT,
      reason TEXT,
      applied_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS connections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT,
      company TEXT,
      profile_url TEXT,
      headline TEXT,
      note TEXT,
      status TEXT,
      sent_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS outreach_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      resume_pdf_path TEXT,
      email_subject TEXT,
      email_body TEXT,
      email_to TEXT,
      email_status TEXT,
      connect_note TEXT,
      connect_profile_url TEXT,
      connect_category TEXT,
      connect_company TEXT,
      connect_status TEXT,
      apply_platform TEXT,
      apply_tier TEXT,
      apply_url TEXT,
      apply_status TEXT,
      ats_coverage INTEGER,
      ats_gaps TEXT,
      fact_warnings TEXT,
      review_applied INTEGER,
      review_rejected INTEGER,
      email_sent_at TEXT,
      email_message_id TEXT,
      email_thread_id TEXT,
      status TEXT DEFAULT 'queued',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS job_outcomes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      outcome TEXT NOT NULL,
      note TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_job_outcomes_job ON job_outcomes(job_id);

    CREATE TABLE IF NOT EXISTS processed_messages (
      message_id TEXT PRIMARY KEY,
      job_id TEXT,
      classification TEXT,
      action TEXT,
      proposed_outcome TEXT,
      from_addr TEXT,
      subject TEXT,
      reply_date TEXT,
      processed_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS followups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      n INTEGER NOT NULL,
      subject TEXT,
      body TEXT,
      status TEXT NOT NULL,
      message_id TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      sent_at TEXT,
      decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_followups_job ON followups(job_id);
    CREATE TABLE IF NOT EXISTS reply_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      checked_at TEXT NOT NULL,
      clean INTEGER NOT NULL,
      messages INTEGER NOT NULL,
      errors INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS followup_thread_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      checked_at TEXT NOT NULL,
      clean INTEGER NOT NULL,
      messages INTEGER NOT NULL,
      errors INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_followup_thread_checks_thread ON followup_thread_checks(thread_id);
    CREATE TABLE IF NOT EXISTS job_exclusion_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      previous_reason TEXT,
      cleared_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS platform_status (
      id TEXT PRIMARY KEY,
      last_run_at TEXT,
      last_status TEXT,
      fetched INTEGER NOT NULL DEFAULT 0,
      kept INTEGER NOT NULL DEFAULT 0,
      new_count INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      fallback_used INTEGER NOT NULL DEFAULT 0,
      streak_fail INTEGER NOT NULL DEFAULT 0,
      shape_hash TEXT,
      note TEXT
    );
    -- Work the script-first source runner could not do (shape change, error, drift): an agent operator picks these up (plan 8G task 2).
    CREATE TABLE IF NOT EXISTS source_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      company TEXT,
      reason TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    -- Declarative generated providers (plan 8G task 8): state candidate, validated, trusted; approved is the owner's release of held outreach.
    -- Owner-submitted manual requests (a job URL or a careers page): ingested by code at the start of a wake, jobs run at priority 1.
    CREATE TABLE IF NOT EXISTS manual_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'url',
      status TEXT NOT NULL DEFAULT 'pending',
      force INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      started_at TEXT,
      finished_at TEXT,
      run_id TEXT,
      job_ids TEXT,
      report TEXT
    );
    CREATE TABLE IF NOT EXISTS generated_providers (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      approved INTEGER NOT NULL DEFAULT 0,
      clean_runs INTEGER NOT NULL DEFAULT 0,
      run_ids TEXT NOT NULL DEFAULT '[]',
      task_id INTEGER,
      reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    -- Search quota and cache (plan 8G task 3). search_cache also holds dork block cooldown rows (qhash 'cooldown:<provider>').
    CREATE TABLE IF NOT EXISTS search_usage (
      day TEXT NOT NULL,
      provider TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, provider)
    );
    CREATE TABLE IF NOT EXISTS search_cache (
      qhash TEXT PRIMARY KEY,
      provider TEXT,
      kind TEXT,
      result TEXT,
      at TEXT
    );
    -- Per-host daily apply counter (plan 8G task 4; consumed by task 18).
    CREATE TABLE IF NOT EXISTS apply_host_day (
      host TEXT NOT NULL,
      day TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (host, day)
    );
    -- Persisted block events per host (plan 8G-2 task 20): host cooldown and the bot_wall halt streak.
    CREATE TABLE IF NOT EXISTS apply_host_blocks (
      host TEXT NOT NULL,
      kind TEXT NOT NULL,
      at TEXT NOT NULL,
      run_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_apply_host_blocks_host ON apply_host_blocks (host, at);
  `);

  // Migration: older databases created before `method`/`account` existed on
  // `applications` (added for Easy Apply tracking). Add them
  // if missing so existing data.sqlite files don't break.
  const applicationColumns = db.prepare("PRAGMA table_info(applications)").all() as Array<{ name: string }>;
  const columnNames = new Set(applicationColumns.map((c) => c.name));
  if (!columnNames.has('method')) {
    db.exec('ALTER TABLE applications ADD COLUMN method TEXT');
  }
  if (!columnNames.has('account')) {
    db.exec('ALTER TABLE applications ADD COLUMN account TEXT');
  }

  // Migration: older databases created before `connect_company` existed on
  // `outreach_queue`. Add it if missing so existing data.sqlite files don't break.
  const outreachQueueColumns = db.prepare("PRAGMA table_info(outreach_queue)").all() as Array<{ name: string }>;
  const outreachQueueColumnNames = new Set(outreachQueueColumns.map((c) => c.name));
  if (!outreachQueueColumnNames.has('connect_company')) {
    db.exec('ALTER TABLE outreach_queue ADD COLUMN connect_company TEXT');
  }

  // Migration: when the LinkedIn accept check last looked at a 'sent' invite (src/linkedin/acceptCheck.ts).
  const connCols = new Set((db.prepare('PRAGMA table_info(connections)').all() as { name: string }[]).map((c) => c.name));
  if (!connCols.has('accept_checked_at')) db.exec('ALTER TABLE connections ADD COLUMN accept_checked_at TEXT');

  const jobCols = new Set((db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map(c => c.name));
  for (const col of ['match_reasons', 'match_missing', 'location_verdict', 'language_gate', 'excluded_reason',
    'posted_at', 'deadline', 'deadline_reported', 'language_note', 'score_dims', 'requirements', 'strengths', 'gaps', 'hard_stops', 'confidence',
    'title_key', 'company_key', 'legitimacy', 'legitimacy_signals', 'gate_flags', 'jd_snapshot', 'jd_snapshot_at', 'score_cap_reason',
    // LinkedIn hiring posts: email or external link written in the post (data only, never opened) and the author profile.
    'apply_email', 'apply_link', 'poster_url',
    // Company resolved from a post author's profile: confidence (high or low) and where it came from.
    'company_confidence', 'company_source']) {
    if (!jobCols.has(col)) db.exec(`ALTER TABLE jobs ADD COLUMN ${col} TEXT`);
  }
  // Count of match-save rejections per job: after MATCH_FAIL_LIMIT the wake pipeline stops re-offering it (plan 8G task 13).
  if (!jobCols.has('match_fails')) db.exec('ALTER TABLE jobs ADD COLUMN match_fails INTEGER NOT NULL DEFAULT 0');
  // LinkedIn hiring posts: 1 when the post text says not to DM the poster (src/lib/postNoDm.ts), 0 when it does not, NULL for rows saved before.
  if (!jobCols.has('poster_no_dm')) db.exec('ALTER TABLE jobs ADD COLUMN poster_no_dm INTEGER');
  // Owner-submitted jobs (manual requests) run at priority 1 ahead of everything else.
  if (!jobCols.has('priority')) db.exec('ALTER TABLE jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0');
  // Promoted listing on Naukri or Wellfound (set by code from a card marker, never cleared): ordering only, see src/promoted.ts.
  if (!jobCols.has('promoted')) db.exec('ALTER TABLE jobs ADD COLUMN promoted INTEGER DEFAULT 0');
  // LinkedIn social-proof signals read with the job description (src/linkedinSignals.ts): ordering only, see src/promoted.ts.
  // li_connections: NULL unknown, 0 checked and none; li_hiring_team: JSON of {name, degree, headline, profile_key}.
  if (!jobCols.has('li_connections')) db.exec('ALTER TABLE jobs ADD COLUMN li_connections INTEGER');
  if (!jobCols.has('li_hiring_team')) db.exec('ALTER TABLE jobs ADD COLUMN li_hiring_team TEXT');
  if (!jobCols.has('li_signals_at')) db.exec('ALTER TABLE jobs ADD COLUMN li_signals_at TEXT');
  // Set by the 1..5 score scale migration (src/scoreScale.ts) on jobs that were already matched, queued or prepared; cleared by a new match save.
  if (!jobCols.has('grandfathered')) db.exec('ALTER TABLE jobs ADD COLUMN grandfathered INTEGER NOT NULL DEFAULT 0');
  // A manual_url source task carries the owner's URL and the request it belongs to.
  const taskCols = new Set((db.prepare('PRAGMA table_info(source_tasks)').all() as { name: string }[]).map((c) => c.name));
  if (!taskCols.has('url')) db.exec('ALTER TABLE source_tasks ADD COLUMN url TEXT');
  if (!taskCols.has('request_id')) db.exec('ALTER TABLE source_tasks ADD COLUMN request_id INTEGER');
  const followupCols = new Set((db.prepare('PRAGMA table_info(followups)').all() as { name: string }[]).map(c => c.name));
  if (!followupCols.has('body_html')) db.exec('ALTER TABLE followups ADD COLUMN body_html TEXT');
  if (!followupCols.has('fail_reason')) db.exec('ALTER TABLE followups ADD COLUMN fail_reason TEXT');
  // Reason of a failed email, connect or overall queue status (apply failures keep theirs in apply_note), see src/failureReason.ts.
  if (!outreachQueueColumnNames.has('status_reason')) db.exec('ALTER TABLE outreach_queue ADD COLUMN status_reason TEXT');
  // Hand-backs of a matched job without an outreach row to the wake pipeline (PREP_OFFER_LIMIT).
  if (!jobCols.has('prep_offers')) db.exec('ALTER TABLE jobs ADD COLUMN prep_offers INTEGER NOT NULL DEFAULT 0');
  // Job description (JD) flow, see src/jdComplete.ts and src/jdStore.ts: jd_note (`reprep`, `prepared_without_jd`, why a JD is unavailable),
  // jd_fetched_at (when a complete JD was stored), jd_fetch_attempts and jd_fetch_at (page reads that did not give a complete JD).
  for (const col of ['jd_note', 'jd_fetched_at', 'jd_fetch_at']) if (!jobCols.has(col)) db.exec(`ALTER TABLE jobs ADD COLUMN ${col} TEXT`);
  if (!jobCols.has('jd_fetch_attempts')) db.exec('ALTER TABLE jobs ADD COLUMN jd_fetch_attempts INTEGER NOT NULL DEFAULT 0');
  if (!outreachQueueColumnNames.has('resume_json')) db.exec('ALTER TABLE outreach_queue ADD COLUMN resume_json TEXT');
  // External apply (Naukri "Apply on company site", Wellfound "Apply externally", LinkedIn non-Easy Apply): the company-site URL
  // resolved in code, and the closed reason a row stays manual_review (apply_note, e.g. `external:host_unknown`).
  if (!jobCols.has('external_apply_url')) db.exec('ALTER TABLE jobs ADD COLUMN external_apply_url TEXT');
  if (!outreachQueueColumnNames.has('apply_note')) db.exec('ALTER TABLE outreach_queue ADD COLUMN apply_note TEXT');
  for (const [col, type] of [['ats_coverage', 'INTEGER'], ['ats_gaps', 'TEXT'], ['fact_warnings', 'TEXT'], ['review_applied', 'INTEGER'], ['review_rejected', 'INTEGER']] as const) {
    if (!outreachQueueColumnNames.has(col)) db.exec(`ALTER TABLE outreach_queue ADD COLUMN ${col} ${type}`);
  }
  // `jd_incomplete` when the stored job description was a snippet or cut off: ats_coverage is then NULL (see src/atsJd.ts).
  if (!outreachQueueColumnNames.has('ats_note')) db.exec('ALTER TABLE outreach_queue ADD COLUMN ats_note TEXT');
  for (const col of ['email_sent_at', 'email_message_id', 'email_thread_id', 'apply_tier', 'email_html', 'email_released_day']) {
    if (!outreachQueueColumnNames.has(col)) db.exec(`ALTER TABLE outreach_queue ADD COLUMN ${col} TEXT`);
  }
  // Migration: processed_messages.candidates (JSON array of job ids) for an ambiguous reply/bounce, so follow-ups are blocked for every candidate.
  const pmCols = new Set((db.prepare('PRAGMA table_info(processed_messages)').all() as { name: string }[]).map((c) => c.name));
  if (!pmCols.has('candidates')) db.exec('ALTER TABLE processed_messages ADD COLUMN candidates TEXT');
  // Migration: owner notice fields. thread_id, a short cleaned excerpt (max 200 chars), needs_you (1 = the owner must answer by hand) and notified_at
  // (set once the Telegram notice for the row went out). Rows that exist when notified_at is added count as already notified (no flood of old mail).
  if (!pmCols.has('thread_id')) db.exec('ALTER TABLE processed_messages ADD COLUMN thread_id TEXT');
  if (!pmCols.has('excerpt')) db.exec('ALTER TABLE processed_messages ADD COLUMN excerpt TEXT');
  if (!pmCols.has('needs_you')) db.exec('ALTER TABLE processed_messages ADD COLUMN needs_you INTEGER NOT NULL DEFAULT 0');
  if (!pmCols.has('notified_at')) {
    db.exec('ALTER TABLE processed_messages ADD COLUMN notified_at TEXT');
    db.exec("UPDATE processed_messages SET notified_at = datetime('now')");
  }
  // Backfill: rows sent before email_sent_at existed. updated_at is when the sender marked them sent. Idempotent, and guarded:
  // a legacy table without email_status or updated_at has nothing to backfill (and must still open).
  const queueNow = new Set((db.prepare('PRAGMA table_info(outreach_queue)').all() as { name: string }[]).map((c) => c.name));
  if (queueNow.has('email_status') && queueNow.has('updated_at')) {
    db.exec("UPDATE outreach_queue SET email_sent_at = updated_at WHERE email_status = 'sent' AND email_sent_at IS NULL AND updated_at IS NOT NULL");
  }

  dedupeOutreachQueue(db);
  backfillJobKeys(db);
  migrateOutreachTables(db);
  migrateSchedulerTables(db);
  migrateApplyQuestions(db);
  migrateOwnerInstructions(db);
  migrateEmailReplies(db);
  // Last: the scores move to the 1..5 scale (once, with a backup copy first). A refused migration closes the handle and throws.
  try { ensureMatchScale(db, path); } catch (e) { db.close(); throw e; }
  return db;
}

/** Mark a queued email sent (and its duplicate rows for the same job+recipient, which share one email). */
/**
 * One outreach_queue row per job and connect profile (a null profile is the job's email/apply row). Older databases hold
 * duplicate pairs, so dedupe first, then create the unique index. Survivor: the most advanced row (anything sent, claimed or
 * submitted beats queued), then the earliest sent, then the lowest id; a sent row is never deleted in favour of a queued one.
 * Nothing references outreach_queue ids, so deleting the losers is safe. Idempotent; a legacy table without the columns is left alone.
 */
function dedupeOutreachQueue(db: BetterSqlite3.Database): void {
  const cols = new Set((db.prepare('PRAGMA table_info(outreach_queue)').all() as { name: string }[]).map((c) => c.name));
  for (const c of ['job_id', 'connect_profile_url', 'email_status', 'email_sent_at', 'connect_status', 'apply_status', 'status']) if (!cols.has(c)) return;
  const adv = (col: string) => `(${col} IS NOT NULL AND ${col} NOT IN ('queued', 'pending', 'skipped', 'held_review'))`;
  const advanced = `(email_sent_at IS NOT NULL OR ${adv('email_status')} OR ${adv('connect_status')} OR ${adv('apply_status')} OR ${adv('status')})`;
  db.transaction(() => {
    db.exec(`
      DELETE FROM outreach_queue WHERE id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY job_id, COALESCE(connect_profile_url, '')
            ORDER BY CASE WHEN ${advanced} THEN 0 ELSE 1 END, CASE WHEN email_sent_at IS NULL THEN 1 ELSE 0 END, email_sent_at, id
          ) AS rn FROM outreach_queue
        ) WHERE rn > 1
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_outreach_queue_job_profile ON outreach_queue (job_id, COALESCE(connect_profile_url, ''));
    `);
  })();
}

export function recordEmailSent(db: BetterSqlite3.Database, queueId: number, messageId: string | null): number {
  const r = db.prepare('SELECT job_id, email_to FROM outreach_queue WHERE id = ?').get(queueId) as { job_id: string; email_to: string | null } | undefined;
  if (!r) return 0;
  return db.prepare(`UPDATE outreach_queue SET email_status = 'sent', email_sent_at = coalesce(email_sent_at, datetime('now')), email_message_id = ?, updated_at = datetime('now')
    WHERE id = ? OR (job_id = ? AND email_to IS ? AND coalesce(email_status, '') != 'sent')`).run(messageId, queueId, r.job_id, r.email_to).changes;
}

/**
 * Atomic claim of one cold-email queue row for the interactive path (the drip lane claims in code before its run).
 * One UPDATE moves email_status NULL or 'queued' -> 'sending' for a row whose job is not excluded; true only when
 * exactly one row changed, so a second caller (or a row already sending, sent or failed) gets false and must not send.
 */
export function claimColdForSend(db: BetterSqlite3.Database, queueId: number): boolean {
  return db.prepare(
    `UPDATE outreach_queue SET email_status = 'sending', updated_at = datetime('now')
      WHERE id = ? AND (email_status IS NULL OR email_status = 'queued')
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = outreach_queue.job_id AND j.excluded_reason IS NOT NULL)`,
  ).run(queueId).changes === 1;
}

/**
 * Undo a send that never left the machine (the tool call was denied before sending, for example by the PreToolUse hook):
 * every `failed` row of the job that has no sent time and no message id, and was marked failed TODAY, becomes sendable again
 * (email_status NULL), and ONE `send_email` slot of today is given back (never below zero). Bounded so the model cannot use it
 * to get around SEND_LIMIT_PER_RUN: a failure from an earlier day never consumed today's slot, and a job is released at most
 * once per day (`email_released_day`). A sent row, a dry_run row and other jobs are never touched.
 */
export function releaseEmailSend(db: BetterSqlite3.Database, jobId: string): { rows: number; slot_released: boolean } {
  return db.transaction(() => {
    const already = db.prepare("SELECT 1 FROM outreach_queue WHERE job_id = ? AND email_released_day = date('now') LIMIT 1").get(jobId);
    if (already) return { rows: 0, slot_released: false };
    const rows = db.prepare(
      `UPDATE outreach_queue SET email_status = NULL, email_released_day = date('now'), updated_at = datetime('now')
        WHERE job_id = ? AND email_status IN ('failed', 'sending') AND email_sent_at IS NULL AND email_message_id IS NULL
          AND date(updated_at) = date('now')`,
    ).run(jobId).changes;
    if (rows === 0) return { rows: 0, slot_released: false };
    const slot = db.prepare("UPDATE daily_counters SET count = count - 1 WHERE day = date('now') AND key = 'send_email' AND count > 0").run().changes > 0;
    return { rows, slot_released: slot };
  })();
}

/** Owner repair only (npm run mail:release -- <job_id> --reset; not an MCP tool): failed rows of any age with no sent time and no message id become sendable again. The counter is not touched. */
export function resetFailedEmail(db: BetterSqlite3.Database, jobId: string): { rows: number } {
  const rows = db.prepare(
    `UPDATE outreach_queue SET email_status = NULL, updated_at = datetime('now')
      WHERE job_id = ? AND email_status = 'failed' AND email_sent_at IS NULL AND email_message_id IS NULL`,
  ).run(jobId).changes;
  return { rows };
}

export function setEmailThread(db: BetterSqlite3.Database, messageId: string, threadId: string): number {
  return db.prepare('UPDATE outreach_queue SET email_thread_id = ? WHERE email_message_id = ?').run(threadId, messageId).changes;
}

export interface SentEmail {
  job_id: string; company: string | null; title: string | null; email_to: string | null; subject: string | null;
  body: string | null; message_id: string | null; thread_id: string | null; sent_at: string;
}

/** One row per job whose cold email was sent in the last `sinceDays` days (earliest send). */
export function listSentEmails(db: BetterSqlite3.Database, sinceDays = 120): SentEmail[] {
  return db.prepare(`
    SELECT q.job_id, j.company, j.title, q.email_to, q.email_subject AS subject, q.email_body AS body,
           q.email_message_id AS message_id, q.email_thread_id AS thread_id, q.email_sent_at AS sent_at
    FROM outreach_queue q LEFT JOIN jobs j ON j.id = q.job_id
    WHERE q.email_status = 'sent' AND q.email_sent_at IS NOT NULL AND q.email_sent_at >= datetime('now', ?)
      AND q.id = (SELECT MIN(q2.id) FROM outreach_queue q2 WHERE q2.job_id = q.job_id AND q2.email_status = 'sent' AND q2.email_sent_at IS NOT NULL)
    ORDER BY q.email_sent_at ASC`).all(`-${Math.max(1, Math.floor(sinceDays))} days`) as SentEmail[];
}

export function isSeen(db: BetterSqlite3.Database, id: string): boolean {
  const result = db.prepare('SELECT 1 FROM jobs WHERE id = ?').get(id);
  return result !== undefined;
}

export interface Job {
  id: string;
  source: string;
  title: string;
  company: string;
  url: string;
  apply_url: string;
  description: string;
  score?: number;
  status?: string;
  posted_at?: string;
  /** 1 for an owner-submitted job (manual request); absent or 0 for everything else. */
  priority?: number;
  /** LinkedIn hiring posts: email address written in the post (unverified, data only). */
  apply_email?: string;
  /** LinkedIn hiring posts: first external https link in the post (data only, never followed). */
  apply_link?: string;
  /** LinkedIn hiring posts: the author's profile URL (the poster, a contact; never the job URL). */
  poster_url?: string;
  /** True when the platform marked the listing as promoted (Naukri, Wellfound). Only orders work; once stored it is never cleared. */
  promoted?: boolean;
}

/** Normalize a source's posting date to UTC 'YYYY-MM-DD'; undefined when absent or invalid. */
export function toIsoDay(v: unknown): string | undefined {
  if (v == null || v === '') return undefined;
  let d: Date;
  if (typeof v === 'number' && Number.isFinite(v)) d = new Date(v < 1e12 ? v * 1000 : v);
  else if (typeof v === 'string') {
    const s = v.trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(s);
    if (!m) return undefined;
    // Validate the calendar date in BOTH branches (no rollover such as 02-30 -> 03-02).
    const day = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (day.getUTCFullYear() !== +m[1] || day.getUTCMonth() !== +m[2] - 1 || day.getUTCDate() !== +m[3]) return undefined;
    // A datetime without a zone is read as UTC so the day never depends on the process timezone.
    const hasZone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(s.slice(10));
    d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? day : new Date(hasZone ? s : `${s.replace(' ', 'T')}Z`);
  } else return undefined;
  if (Number.isNaN(d.getTime())) return undefined;
  const iso = d.toISOString().slice(0, 10);
  const year = Number(iso.slice(0, 4));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || year < 2000 || year > new Date().getUTCFullYear() + 1) return undefined;
  return iso;
}

export function saveJob(db: BetterSqlite3.Database, job: Job): void {
  job = { ...job, title: cleanJobTitle(job.title) || job.title };
  db.prepare(`
    INSERT OR IGNORE INTO jobs (id, source, title, company, url, apply_url, description, score, status, posted_at, title_key, company_key, priority, apply_email, apply_link, poster_url)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    job.id,
    job.source,
    job.title,
    job.company,
    job.url,
    job.apply_url,
    job.description,
    job.score ?? null,
    job.status ?? null,
    job.posted_at ?? null,
    titleIdentityKey(job.title),
    companyKey(job.company),
    job.priority ?? 0,
    job.apply_email ?? null,
    job.apply_link ?? null,
    job.poster_url ?? null
  );
  // A hiring post that says "no DMs / email only / link only" is flagged in code; the poster gates read this flag (and the text for old rows).
  if (job.source === 'linkedin-posts') {
    db.prepare('UPDATE jobs SET poster_no_dm = ? WHERE id = ? AND poster_no_dm IS NULL').run(detectNoDm(job.description).noDm ? 1 : 0, job.id);
  }
  // A stored job later seen as promoted becomes promoted; nothing ever clears the flag.
  if (job.promoted === true) db.prepare('UPDATE jobs SET promoted = 1 WHERE id = ? AND COALESCE(promoted, 0) = 0').run(job.id);
}

/** Fill title_key/company_key for rows saved before those columns existed. Returns rows updated. */
export function backfillJobKeys(db: BetterSqlite3.Database): number {
  const rows = db.prepare('SELECT id, title, company FROM jobs WHERE title_key IS NULL OR company_key IS NULL').all() as Array<{ id: string; title: string | null; company: string | null }>;
  const upd = db.prepare('UPDATE jobs SET title_key = ?, company_key = ? WHERE id = ?');
  db.transaction(() => { for (const r of rows) upd.run(titleIdentityKey(r.title), companyKey(r.company), r.id); })();
  return rows.length;
}

export function repostCountForJob(db: BetterSqlite3.Database, jobId: string, windowDays = 90): number {
  const t = db.prepare('SELECT id, source, company, title, url, created_at AS first_seen, title_key, company_key FROM jobs WHERE id = ?').get(jobId) as any;
  if (!t) return 0;
  const others = db.prepare(`SELECT id, source, company, title, url, created_at AS first_seen FROM jobs
    WHERE source IS ? AND company_key = ? AND title_key = ? AND id != ?`).all(t.source, t.company_key, t.title_key, jobId) as any[];
  return repostCount(t, others, windowDays);
}

export function getJob(db: BetterSqlite3.Database, id: string): Job | undefined {
  const result = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as any;
  return result ? {
    id: result.id,
    source: result.source,
    title: result.title,
    company: result.company,
    url: result.url,
    apply_url: result.apply_url,
    description: result.description,
    score: result.score,
    status: result.status,
    posted_at: result.posted_at ?? undefined,
  } : undefined;
}

export interface MatchResultInput {
  job_id: string; score: number; reasons: string; missing_keywords: string[];
  location_verdict?: 'PASS' | 'FAIL' | 'FLAG'; language_gate?: 'PASS' | 'FAIL' | 'FLAG';
}
export function saveMatchResult(db: BetterSqlite3.Database, r: MatchResultInput): void {
  db.prepare(`UPDATE jobs SET score = ?, match_reasons = ?, match_missing = ?, location_verdict = ?, language_gate = ? WHERE id = ?`)
    .run(r.score, r.reasons, JSON.stringify(r.missing_keywords), r.location_verdict ?? null, r.language_gate ?? null, r.job_id);
}

// Persists a pre-apply veto: a non-null excluded_reason means /apply and /applyall skip the job.
// Returns false when the job_id does not exist.
export function setJobExcluded(db: BetterSqlite3.Database, jobId: string, reason: string): boolean {
  return db.prepare('UPDATE jobs SET excluded_reason = ? WHERE id = ?').run(reason, jobId).changes > 0;
}

/** True when the user manually un-excluded the job (a row in job_exclusion_log): a durable override. */
export function hasExclusionOverride(db: BetterSqlite3.Database, jobId: string): boolean {
  return db.prepare('SELECT 1 FROM job_exclusion_log WHERE job_id = ? LIMIT 1').get(jobId) !== undefined;
}

/** Manual override (/include #N): clears excluded_reason and logs the previous reason in job_exclusion_log.
 *  The log row is a durable override: sweepDeadlines and apply_vetoes' deadline rule skip the job from then on.
 *  It does NOT resume outreach_queue rows already marked "skipped" (re-enqueue them or ask). */
export function unexcludeJob(
  db: BetterSqlite3.Database,
  jobId: string,
): { ok: true; job_id: string; previous_reason: string } | { ok: false; job_id: string; error: string } {
  return db.transaction(() => {
    const row = db.prepare('SELECT excluded_reason FROM jobs WHERE id = ?').get(jobId) as { excluded_reason: string | null } | undefined;
    if (!row) return { ok: false as const, job_id: jobId, error: 'unknown job_id' };
    if (row.excluded_reason == null) return { ok: false as const, job_id: jobId, error: 'job is not excluded' };
    db.prepare('INSERT INTO job_exclusion_log (job_id, previous_reason) VALUES (?, ?)').run(jobId, row.excluded_reason);
    db.prepare('UPDATE jobs SET excluded_reason = NULL WHERE id = ?').run(jobId);
    return { ok: true as const, job_id: jobId, previous_reason: row.excluded_reason };
  })();
}

// Returns the veto reason for a job, or null when the job is unknown or not vetoed.
export function getExcludedReason(db: BetterSqlite3.Database, jobId: string): string | null {
  const row = db.prepare('SELECT excluded_reason FROM jobs WHERE id = ?').get(jobId) as
    | { excluded_reason: string | null }
    | undefined;
  return row?.excluded_reason ?? null;
}

/** The first stored hard stop for a job (apply tools refuse on it), or null when there is none.
 *  Corrupt or non-array JSON fails closed with a fixed marker. */
export function getFirstHardStop(db: BetterSqlite3.Database, jobId: string): string | null {
  const row = db.prepare('SELECT hard_stops FROM jobs WHERE id = ?').get(jobId) as { hard_stops: string | null } | undefined;
  const raw = row?.hard_stops;
  if (raw == null || raw.trim() === '') return null;
  try {
    const v = JSON.parse(raw);
    // Any non-string item means the stored value is corrupt: fail closed.
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return 'unreadable hard_stops data';
    const first = v.find((x: string) => x.trim() !== '');
    return first ?? null;
  } catch {
    return 'unreadable hard_stops data';
  }
}

export interface JobListRow {
  id: string; source: string; title: string; company: string; score: number | null;
  status: string; created_at: string; excluded_reason: string | null;
}

// Backs db.list_jobs. excludeVetoed hides jobs with a non-null excluded_reason.
export function listJobs(
  db: BetterSqlite3.Database,
  opts: { status?: string; limit?: number; excludeVetoed?: boolean } = {}
): JobListRow[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.status) { where.push('status = ?'); params.push(opts.status); }
  if (opts.excludeVetoed) where.push('excluded_reason IS NULL');
  const sql =
    'SELECT id, source, title, company, score, status, created_at, excluded_reason FROM jobs' +
    (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
    ' ORDER BY created_at DESC LIMIT ?';
  params.push(opts.limit ?? 100);
  return db.prepare(sql).all(...params) as JobListRow[];
}

export interface Contact {
  company: string;
  email: string;
  type: string;
  verified: boolean;
  source: string;
  confidence?: number;
}

export function saveContact(db: BetterSqlite3.Database, contact: Contact): void {
  db.prepare(`
    INSERT INTO contacts (company, email, type, verified, source, confidence)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    contact.company,
    contact.email,
    contact.type,
    contact.verified ? 1 : 0,
    contact.source,
    contact.confidence ?? null
  );
}

export interface Outreach {
  job_id: string;
  contact_email: string;
  subject: string;
  body: string;
  resume_path: string;
  status?: string;
}

export function saveOutreach(db: BetterSqlite3.Database, outreach: Outreach): void {
  db.prepare(`
    INSERT INTO outreach (job_id, contact_email, subject, body, resume_path, status)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    outreach.job_id,
    outreach.contact_email,
    outreach.subject,
    outreach.body,
    outreach.resume_path,
    outreach.status ?? null
  );
}

export interface Application {
  job_id: string;
  platform: string | null;
  method?: string | null;
  account?: string | null;
  status: 'submitted' | 'manual_review' | 'failed' | 'needs_answer';
  reason?: string | null;
  applied_at?: string | null;
}

export function saveApplication(db: BetterSqlite3.Database, application: Application): void {
  db.prepare(`
    INSERT INTO applications (job_id, platform, method, account, status, reason, applied_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    application.job_id,
    application.platform ?? null,
    application.method ?? null,
    application.account ?? null,
    application.status,
    application.reason ?? null,
    application.applied_at ?? null
  );
}

export interface Connection {
  job_id?: string | null;
  company?: string | null;
  profile_url: string;
  headline?: string | null;
  note: string;
  status: 'drafted' | 'approved' | 'sent' | 'skipped' | 'messaged';
  sent_at?: string | null;
}

export function saveConnection(db: BetterSqlite3.Database, connection: Connection): void {
  db.prepare(`
    INSERT INTO connections (job_id, company, profile_url, headline, note, status, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    connection.job_id ?? null,
    connection.company ?? null,
    connection.profile_url,
    connection.headline ?? null,
    connection.note,
    connection.status,
    connection.sent_at ?? null
  );
}

export interface OutreachQueueItem {
  /** HTML part of the email, built in code from email_body (null when there is no email). */
  email_html?: string | null;
  /** Set to `unverified_address` when email_to was withheld because no contacts row marks that address verified (Safety rule 1). */
  email_refused?: string;
  id: number;
  job_id: string;
  resume_pdf_path: string | null;
  email_subject: string | null;
  email_body: string | null;
  email_to: string | null;
  email_status: string | null;
  connect_note: string | null;
  connect_profile_url: string | null;
  connect_category: string | null;
  connect_company: string | null;
  connect_status: string | null;
  apply_platform: string | null;
  apply_tier: string | null;
  apply_url: string | null;
  apply_status: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

// Code-authoritative apply classification for a queue row. The model's platform is ignored unless it is 'none' (an opt-out);
// everything else is decided from the job's stored source and the apply_url by classifyApplyUrl (src/apply/registry.ts).
export function classifyQueueApply(
  db: BetterSqlite3.Database,
  jobId: string,
  modelPlatform: string | null | undefined,
  applyUrl: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { apply_platform: string; apply_tier: string } {
  if (modelPlatform === 'none') return { apply_platform: 'none', apply_tier: 'never' };
  const source = (db.prepare('SELECT source FROM jobs WHERE id = ?').get(jobId) as { source: string | null } | undefined)?.source ?? null;
  const c = classifyApplyUrl(applyUrl ?? null, source, env);
  return { apply_platform: c.platform, apply_tier: c.tier };
}

/**
 * Store the company-site URL a platform job resolved to and route the job's pending queue rows through it, in ONE transaction.
 * Class none (an unknown host while APPLY_ALLOW_UNKNOWN_HOSTS is off, a look-alike host ...): the rows stay on their platform,
 * become manual_review and carry `external:<reason>` in apply_note, so the owner can see why. Any other class: the rows become an
 * ordinary generic apply row (platform, tier and URL of the external page, apply_status NULL) that the apply stage picks up.
 * Only rows that are still pending (no apply_status) or manual_review are touched; submitted, held and failed rows are left alone.
 */
export function setExternalApply(
  db: BetterSqlite3.Database,
  jobId: string,
  url: string,
  cls: { platform: string; tier: string; reason?: string },
): number {
  const changed = db.transaction((): number => {
    db.prepare('UPDATE jobs SET external_apply_url = ? WHERE id = ?').run(url, jobId);
    const pending = "job_id = ? AND COALESCE(apply_status, '') IN ('', 'manual_review')";
    if (cls.platform === 'none') {
      return db.prepare(`UPDATE outreach_queue SET apply_status = 'manual_review', apply_note = ?, updated_at = datetime('now') WHERE ${pending}`)
        .run(`external:${cls.reason ?? 'none'}`, jobId).changes;
    }
    return db.prepare(`UPDATE outreach_queue SET apply_platform = ?, apply_tier = ?, apply_url = ?, apply_status = NULL, apply_note = NULL, updated_at = datetime('now') WHERE ${pending}`)
      .run(cls.platform, cls.tier, url, jobId).changes;
  })();
  if (changed > 0 && cls.platform !== 'none') resolveApplyEscalationsForJob(db, jobId);
  return changed;
}

/** Resolver manual_review: status plus an `external:<code>` note on the job's pending or manual_review queue rows. Never touches a submitted or later row. */
export function setExternalManualReview(db: BetterSqlite3.Database, jobId: string, code: string): number {
  const safe = String(code).replace(/[^\w.:-]/g, '').slice(0, 60) || 'unknown';
  return db.prepare("UPDATE outreach_queue SET apply_status = 'manual_review', apply_note = ?, updated_at = datetime('now') WHERE job_id = ? AND COALESCE(apply_status, '') IN ('', 'manual_review')")
    .run(`external:${safe}`, jobId).changes;
}

/** The resolved company-site URL of a job (null when none was resolved). */
export function getExternalApplyUrl(db: BetterSqlite3.Database, jobId: string): string | null {
  const r = db.prepare('SELECT external_apply_url AS u FROM jobs WHERE id = ?').get(jobId) as { u: string | null } | undefined;
  return r?.u && r.u.trim() ? r.u : null;
}

/** Days within which a submitted application for the same company and title counts as already applied. */
export const EXTERNAL_DEDUPE_DAYS = 90;

/** Why resolving an external apply would be a duplicate: a submitted application for this job, or for the same company_key and title_key within 90 days. */
export function externalApplyDuplicate(db: BetterSqlite3.Database, jobId: string): 'already_applied' | 'duplicate_application' | null {
  if (db.prepare("SELECT 1 FROM applications WHERE job_id = ? AND status = 'submitted' LIMIT 1").get(jobId)) return 'already_applied';
  const j = db.prepare('SELECT company_key, title_key FROM jobs WHERE id = ?').get(jobId) as { company_key: string | null; title_key: string | null } | undefined;
  if (!j?.company_key || !j.title_key) return null;
  const twin = db.prepare(`SELECT 1 FROM applications a JOIN jobs j ON j.id = a.job_id
    WHERE a.status = 'submitted' AND a.job_id != ? AND j.company_key = ? AND j.title_key = ?
      AND COALESCE(a.applied_at, a.created_at) >= datetime('now', ?) LIMIT 1`).get(jobId, j.company_key, j.title_key, `-${EXTERNAL_DEDUPE_DAYS} days`);
  return twin ? 'duplicate_application' : null;
}

// What the enqueue_outreach MCP tool does: the model's apply_platform is replaced by the code classification.
export function enqueueOutreachClassified(
  db: BetterSqlite3.Database,
  item: Parameters<typeof enqueueOutreach>[1],
  env: NodeJS.ProcessEnv = process.env,
): number {
  return enqueueOutreachClassifiedResult(db, item, env).id;
}

// Same as enqueueOutreachClassified, but says whether the row already existed (uniqueness per job and connect profile).
export function enqueueOutreachClassifiedResult(
  db: BetterSqlite3.Database,
  item: Parameters<typeof enqueueOutreach>[1],
  env: NodeJS.ProcessEnv = process.env,
): { id: number; duplicate: boolean } {
  const cls = classifyQueueApply(db, item.job_id, item.apply_platform, item.apply_url, env);
  return enqueueOutreachResult(db, { ...item, apply_platform: cls.apply_platform, apply_tier: cls.apply_tier });
}

export function enqueueOutreach(
  db: BetterSqlite3.Database,
  item: {
    job_id: string;
    resume_pdf_path: string | null;
    email_subject: string | null;
    email_body: string | null;
    email_to: string | null;
    connect_note: string | null;
    connect_profile_url: string | null;
    connect_category: string | null;
    connect_company: string | null;
    apply_platform: string | null;
    apply_tier?: string | null;
    apply_url: string | null;
    resume_json?: string | null;
    ats_coverage?: number | null;
    ats_gaps?: string[] | null;
    /** Set by code from the stored job description (`jd_incomplete`); a model-supplied value is ignored. */
    ats_note?: string | null;
    fact_warnings?: string[] | null;
    review_applied?: number | null;
    review_rejected?: number | null;
  }
): number {
  return enqueueOutreachResult(db, item).id;
}

// Inserts the row unless one exists for the same job and connect profile (unique index); a duplicate returns the existing id and changes nothing.
export function enqueueOutreachResult(
  db: BetterSqlite3.Database,
  item: Parameters<typeof enqueueOutreach>[1],
  links: EmailLink[] = loadEmailLinks(),
): { id: number; duplicate: boolean } {
  // The model may mark up to three phrases with **...**: store the plain text (what was gated) and build the HTML part in code.
  const parts = item.email_body ? buildEmailParts(item.email_body, links) : null;
  item = { ...item, email_body: parts ? parts.plain : item.email_body, email_subject: item.email_subject ? stripMarkers(item.email_subject) : item.email_subject };
  // Discover-only sources (see src/lib/discoverOnly.ts) never get an apply attempt, whatever the preparer asked for: 'none' keeps
  // the sender away from the shared daily apply counter while email and connect outreach on the same row still run.
  const jobRow = db.prepare('SELECT source, description FROM jobs WHERE id = ?').get(item.job_id) as { source: string | null; description: string | null } | undefined;
  const source = jobRow?.source;
  // A snippet-only or cut-off description cannot be scored: store NULL plus the note instead of a low number (decided here, not by the model).
  const ats = applyJdNote(item.ats_coverage, jobRow?.description);
  const applyPlatform = isApplyBlockedSource(source) ? 'none' : item.apply_platform;
  // Generated-provider jobs (source gen:*) are matched and listed, but their outreach rows wait for the owner (plan 8G D7): held_review
  // until `npm run providers -- approve <id>` releases them. list_queued_outreach returns only status 'queued', so a held row is never sent.
  const held = isHeldSource(source) && !(db.prepare('SELECT approved FROM generated_providers WHERE id = ?').get(String(source).slice(4)) as { approved: number } | undefined)?.approved;
  // A row that was prepared without a job description (status needs_reprep) is rebuilt IN PLACE once the JD arrived: same job and profile key,
  // fresh material, and every send/apply state cleared (such a row was never sent, see src/jdStore.ts).
  const reprep = db.prepare(
    "SELECT id FROM outreach_queue WHERE job_id = ? AND COALESCE(connect_profile_url, '') = COALESCE(?, '') AND status = 'needs_reprep' ORDER BY id LIMIT 1",
  ).get(item.job_id, item.connect_profile_url) as { id: number } | undefined;
  if (reprep) {
    db.prepare(`UPDATE outreach_queue SET resume_pdf_path = ?, email_subject = ?, email_body = ?, email_to = ?, connect_note = ?, connect_profile_url = ?,
        connect_category = ?, connect_company = ?, apply_platform = ?, apply_tier = ?, apply_url = ?, resume_json = ?, ats_coverage = ?, ats_gaps = ?,
        fact_warnings = ?, review_applied = ?, review_rejected = ?, status = ?, email_html = ?, ats_note = ?, email_status = NULL, connect_status = NULL,
        apply_status = NULL, apply_note = NULL, created_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`).run(
      item.resume_pdf_path, item.email_subject, item.email_body, item.email_to, item.connect_note, item.connect_profile_url,
      item.connect_category, item.connect_company, applyPlatform, applyPlatform === 'none' ? 'never' : (item.apply_tier ?? 'never'), item.apply_url,
      item.resume_json ?? null, ats.coverage, item.ats_gaps ? JSON.stringify(item.ats_gaps) : null, item.fact_warnings ? JSON.stringify(item.fact_warnings) : null,
      item.review_applied ?? null, item.review_rejected ?? null, held ? 'held_review' : 'queued', parts ? parts.html : null, ats.note, reprep.id,
    );
    return { id: reprep.id, duplicate: false };
  }
  const result = db.prepare(`
    INSERT OR IGNORE INTO outreach_queue (
      job_id, resume_pdf_path, email_subject, email_body, email_to,
      connect_note, connect_profile_url, connect_category, connect_company,
      apply_platform, apply_tier, apply_url, resume_json,
      ats_coverage, ats_gaps, fact_warnings, review_applied, review_rejected, status, email_html, ats_note
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    item.job_id,
    item.resume_pdf_path,
    item.email_subject,
    item.email_body,
    item.email_to,
    item.connect_note,
    item.connect_profile_url,
    item.connect_category,
    item.connect_company,
    applyPlatform,
    applyPlatform === 'none' ? 'never' : (item.apply_tier ?? 'never'),
    item.apply_url,
    item.resume_json ?? null,
    ats.coverage,
    item.ats_gaps ? JSON.stringify(item.ats_gaps) : null,
    item.fact_warnings ? JSON.stringify(item.fact_warnings) : null,
    item.review_applied ?? null,
    item.review_rejected ?? null,
    held ? 'held_review' : 'queued',
    parts ? parts.html : null,
    ats.note
  );
  if (result.changes === 0) {
    const existing = db.prepare("SELECT id FROM outreach_queue WHERE job_id = ? AND COALESCE(connect_profile_url, '') = COALESCE(?, '') ORDER BY id LIMIT 1")
      .get(item.job_id, item.connect_profile_url) as { id: number };
    return { id: existing.id, duplicate: true };
  }
  return { id: Number(result.lastInsertRowid), duplicate: false };
}

export function listQueuedOutreach(db: BetterSqlite3.Database): OutreachQueueItem[] {
  return db
    // Explicit columns: omit resume_json (several KB per row, no consumer in the sender).
    .prepare(`SELECT id, job_id, resume_pdf_path, email_subject, email_body, email_html, email_to, email_status,
      connect_note, connect_profile_url, connect_category, connect_company, connect_status,
      apply_platform, apply_tier, apply_url, apply_status, status, created_at, updated_at
      FROM outreach_queue
      WHERE status = 'queued'
        AND EXISTS (SELECT 1 FROM jobs j WHERE j.id = outreach_queue.job_id AND j.excluded_reason IS NULL AND COALESCE(j.status, '') <> 'jd_pending')
      ORDER BY COALESCE((SELECT j.priority FROM jobs j WHERE j.id = outreach_queue.job_id), 0) DESC, created_at ASC, id ASC`)
    .all()
    // A draft queued before the HTML part existed gets it built now from its stored text (links, no emphasis).
    .map((r) => {
      let row = r as OutreachQueueItem;
      if (row.email_body && !row.email_html) row = { ...row, email_html: buildEmailParts(row.email_body, loadEmailLinks()).html };
      // Safety rule 1, fail closed at the db layer: the sender only ever sees an email address that a contacts row marks verified.
      // An unverified or unknown address is withheld (the row stays for the other channels) and the refusal is named.
      if (row.email_to && !isVerifiedAddress(db, row.email_to)) row = { ...row, email_to: null, email_refused: UNVERIFIED_ADDRESS };
      return row;
    });
}

export interface ApplyQueueRow {
  id: number;
  job_id: string;
  title: string | null;
  company: string | null;
  apply_platform: string | null;
  apply_tier: string | null;
  apply_url: string | null;
  apply_status: string | null;
  status: string;
}

export const QUEUE_COMPACT_DEFAULT_LIMIT = 10;
export const QUEUE_COMPACT_MAX_LIMIT = 50;

// The compact, paged queue read of the platform and apply operators: same eligibility and order as listQueuedOutreach, but only what an
// apply or a company walk needs (no resume JSON, email bodies or notes), so a page is a few KB and never spills into a file the operator cannot read.
// onlyPendingApply keeps rows that still have an apply to do: an apply platform other than 'none' and no apply_status yet.
export function listQueuedOutreachCompact(
  db: BetterSqlite3.Database,
  opts: { limit?: number; offset?: number; onlyPendingApply?: boolean } = {},
): { total: number; offset: number; limit: number; rows: ApplyQueueRow[] } {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? QUEUE_COMPACT_DEFAULT_LIMIT), 1), QUEUE_COMPACT_MAX_LIMIT);
  const offset = Math.max(Math.trunc(opts.offset ?? 0), 0);
  const where = `q.status = 'queued' AND j.excluded_reason IS NULL AND COALESCE(j.status, '') <> 'jd_pending'${opts.onlyPendingApply
    ? " AND COALESCE(q.apply_platform, '') NOT IN ('', 'none') AND COALESCE(q.apply_status, '') = ''"
    : ''}`;
  const from = 'FROM outreach_queue q JOIN jobs j ON j.id = q.job_id';
  const total = (db.prepare(`SELECT COUNT(*) AS n ${from} WHERE ${where}`).get() as { n: number }).n;
  const rows = db.prepare(`SELECT q.id, q.job_id, j.title, j.company, q.apply_platform, q.apply_tier, q.apply_url, q.apply_status, q.status
    ${from} WHERE ${where}
    ORDER BY COALESCE(j.priority, 0) DESC, q.created_at ASC, q.id ASC LIMIT ? OFFSET ?`).all(limit, offset) as ApplyQueueRow[];
  return { total, offset, limit, rows };
}

// Queued rows that listQueuedOutreach skips because their job was excluded after the row was queued
// (the sender reports these instead of sending).
export function listExcludedQueuedOutreach(
  db: BetterSqlite3.Database,
  opts: { includeUnverified?: boolean } = {},
): { id: number; job_id: string; reason: string }[] {
  const rows = db
    .prepare(`SELECT q.id AS id, q.job_id AS job_id, coalesce(j.excluded_reason, 'unknown job') AS reason
      FROM outreach_queue q LEFT JOIN jobs j ON j.id = q.job_id
      WHERE q.status = 'queued' AND (j.id IS NULL OR j.excluded_reason IS NOT NULL)
      ORDER BY q.created_at ASC, q.id ASC`)
    .all() as { id: number; job_id: string; reason: string }[];
  if (!opts.includeUnverified) return rows;
  // Rows whose email address listQueuedOutreach withheld (pending email, not yet sent): reported, never sent.
  const refused = listQueuedOutreach(db)
    .filter((r) => r.email_refused === UNVERIFIED_ADDRESS && (!r.email_status || r.email_status === 'queued'))
    .map((r) => ({ id: r.id, job_id: r.job_id, reason: UNVERIFIED_ADDRESS }));
  return [...rows, ...refused];
}

const UPDATABLE_FIELDS = ['email_status', 'connect_status', 'apply_status', 'status'] as const;

export type StatusReasonOpts = { reason?: string; detail?: string; operator?: string; runId?: string | null };

export function updateOutreachStatus(
  db: BetterSqlite3.Database,
  id: number,
  field: (typeof UPDATABLE_FIELDS)[number],
  value: string,
  opts: StatusReasonOpts = {}
): void {
  if (!UPDATABLE_FIELDS.includes(field)) {
    throw new Error(`updateOutreachStatus: invalid field "${field}"`);
  }
  db.prepare(`UPDATE outreach_queue SET ${field} = ?, updated_at = datetime('now') WHERE id = ?`).run(value, id);
  // A failure always carries a reason: the caller's code (+ detail), else a note a code path already stored, else `unspecified:<operator>:<run>` plus a defect count.
  if (needsReason(field, value)) {
    const given = composeReason(opts.reason, opts.detail);
    const col = field === 'apply_status' ? 'apply_note' : 'status_reason';
    if (given) {
      db.prepare(`UPDATE outreach_queue SET ${col} = ? WHERE id = ?`).run(given, id);
    } else {
      const cur = db.prepare(`SELECT ${col} AS note FROM outreach_queue WHERE id = ?`).get(id) as { note: string | null } | undefined;
      if (cur && !String(cur.note ?? '').trim()) {
        const stored = unspecifiedReason(opts.operator, opts.runId);
        db.prepare(`UPDATE outreach_queue SET ${col} = ? WHERE id = ?`).run(stored, id);
        recordMissingReason(db, `${field}=${value} on queue row ${id}`, stored);
      }
    }
  }
  // A job that left the failing apply states no longer needs its open apply escalations (the Inbox would show a card for a finished job).
  if (field === 'apply_status') {
    const row = db.prepare('SELECT job_id FROM outreach_queue WHERE id = ?').get(id) as { job_id: string } | undefined;
    if (row) resolveApplyEscalationsForJob(db, row.job_id);
  }
}

export type Outcome = 'replied' | 'interview' | 'offer' | 'hired' | 'rejected' | 'no_response';

export function recordOutcome(db: BetterSqlite3.Database, jobId: string, outcome: Outcome, note?: string): void {
  db.prepare('INSERT INTO job_outcomes (job_id, outcome, note) VALUES (?, ?, ?)').run(jobId, outcome, note ?? null);
  skipPendingFollowups(db, jobId);
}

// The ONE helper that ends a job's pending follow-ups (drafted -> skipped, approved -> cancelled). recordOutcome calls it, and every outcome
// path goes through recordOutcome (record_outcome/recordOutcomeChecked, auto-record in triageReplies, resolveReplyProposals approve, resolveStale),
// so a follow-up can never be sent after an outcome exists (ruling Y4). A `sending` row (claimed by the sender, send in flight) is left alone so
// markFollowupSent can still record the truth (with late_block); a `cancelled` row can never become sent.
export function skipPendingFollowups(db: BetterSqlite3.Database, jobId: string): number {
  let n = 0;
  db.transaction(() => {
    n += db.prepare("UPDATE followups SET status = 'skipped', decided_at = datetime('now') WHERE job_id = ? AND status = 'drafted'").run(jobId).changes;
    n += db.prepare("UPDATE followups SET status = 'cancelled', decided_at = datetime('now') WHERE job_id = ? AND status = 'approved'").run(jobId).changes;
  })();
  return n;
}

// Records the outcome even for an unknown job_id, but flags it so a typo'd id is visible.
export function recordOutcomeChecked(
  db: BetterSqlite3.Database,
  jobId: string,
  outcome: Outcome,
  note?: string
): { recorded: true; warning?: string } {
  const known = db.prepare('SELECT 1 FROM jobs WHERE id = ?').get(jobId) !== undefined;
  recordOutcome(db, jobId, outcome, note);
  return known ? { recorded: true } : { recorded: true, warning: 'unknown job_id' };
}

export function saveMatchResults(db: BetterSqlite3.Database, results: MatchResultInput[]): number {
  db.transaction((rs: MatchResultInput[]) => {
    for (const r of rs) saveMatchResult(db, r);
  })(results);
  return results.length;
}

/** v2 writer: validates every row, writes only valid rows, a null deadline never erases a stored one.
 *  A row that is only `{job_id, error}` (matcher batch-overflow marker) is reported in `errors`, never fails the call.
 *  Quotes are checked against the description PLUS the archived snapshot (the model may have quoted either). */
export function saveMatchResultsChecked(
  db: BetterSqlite3.Database,
  rows: MatchRowInput[],
): {
  saved: number; errors: Array<{ job_id: string; error: string }>; hard_stops: Array<{ job_id: string; hard_stops: string[] }>;
  injection_suspects: Array<{ job_id: string; phrases: string[] }>;
  // The STORED values per saved row (after the evidence ceiling and injection cap): callers filter on these, never on the matcher's own score.
  scores: Array<{ job_id: string; score: number; score_cap_reason: string | null; confidence: 'high' | 'medium' | 'low' }>;
} {
  const errors: Array<{ job_id: string; error: string }> = [];
  const stops: Array<{ job_id: string; hard_stops: string[] }> = [];
  const suspects: Array<{ job_id: string; phrases: string[] }> = [];
  const scores: Array<{ job_id: string; score: number; score_cap_reason: string | null; confidence: 'high' | 'medium' | 'low' }> = [];
  let saved = 0;
  const descOf = db.prepare("SELECT source, description AS own, trim(coalesce(description, '') || ' ' || coalesce(jd_snapshot, '')) AS d FROM jobs WHERE id = ?");
  const upd = db.prepare(`UPDATE jobs SET score = ?, match_reasons = ?, match_missing = ?, location_verdict = ?, language_gate = ?,
    language_note = ?, score_dims = ?, requirements = ?, strengths = ?, gaps = ?, hard_stops = ?, confidence = ?,
    deadline = COALESCE(?, deadline), score_cap_reason = ?, grandfathered = 0 WHERE id = ?`);
  const failed = db.prepare('UPDATE jobs SET match_fails = match_fails + 1 WHERE id = ?');
  const seen = new Set<string>();
  db.transaction(() => {
    for (const r of rows as unknown[]) {
      // Per-row rejection: a null/non-object row or one without a string job_id never fails the call.
      if (!r || typeof r !== 'object' || typeof (r as any).job_id !== 'string') {
        errors.push({ job_id: r && typeof r === 'object' && (r as any).job_id != null ? String((r as any).job_id) : '', error: 'invalid row: missing string job_id' });
        continue;
      }
      const row = r as MatchRowInput;
      // First occurrence of a job_id wins (an error row counts as an occurrence); later ones are duplicates.
      if (seen.has(row.job_id)) { errors.push({ job_id: row.job_id, error: 'duplicate job_id' }); continue; }
      seen.add(row.job_id);
      // The matcher found no complete job description: not a failed match, the job waits for its JD (no fail count).
      if (row.error === 'jd_incomplete') { markJdPending(db, row.job_id); errors.push({ job_id: row.job_id, error: 'jd_incomplete' }); continue; }
      if (typeof row.error === 'string') { errors.push({ job_id: row.job_id, error: row.error }); failed.run(row.job_id); continue; }
      const found = descOf.get(row.job_id) as { source: string | null; own: string | null; d: string | null } | undefined;
      if (!found) { errors.push({ job_id: row.job_id, error: 'unknown job_id' }); continue; }
      // Code gate behind the matcher prompt: a snippet-only source without its fetched JD is never scored.
      if (needsJdFetch(found.source, found.own)) { markJdPending(db, row.job_id); errors.push({ job_id: row.job_id, error: 'jd_incomplete' }); continue; }
      const desc = found.d ?? undefined;
      const n = normalizeMatchRow(row, desc);
      if (!n.ok) { errors.push({ job_id: row.job_id, error: n.error }); failed.run(row.job_id); continue; }
      const x = n.row;
      const res = upd.run(x.score, x.reasons, JSON.stringify(x.missing_keywords ?? []), x.location_verdict ?? null, x.language_gate ?? null,
        x.language_note, x.score_dims ? JSON.stringify(x.score_dims) : null, JSON.stringify(x.requirements), JSON.stringify(x.strengths),
        JSON.stringify(x.gaps), JSON.stringify(x.hard_stops), x.confidence, x.deadline ?? null, x.score_cap_reason, x.job_id);
      if (res.changes === 0) { errors.push({ job_id: x.job_id, error: 'unknown job_id' }); continue; }
      saved++;
      scores.push({ job_id: x.job_id, score: x.score, score_cap_reason: x.score_cap_reason, confidence: x.confidence });
      if (x.hard_stops.length) stops.push({ job_id: x.job_id, hard_stops: x.hard_stops });
      if (x.injection_phrases.length) suspects.push({ job_id: x.job_id, phrases: x.injection_phrases });
    }
    // Jobs offered for matching earlier in this process but absent from the saved rows were silently omitted by the matcher: count a failure.
    const offered = OFFERED_UNSCORED.get(db);
    if (offered && seen.size > 0) {
      for (const id of offered) if (!seen.has(id)) failed.run(id);
      offered.clear();
    }
  })();
  return { saved, errors, hard_stops: stops, injection_suspects: suspects, scores };
}
/** Per db handle (one MCP process is one run): unscored jobs listed for the matcher and prep-offer bumps already made in this run. */
const OFFERED_UNSCORED = new WeakMap<object, Set<string>>();
const BUMPED_IN_RUN = new WeakMap<object, Set<string>>();
function setFor(m: WeakMap<object, Set<string>>, db: object): Set<string> {
  let s = m.get(db);
  if (!s) { s = new Set(); m.set(db, s); }
  return s;
}

/** Rejected match saves after which a job is no longer offered to the wake pipeline. */
export const MATCH_FAIL_LIMIT = 2;

/**
 * Longest description `listUnscoredJobs` hands to the wake session. An aggregator posting can run to 50000 characters of HTML;
 * 25 of those exceed the size limit of one tool result and the wake could then score a single job. The stored text is not cut,
 * and the veto gates read it from the db.
 */
export const UNSCORED_DESCRIPTION_CHARS = 1500;

/** Whole-result budget (characters) for one list_unscored_jobs call, under the 54KB result that failed; each row also carries about 450 characters of fields and channels. */
const UNSCORED_RESULT_BUDGET = 29000;
const UNSCORED_ROW_OVERHEAD = 450;
const UNSCORED_DESCRIPTION_FLOOR = 500;

/** Description cap for a batch of `limit` rows: the full UNSCORED_DESCRIPTION_CHARS for small batches, shrinking so a big batch still fits one tool result. */
export function unscoredDescriptionCap(limit: number): number {
  const n = Math.max(1, Math.floor(limit));
  return Math.max(UNSCORED_DESCRIPTION_FLOOR, Math.min(UNSCORED_DESCRIPTION_CHARS, Math.floor(UNSCORED_RESULT_BUDGET / n) - UNSCORED_ROW_OVERHEAD));
}

export interface UnscoredJob extends Job {
  /** `apply_capable`, or the closed reason code from channelsFor (`discover_only_source`, `apply_tier:<tier>`, `held_review`). */
  apply_class: string;
  channels: ChannelVerdict[];
  /** LinkedIn hiring posts: `low` when the company is uncertain (set by update_job_company), `high` when confirmed. */
  company_confidence?: string;
  /** Set only when `description` was cut to UNSCORED_DESCRIPTION_CHARS. */
  description_truncated?: true;
  /** Set on a job already scored at or above the threshold and vetoed clean that never got an outreach row: skip matching, go to contacts. */
  already_matched?: true;
  /** The stored score, only on an already_matched job. */
  score?: number;
  /** Set on an owner-submitted job (priority 1): it goes first through every stage. */
  priority?: number;
  /** Set on a job the platform marked promoted (Naukri, Wellfound): taken first within a 40 percent lane, wins ties in the prepare pool. */
  promoted?: boolean;
  /** LinkedIn: people the owner knows at the company, read from the job page (only when above 0). Ordering only. */
  li_connections?: number;
  /** Ordering-only bonus from LinkedIn social-proof signals (src/promoted.ts); never a score. */
  li_signal_bonus?: number;
  /** Set on an owner-submitted job whose request is forced: P2c does not drop it for a score below the threshold (vetoes still apply). */
  force_prepare?: true;
  /** The role gate could not clearly place the title in a target family: the matcher is told to be strict on role_fit. */
  role_gate?: 'borderline';
}

/** Most owner-submitted (priority) jobs one wake's pipeline takes; the rest stay pending for the next wake. */
export const MANUAL_PRIORITY_PER_WAKE = 10;

export { PREP_OFFER_LIMIT, PREP_OFFER_LIMIT_APPLY } from './pipelineWork.js';

/**
 * The wake pipeline's input. First the jobs scored at or above `matchThreshold`, not excluded, with no outreach row yet (at most
 * PREP_OFFER_LIMIT hand-backs each, counted in `prep_offers`, and at most half of `limit` per call so new jobs still get matched), marked `already_matched` with the stored score; then the jobs saved but
 * not scored, not excluded and not given up on, taken round-robin by source (oldest first within a source) so one source's backlog
 * cannot starve the others. Full Job rows plus the channelsFor result (computed without a Hacker News domain check, so an HN job shows
 * hn_gate_pending until the contact stage). Without `matchThreshold` no matched job is returned.
 */
export function listUnscoredJobs(
  db: BetterSqlite3.Database,
  opts: { limit?: number; matchThreshold?: number; kind?: 'all' | 'matched' | 'unscored'; offset?: number; now?: Date; oncePerRun?: boolean; roleGate?: RoleGateConfig } = {},
): UnscoredJob[] {
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 25)));
  const kind = opts.kind ?? 'all';
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  // kind `matched`: only the already-matched jobs, up to the full limit (they count against the prepare cap, not the match cap).
  // kind `unscored`: only unscored jobs, `offset` rows into the round-robin order (the wake reads them in pages).
  // kind `all` (default): both, matched capped at half of the limit.
  // Window and dedupe: unscored jobs are the ones saved in the last PIPELINE_WINDOW_HOURS hours. A duplicate (same company and title
  // as a scored job, or an earlier or ATS-hosted job of the batch) or a repeated contact (outreach, connection or application on
  // file within 90 days) is marked in jobs.status ('duplicate', 'repeat_contact') and not offered. Rows are never deleted.
  const now = opts.now ?? new Date();
  applyPipelineSkips(db, planPipelineWork(db, { now, failLimit: MATCH_FAIL_LIMIT, matchThreshold: opts.matchThreshold }).skips);
  const windowStart = sqlTime(new Date(now.getTime() - PIPELINE_WINDOW_HOURS * 3600_000));
  // ROLE GATE (src/roleGate.ts, user-data/role-families.json): a job whose title is not a target role is marked role_mismatch and excluded here,
  // before any matcher call. Opt-in per caller (the db MCP tool passes the config). Manual requests are NOT exempt (Safety rule 18: vetoes apply, even forced).
  if (opts.roleGate) sweepRoleGate(db, { cfg: opts.roleGate, windowStart, matchThreshold: opts.matchThreshold });
  const liBonus = (r: Record<string, string | number | null>): number => linkedinSignalBonus(r.li_connections as number | null, r.li_hiring_team as string | null);
  const pendingLimit = kind === 'matched' ? limit : Math.max(1, Math.floor(limit / 2));
  type Row = Record<string, string | number | null>;
  const cols = 'id, source, title, company, url, apply_url, description, posted_at, score, prep_offers, COALESCE(promoted, 0) AS promoted, li_connections, li_hiring_team, poster_url, apply_email, company_confidence';
  // Owner-submitted jobs (priority > 0) come first, outside the normal cap (at most MANUAL_PRIORITY_PER_WAKE per call, the rest wait).
  // They bypass the window, the same-posting dedupe and prep_offers; the 90-day repeat-contact guard still applies (see applyPriorityRepeats).
  // A scored one is offered only while it has no outreach row and (it met the threshold or its request is forced).
  const forcedSql = `EXISTS (SELECT 1 FROM manual_requests r WHERE r.force = 1 AND r.status IN ('pending', 'running')
    AND instr(COALESCE(r.job_ids, ''), '"' || jobs.id || '"') > 0)`;
  let prio: Row[] = offset > 0 && kind === 'unscored' ? [] : db.prepare(
    `SELECT ${cols}, ${forcedSql} AS forced FROM jobs
      WHERE priority > 0 AND excluded_reason IS NULL AND match_fails < ? AND (status IS NULL OR status NOT IN ('${JOB_STATUS_REPEAT_CONTACT}', '${JOB_STATUS_JD_PENDING}'))
        AND (score IS NULL OR (prep_offers < ? AND NOT EXISTS (SELECT 1 FROM outreach_queue q WHERE q.job_id = jobs.id AND ${QUEUE_NOT_REPREP_SQL}) AND (${MATCHED_SQL} OR ${forcedSql})))
      ORDER BY priority DESC, COALESCE(promoted, 0) DESC, created_at ASC, rowid ASC LIMIT ?`,
  ).all(MATCH_FAIL_LIMIT, PREP_OFFER_LIMIT + 1, ...matchedBinds(typeof opts.matchThreshold === 'number' ? opts.matchThreshold : 101), MANUAL_PRIORITY_PER_WAKE) as Row[];
  // An owner request also waits for its job description (snippet-only sources): marked jd_pending, not offered; the owner report says so.
  const prioWaiting = prio.filter((r) => needsJdFetch(r.source as string | null, r.description as string | null));
  if (prioWaiting.length) {
    for (const w of prioWaiting) markJdPending(db, w.id as string);
    const waitingIds = new Set(prioWaiting.map((w) => w.id));
    prio = prio.filter((r) => !waitingIds.has(r.id));
  }
  prio = applyPriorityRepeats(db, prio, now);
  if (kind === 'matched') prio = prio.filter((r) => r.score !== null && r.score !== undefined);
  if (kind === 'unscored') prio = prio.filter((r) => r.score === null || r.score === undefined);
  const bumpPrio = db.prepare('UPDATE jobs SET prep_offers = prep_offers + 1 WHERE id = ?');
  // A re-list of the same job inside one run (same process) does not burn another offer.
  // (the MCP tool sets oncePerRun: one process is one run; direct callers keep one offer per call)
  const bumped = opts.oncePerRun ? setFor(BUMPED_IN_RUN, db) : new Set<string>();
  db.transaction(() => { for (const r of prio) if (r.score !== null && r.score !== undefined && !bumped.has(r.id as string)) { bumpPrio.run(r.id as string); bumped.add(r.id as string); } })();
  const rest = Math.max(0, limit - prio.length);
  const pendingLimitRest = rest === 0 ? 0 : kind === 'matched' ? rest : Math.max(1, Math.floor(rest / 2));
  const pending: Row[] = typeof opts.matchThreshold === 'number' && kind !== 'unscored' && pendingLimitRest > 0
    ? (db.prepare(
      `SELECT ${cols} FROM jobs
        WHERE ${MATCHED_SQL} AND excluded_reason IS NULL AND prep_offers < ? AND priority = 0 AND ${PIPELINE_SKIP_SQL}
          AND NOT EXISTS (SELECT 1 FROM outreach_queue q WHERE q.job_id = jobs.id AND ${QUEUE_NOT_REPREP_SQL})
        ORDER BY score DESC, created_at ASC, rowid ASC`,
    ).all(...matchedBinds(opts.matchThreshold!), PREP_OFFER_LIMIT_APPLY) as Row[])
      .filter((r) => (r.prep_offers as number) < prepOfferLimitFor({ source: r.source as string | null, apply_url: r.apply_url as string | null }))
    : [];
  // Promoted jobs take at most 40 percent of the carry-over batch, first; the rest follow in the normal order (score desc).
  const pendingTaken = laneOrder(pending.map((r) => ({ r, promoted: r.promoted === 1 || liBonus(r) > 0 })), pendingLimitRest).slice(0, pendingLimitRest).map((x) => x.r);
  pending.length = 0;
  pending.push(...pendingTaken);
  if (pending.length) {
    const bump = db.prepare('UPDATE jobs SET prep_offers = prep_offers + 1 WHERE id = ?');
    db.transaction(() => { for (const r of pending) if (!bumped.has(r.id as string)) { bump.run(r.id as string); bumped.add(r.id as string); } })();
  }
  const freshCount = Math.max(0, Math.min(rest - pending.length, PIPELINE_MAX_JOBS_PER_WAKE_CEILING - offset));
  const freshAll: Row[] = kind === 'matched' || freshCount === 0 ? [] : db.prepare(
    `SELECT ${cols} FROM (
       SELECT *, rowid AS rid, ROW_NUMBER() OVER (PARTITION BY source ORDER BY created_at ASC, rowid ASC) AS rn FROM jobs
        WHERE score IS NULL AND excluded_reason IS NULL AND match_fails < ? AND (created_at >= ? OR COALESCE(jd_fetched_at, '') >= ?) AND priority = 0 AND ${PIPELINE_SKIP_SQL})
      ORDER BY rn ASC, created_at ASC, rid ASC LIMIT ?`,
  ).all(MATCH_FAIL_LIMIT, windowStart, windowStart, PIPELINE_MAX_JOBS_PER_WAKE_CEILING) as Row[];
  // Round-robin order first, then the promoted-first lane (at most 40 percent of each page, of the whole batch in kind `all`) is pulled forward.
  const fresh: Row[] = laneOrder(freshAll.map((r) => ({ r, promoted: r.promoted === 1 || liBonus(r) > 0 })), kind === 'all' ? freshCount : limit)
    .map((x) => x.r).slice(offset, offset + freshCount);
  if (kind === 'unscored') {
    const offeredSet = setFor(OFFERED_UNSCORED, db);
    for (const r of [...prio, ...fresh]) if (r.score === null || r.score === undefined) offeredSet.add(r.id as string);
  }
  const toJob = (r: Row, matched: boolean, manual = false): UnscoredJob => {
    const job: Job = {
      id: r.id as string, source: (r.source ?? '') as string, title: (r.title ?? '') as string, company: (r.company ?? '') as string,
      url: (r.url ?? '') as string, apply_url: (r.apply_url ?? '') as string, description: (r.description ?? '') as string,
      ...(r.posted_at ? { posted_at: r.posted_at as string } : {}),
      // LinkedIn hiring posts: the contact stage needs the author profile, the post email and how sure the company is.
      ...(r.poster_url ? { poster_url: r.poster_url as string } : {}),
      ...(r.apply_email ? { apply_email: r.apply_email as string } : {}),
    };
    const channels = channelsFor(job);
    const apply = channels.find((c) => c.channel === 'apply');
    const cap = unscoredDescriptionCap(limit);
    const cut = job.description.length > cap;
    return {
      ...job,
      ...(cut ? { description: job.description.slice(0, cap), description_truncated: true as const } : {}),
      apply_class: apply?.eligible ? 'apply_capable' : (apply?.reason ?? 'apply_tier:none'),
      channels,
      ...(r.company_confidence ? { company_confidence: r.company_confidence as string } : {}),
      ...(matched ? { already_matched: true as const, score: r.score as number } : {}),
      ...(r.promoted === 1 ? { promoted: true as const } : {}),
      ...(typeof r.li_connections === 'number' && r.li_connections > 0 ? { li_connections: r.li_connections } : {}),
      ...(liBonus(r) > 0 ? { li_signal_bonus: liBonus(r) } : {}),
      ...(manual ? { priority: 1 as const } : {}),
      ...(manual && r.forced ? { force_prepare: true as const } : {}),
      ...(opts.roleGate && checkRole(job, opts.roleGate).verdict === 'borderline' ? { role_gate: 'borderline' as const } : {}),
    };
  };
  return [
    ...prio.map((r) => toJob(r, r.score !== null && r.score !== undefined, true)),
    ...pending.map((r) => toJob(r, true)),
    ...fresh.map((r) => toJob(r, false)),
  ];
}

export function markExcluded(
  db: BetterSqlite3.Database,
  exclusions: { job_id: string; reason: string }[]
): { marked: number; unknown: string[] } {
  const unknown: string[] = [];
  let marked = 0;
  db.transaction(() => {
    for (const e of exclusions) {
      if (setJobExcluded(db, e.job_id, e.reason)) marked++;
      else unknown.push(e.job_id);
    }
  })();
  return { marked, unknown };
}

export function getCalibrationRows(db: BetterSqlite3.Database): { score: number; outcome: Outcome }[] {
  return db.prepare(`
    SELECT j.score AS score, o.outcome AS outcome
    FROM jobs j JOIN job_outcomes o ON o.job_id = j.id
    WHERE j.score IS NOT NULL AND o.id = (SELECT MAX(id) FROM job_outcomes WHERE job_id = j.id)
  `).all() as { score: number; outcome: Outcome }[];
}

/** True when we already acted on the job (sent email/connect, submitted application): follow-ups must survive a passed deadline. */
export function jobHasActedWork(db: BetterSqlite3.Database, jobId: string): boolean {
  return db.prepare(`SELECT 1 FROM jobs WHERE id = ? AND (
      EXISTS (SELECT 1 FROM outreach_queue q WHERE q.job_id = jobs.id
        AND (q.email_status = 'sent' OR q.connect_status = 'sent' OR q.apply_status = 'submitted'))
      OR EXISTS (SELECT 1 FROM outreach o WHERE o.job_id = jobs.id AND o.status = 'sent')
      OR EXISTS (SELECT 1 FROM applications a WHERE a.job_id = jobs.id AND a.status = 'submitted'))`).get(jobId) !== undefined;
}

/** Run at hunt start: expire scored, not-yet-excluded jobs whose ISO deadline has passed; report closing-soon and unparseable ones.
 *  Jobs we already acted on (sent email/connect, submitted application) are left alone: excluding them would stop their follow-ups.
 *  An unparseable deadline is reported once (remembered in deadline_reported); changing the text reports it again. */
export function sweepDeadlines(db: BetterSqlite3.Database, now: Date = new Date()): DeadlineSweep {
  const rows = db.prepare(`SELECT id, deadline, source, deadline_reported FROM jobs
    WHERE deadline IS NOT NULL AND excluded_reason IS NULL AND score IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM job_exclusion_log l WHERE l.job_id = jobs.id)
      AND NOT EXISTS (SELECT 1 FROM outreach_queue q WHERE q.job_id = jobs.id
        AND (q.email_status = 'sent' OR q.connect_status = 'sent' OR q.apply_status = 'submitted'))
      AND NOT EXISTS (SELECT 1 FROM outreach o WHERE o.job_id = jobs.id AND o.status = 'sent')
      AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.job_id = jobs.id AND a.status = 'submitted')`)
    .all() as Array<{ id: string; deadline: string; source: string | null; deadline_reported: string | null }>;
  const seen = new Set(rows.filter((r) => r.deadline_reported === r.deadline).map((r) => r.id));
  const out = classifyDeadlines(rows, now);
  out.unparseable = out.unparseable.filter((u) => !seen.has(u.job_id));
  const mark = db.prepare('UPDATE jobs SET excluded_reason = ? WHERE id = ? AND excluded_reason IS NULL');
  const reported = db.prepare('UPDATE jobs SET deadline_reported = ? WHERE id = ?');
  db.transaction(() => {
    for (const e of out.expired) mark.run(`deadline passed: ${e.deadline}`, e.job_id);
    for (const u of out.unparseable) reported.run(u.deadline, u.job_id);
  })();
  return out;
}

export function saveGateResults(db: BetterSqlite3.Database, rows: Array<{ job_id: string; flags: string[]; gate_flags?: string[]; legitimacy?: Legitimacy }>): number {
  const upd = db.prepare('UPDATE jobs SET legitimacy = ?, legitimacy_signals = ?, gate_flags = ? WHERE id = ?');
  let n = 0;
  db.transaction(() => {
    for (const r of rows) n += upd.run(r.legitimacy?.tier ?? null, JSON.stringify(r.legitimacy?.signals ?? []), JSON.stringify(r.gate_flags ?? r.flags ?? []), r.job_id).changes;
  })();
  return n;
}

export function saveJdSnapshot(db: BetterSqlite3.Database, jobId: string, text: string): boolean {
  if (typeof text !== 'string' || text.length < 200) return false;
  return db.prepare(`UPDATE jobs SET jd_snapshot = ?, jd_snapshot_at = datetime('now')
    WHERE id = ? AND (jd_snapshot IS NULL OR length(jd_snapshot) < ?)`).run(text, jobId, text.length).changes > 0;
}
