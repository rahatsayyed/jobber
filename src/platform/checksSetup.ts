// src/platform/checksSetup.ts
// Doctor checks added by plan 7B. Tooling, data and config checks here; account and session
// checks (setupAccountChecks) arrive in a later task. Details and fixes never carry file
// contents, env values or command output: only key names, file names and ranges.
import { isAbsolute, join, relative } from 'node:path';
import type { Check, CheckResult, DoctorContext } from './doctor.js';
import { skip } from './doctor.js';
import { parseEnv } from './envFile.js';
import { validateSets, type RawSets } from './permissions.js';
import { userConfigPath, userDataDir, type UserFile } from '../lib/userData.js';
import { hostStatus } from '../webcore/hostFile.js';
import { loadHostConfig } from '../webcore/config.js';
import { LIMITS, validateLimit, validatePairs } from '../setup/limitsCatalog.js';
import { parseDimMinimums, parseMatchThreshold } from '../matchRubric.js';
import { validateProfile } from '../setup/profile.js';

const pass = (detail: string): CheckResult => ({ status: 'pass', detail });
const warn = (detail: string, fix?: string): CheckResult => ({ status: 'warn', detail, fix });
const fail = (detail: string, fix?: string): CheckResult => ({ status: 'fail', detail, fix });

// Read by Number(process.env.KEY ?? default): an empty value becomes 0 and a comment NaN.
const DIRECT_READERS = new Set([
  'SEND_LIMIT_PER_RUN',
  'MAX_APPLIES_PER_DAY',
  'MAX_LINKEDIN_SEARCHES_PER_DAY',
  'HUNTER_MONTHLY_CAP',
]);

function readText(ctx: DoctorContext, path: string): string | null {
  try {
    return ctx.fs.exists(path) ? ctx.fs.read(path) : null;
  } catch {
    return null;
  }
}

function readJson(ctx: DoctorContext, path: string): { ok: true; value: unknown } | { ok: false; missing: boolean } {
  const text = readText(ctx, path);
  if (text === null) return { ok: false, missing: true };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, missing: false };
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function dotEnv(ctx: DoctorContext): Record<string, string> {
  const t = readText(ctx, join(ctx.root, '.env'));
  return t === null ? {} : parseEnv(t);
}

export function dbFile(ctx: DoctorContext): string {
  const v = { ...dotEnv(ctx), ...ctx.env }.JOBAPPLIER_DB;
  const p = v && v.trim() ? v.trim() : 'data.sqlite'; // mirrors src/dbPath.ts
  return isAbsolute(p) ? p : join(ctx.root, p);
}

/**
 * Field paths (never values) that break the user-data/profile.json shape.
 * Delegates to src/setup/profile.ts validateProfile, the single source of truth.
 */
export function profileProblems(p: unknown): string[] {
  return validateProfile(p);
}

// The database file and its -wal / -shm sidecars that exist and are readable by group or others.
// Only modes are looked at; the files are never opened.
export function looseDbFiles(ctx: DoctorContext): string[] {
  const file = dbFile(ctx);
  const out: string[] = [];
  for (const f of [file, `${file}-wal`, `${file}-shm`]) {
    if (!ctx.fs.exists(f)) continue;
    const mode = ctx.fs.mode(f);
    if (mode === null || (mode & 0o077) !== 0) out.push(f);
  }
  return out;
}

const SERVED = ['user-data', 'docs', 'renderer', 'reports', 'public'];

export const setupToolingChecks: Check[] = [
  {
    id: 'node-version',
    title: 'Node.js 20 or newer',
    async run(ctx) {
      const r = await ctx.run('node', ['-v']);
      const m = /^v(\d+)\./.exec(r.stdout.trim());
      if (r.code !== 0 || !m) return fail('could not read the Node version', 'install Node.js 20 or newer');
      return Number(m[1]) >= 20
        ? pass(`node ${r.stdout.trim()}`)
        : fail(`node ${r.stdout.trim()} is older than 20`, 'install Node.js 20 or newer');
    },
  },
  {
    id: 'claude-cli',
    title: 'Claude Code CLI installed',
    async run(ctx) {
      const r = await ctx.run('claude', ['--version']);
      return r.code === 0
        ? pass(r.stdout.trim().split('\n')[0] || 'installed')
        : fail('claude CLI not found', 'install Claude Code, then run claude once');
    },
  },
  {
    id: 'claude-login',
    title: 'Claude Code logged in',
    async run(ctx) {
      // `claude auth status` exists (listed by `claude auth --help`); only the exit code is used,
      // its output may contain account details and is never shown.
      const r = await ctx.run('claude', ['auth', 'status']);
      return r.code === 0
        ? pass('logged in')
        : fail('not logged in (or claude not installed)', 'run: claude auth login');
    },
  },
  {
    id: 'chrome',
    title: 'Google Chrome present',
    async run(ctx) {
      if (ctx.fs.exists('/Applications/Google Chrome.app')) return pass('Google Chrome found');
      const r = await ctx.run('google-chrome', ['--version']);
      if (r.code === 0) return pass('Google Chrome found');
      return warn('Google Chrome not found; every browser tool and the resume PDF render need it', 'install Google Chrome');
    },
  },
  {
    id: 'browser-binaries',
    title: 'browser automation package (patchright)',
    async run(ctx) {
      // Every browser runs on the installed Google Chrome (the `chrome` check above); no browser download is needed.
      const missing = ['patchright'].filter((p) => !ctx.fs.exists(join(ctx.root, 'node_modules', p)));
      if (missing.length) return fail(`missing packages: ${missing.join(', ')}`, 'npm ci');
      return pass('patchright installed; browsers run on the installed Google Chrome');
    },
  },
  {
    id: 'sqlite-file',
    title: 'SQLite database file is private',
    async run(ctx) {
      const file = dbFile(ctx);
      const rel = relative(ctx.root, file);
      const top = rel.startsWith('..') ? '' : rel.split(/[\\/]/)[0];
      if (SERVED.includes(top)) {
        return fail('database file is inside a served or shared directory', 'set JOBAPPLIER_DB to a path outside user-data/, docs/ and renderer/');
      }
      if (!ctx.fs.exists(file)) return warn('database file not created yet', 'it is created on first run');
      const mode = ctx.fs.mode(file);
      if (mode === null) return fail('database file mode could not be read', 'chmod 600 on the database file');
      if ((mode & 0o077) !== 0) {
        return fail(`database file mode is ${(mode & 0o777).toString(8)}, expected 600`, 'chmod 600 data.sqlite');
      }
      for (const suffix of ['-wal', '-shm']) {
        const side = `${file}${suffix}`;
        if (!ctx.fs.exists(side)) continue;
        const m = ctx.fs.mode(side);
        if (m === null || (m & 0o077) !== 0) {
          return fail(
            `database ${suffix.slice(1)} file mode is ${m === null ? 'unreadable' : (m & 0o777).toString(8)}, expected 600`,
            `chmod 600 data.sqlite${suffix}`,
          );
        }
      }
      return pass('exists, mode 600');
    },
  },
  {
    id: 'sqlite-migrations',
    title: 'SQLite tables migrated',
    async run(ctx) {
      const file = dbFile(ctx);
      if (!ctx.sqliteTables || !ctx.fs.exists(file)) return skip('no database to inspect yet');
      const tables = ctx.sqliteTables(file);
      if (tables === null) return skip('database could not be opened read-only');
      const want = ['jobs', 'outreach_queue', 'daily_counters', 'rate_events'];
      const missing = want.filter((t) => !tables.includes(t));
      return missing.length
        ? fail(`missing tables: ${missing.join(', ')}`, 'run npm run status -- json once, or start any db tool, to migrate')
        : pass('expected tables present');
    },
  },
  {
    id: 'env-limits',
    title: 'limits in .env are valid',
    async run(ctx) {
      const env: Record<string, string> = { ...dotEnv(ctx) };
      for (const [k, v] of Object.entries(ctx.env)) if (v !== undefined) env[k] = v; // process env wins, as at runtime
      const bad: string[] = [];
      for (const spec of LIMITS) {
        const raw = env[spec.key];
        if (raw === undefined) continue;
        if (raw.trim() === '' && !DIRECT_READERS.has(spec.key)) continue; // loader falls back to default
        if (validateLimit(spec, raw) !== null) {
          bad.push(`${spec.key} (expected ${spec.min}..${spec.max}${typeof spec.default === 'string' ? ' per value' : ''})`);
        }
      }
      const pairs = validatePairs(Object.fromEntries(Object.entries(env).filter(([, v]) => /^\s*\d+\s*$/.test(v))));
      if (bad.length || pairs.length) {
        return fail([...bad.map((b) => `invalid ${b}`), ...pairs].join('; '), 'fix the value(s) in .env or run npm run setup -- --step limits');
      }
      return pass('all set limits are inside their ranges');
    },
  },
  {
    id: 'match-dim-minimums',
    title: 'MATCH_DIM_MINIMUMS is valid',
    async run(ctx) {
      const env: Record<string, string> = { ...dotEnv(ctx) };
      for (const [k, v] of Object.entries(ctx.env)) if (v !== undefined) env[k] = v; // process env wins, as at runtime
      const bad = parseDimMinimums(env.MATCH_DIM_MINIMUMS).invalid;
      return bad
        ? warn(`MATCH_DIM_MINIMUMS is invalid (${bad}); the defaults are used`, 'fix the value in .env (key=number list, numbers 0 to 20) or leave it blank')
        : pass(env.MATCH_DIM_MINIMUMS?.trim() ? 'valid' : 'default minimums');
    },
  },
  {
    id: 'match-threshold-scale',
    title: 'MATCH_THRESHOLD is on the 1 to 5 scale',
    async run(ctx) {
      const env: Record<string, string> = { ...dotEnv(ctx) };
      for (const [k, v] of Object.entries(ctx.env)) if (v !== undefined) env[k] = v; // process env wins, as at runtime
      const r = parseMatchThreshold(env.MATCH_THRESHOLD);
      if (r.invalid) return warn('MATCH_THRESHOLD is not a number from 1 to 5; the default 4.0 is used','write a number from 1 to 5 in .env, for example MATCH_THRESHOLD=4');
      if (r.warning) return warn(r.warning, `write MATCH_THRESHOLD=${r.value.toFixed(1)} in .env`);
      return pass(env.MATCH_THRESHOLD?.trim() ? `${r.value.toFixed(1)} of 5` : 'default 4.0 of 5');
    },
  },
  {
    id: 'env-inline-comments',
    title: 'no inline comments on .env values',
    async run(ctx) {
      const text = readText(ctx, join(ctx.root, '.env'));
      if (text === null) return pass('no .env');
      const keys: string[] = [];
      for (const line of text.split('\n')) {
        const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=[^"'#]*\s#/.exec(line.trim());
        if (m) keys.push(m[1]);
      }
      return keys.length
        ? warn(`inline comments on: ${keys.join(', ')} (loaders read the comment as part of the value)`, 'npm run setup -- --step limits')
        : pass('none');
    },
  },
  {
    id: 'config-files',
    title: 'config/*.json files are well formed',
    async run(ctx) {
      const problems: string[] = [];
      const checkFile = (name: string, shape: (v: unknown) => boolean, personal = false) => {
        const file = personal
          ? userConfigPath(name as UserFile, ctx.env, ctx.root, (f) => ctx.fs.exists(f))
          : join(ctx.root, 'config', name);
        const r = readJson(ctx, file);
        if (!r.ok) {
          if (!r.missing) problems.push(`${name} is not valid JSON`);
          return;
        }
        if (!shape(r.value)) problems.push(`${name} has the wrong shape`);
      };
      checkFile('target-regions.json', (v) => isObj(v) && Array.isArray(v.home) && Array.isArray(v.targets), true);
      checkFile('portals.json', (v) => isObj(v) && Array.isArray(v.tracked_companies), true);
      checkFile('permission-sets.json', (v) => {
        if (!isObj(v)) return false;
        try {
          validateSets(v as RawSets);
          return true;
        } catch {
          return false;
        }
      });
      for (const name of ['deal-breakers.json', 'replies.json']) {
        checkFile(name, (v) => v !== null && typeof v === 'object');
      }
      checkFile('linkedin-discovery.json', (v) => v !== null && typeof v === 'object', true);
      return problems.length ? fail(problems.join('; '), 'restore the file from git or fix the JSON') : pass('all present config files parse');
    },
  },
  {
    id: 'user-data-private',
    title: 'user-data is private and git-ignored',
    async run(ctx) {
      const dir = userDataDir(ctx.env, ctx.root);
      const problems: string[] = [];
      if (ctx.fs.exists(dir)) {
        const m = ctx.fs.mode(dir);
        if (m !== null && (m & 0o777) !== 0o700) problems.push(`user-data dir mode is ${(m & 0o777).toString(8)}`);
        for (const name of ctx.fs.list?.(dir) ?? []) {
          const fm = ctx.fs.mode(join(dir, name));
          if (fm !== null && (fm & 0o077) !== 0) problems.push(`${name} mode is ${(fm & 0o777).toString(8)}`);
        }
      }
      const gi = (readText(ctx, join(ctx.root, '.gitignore')) ?? '').split('\n').map((l) => l.trim());
      for (const want of ['user-data/', 'secrets/']) {
        if (!gi.some((l) => l === want || l === '/' + want || l === want.slice(0, -1))) {
          problems.push(`.gitignore does not list ${want}`);
        }
      }
      return problems.length
        ? fail(problems.join('; '), 'chmod 700 user-data && chmod 600 user-data/*, and add user-data/ and secrets/ to .gitignore')
        : pass('dir 700, files 600, both folders ignored');
    },
  },
  {
    id: 'fact-gate-present',
    title: 'fact-gate.json present',
    async run(ctx) {
      const f = join(userDataDir(ctx.env, ctx.root), 'fact-gate.json');
      if (!ctx.fs.exists(f)) {
        return warn(
          'user-data/fact-gate.json is missing: the fact gate allow-lists and phrase checks do not run',
          'npm run setup -- --step userdata (or: npm run user-data -- init)',
        );
      }
      return pass('fact-gate.json present');
    },
  },
  {
    id: 'resume-valid',
    title: 'user resume is filled in',
    async run(ctx) {
      const r = readJson(ctx, join(userDataDir(ctx.env, ctx.root), 'resume.json'));
      if (!r.ok) {
        return fail(r.missing ? 'user resume is missing' : 'user resume is not valid JSON', 'npm run setup -- --step resume');
      }
      if (!isObj(r.value)) return fail('user resume has the wrong shape', 'npm run setup -- --step resume');
      const need = ['name', 'jobTitle', 'email', 'phone', 'summary', 'experience', 'education', 'skills'];
      const absent = need.filter((k) => !(k in (r.value as Record<string, unknown>)));
      if (absent.length) return fail(`resume is missing keys: ${absent.join(', ')}`, 'npm run setup -- --step resume');
      const tpl = readJson(ctx, join(ctx.root, 'user-data.example', 'resume.json'));
      const email = String((r.value as Record<string, unknown>).email ?? '');
      const same = tpl.ok && JSON.stringify(tpl.value) === JSON.stringify(r.value);
      if (same || /@example\.com$/i.test(email)) {
        return warn('resume is still the template', 'npm run setup -- --step resume');
      }
      return pass('resume has the expected keys');
    },
  },
  {
    id: 'languages-confirmed',
    title: 'language list confirmed',
    async run(ctx) {
      const r = readJson(ctx, join(userDataDir(ctx.env, ctx.root), 'languages.json'));
      if (!r.ok) return warn(r.missing ? 'languages.json is missing' : 'languages.json is not valid JSON', 'npm run setup -- --step profile');
      if (!isObj(r.value) || r.value.confirmed !== true) {
        return warn('languages are not confirmed, so the language gate only flags', 'review languages.json and set "confirmed": true');
      }
      return pass('confirmed');
    },
  },
  {
    id: 'profile-valid',
    title: 'profile.json is valid',
    async run(ctx) {
      const r = readJson(ctx, join(userDataDir(ctx.env, ctx.root), 'profile.json'));
      if (!r.ok) {
        return r.missing
          ? warn('profile.json is missing', 'npm run setup -- --step profile')
          : fail('profile.json is not valid JSON', 'npm run setup -- --step profile');
      }
      const bad = profileProblems(r.value);
      return bad.length
        ? fail(`invalid fields: ${bad.join(', ')}`, 'npm run setup -- --step profile')
        : pass('profile parses');
    },
  },
  {
    id: 'mcp-config',
    title: '.mcp.json servers point at real files',
    async run(ctx) {
      const r = readJson(ctx, join(ctx.root, '.mcp.json'));
      if (!r.ok) return fail(r.missing ? '.mcp.json is missing' : '.mcp.json is not valid JSON', 'restore .mcp.json from git');
      const servers = isObj(r.value) && isObj(r.value.mcpServers) ? r.value.mcpServers : null;
      if (!servers) return fail('.mcp.json has no mcpServers', 'restore .mcp.json from git');
      const missing: string[] = [];
      for (const [name, def] of Object.entries(servers)) {
        const args = isObj(def) && Array.isArray(def.args) ? def.args : [];
        for (const a of args) {
          if (typeof a === 'string' && /^src\/mcp\/[\w.-]+\.ts$/.test(a) && !ctx.fs.exists(join(ctx.root, a))) {
            missing.push(name);
          }
        }
      }
      return missing.length ? fail(`server file missing for: ${missing.join(', ')}`, 'git checkout src/mcp') : pass(`${Object.keys(servers).length} servers configured`);
    },
  },
  {
    id: 'blocking-hooks',
    title: 'PreToolUse blocking hooks installed',
    async run(ctx) {
      const r = readJson(ctx, join(ctx.root, '.claude', 'settings.json'));
      if (!r.ok) return fail('.claude/settings.json is missing or invalid', 'restore .claude/settings.json from git');
      const pre = isObj(r.value) && isObj(r.value.hooks) ? r.value.hooks.PreToolUse : undefined;
      if (!Array.isArray(pre) || pre.length === 0) {
        return fail('no PreToolUse hooks configured', 'restore .claude/settings.json from git');
      }
      const missing: string[] = [];
      for (const entry of pre) {
        const hooks = isObj(entry) && Array.isArray(entry.hooks) ? entry.hooks : [];
        for (const h of hooks) {
          const cmd = isObj(h) && typeof h.command === 'string' ? h.command : '';
          for (const m of cmd.matchAll(/\.claude\/hooks\/[\w.-]+/g)) {
            if (!ctx.fs.exists(join(ctx.root, m[0]))) missing.push(m[0]);
          }
        }
      }
      return missing.length
        ? fail(`hook script missing: ${[...new Set(missing)].join(', ')}`, 'git checkout .claude/hooks')
        : pass('hooks present and scripts exist');
    },
  },
];

function envValue(ctx: DoctorContext, key: string): string {
  const v = ctx.env[key] ?? dotEnv(ctx)[key];
  return v ? v.trim() : '';
}

function resolvePath(ctx: DoctorContext, key: string, fallback: string): string {
  const v = envValue(ctx, key) || fallback;
  return isAbsolute(v) ? v : join(ctx.root, v);
}

const GMAIL_TOKEN_WARN_DAYS = 6;

const SESSIONS = [
  { label: 'LinkedIn main', file: 'linkedin-main-state.json', cookie: 'li_at', exact: true, cmd: 'npm run linkedin:login' },
  { label: 'Naukri', file: 'naukri-state.json', cookie: 'nauk', exact: false, cmd: 'npm run naukri:login' },
] as const;

const placeholder = (id: string, title: string, detail: string): Check => ({
  id,
  title,
  async run() {
    return skip(detail);
  },
});

export const setupAccountChecks: Check[] = [
  {
    id: 'telegram-api',
    title: 'Telegram bot token works',
    async run(ctx) {
      if (!ctx.fetch) return skip('offline');
      const token = envValue(ctx, 'TELEGRAM_BOT_TOKEN');
      const fix = 'check TELEGRAM_BOT_TOKEN in .env';
      if (!token) return fail('TELEGRAM_BOT_TOKEN is not set', fix);
      try {
        const res = await ctx.fetch(`https://api.telegram.org/bot${token}/getMe`);
        if (!res.ok) return fail(`Telegram answered HTTP ${res.status}`, fix);
        const body = (await res.json()) as { ok?: unknown; result?: { username?: unknown } };
        if (body.ok !== true) return fail('Telegram rejected the token', fix);
        const name = typeof body.result?.username === 'string' ? body.result.username : '';
        return pass(name ? `bot @${name}` : 'bot reachable');
      } catch {
        // The error message can contain the request URL, and so the token: never copied.
        return fail('could not reach Telegram', fix);
      }
    },
  },
  {
    id: 'gmail-oauth',
    title: 'Gmail OAuth files present',
    async run(ctx) {
      const keys = resolvePath(ctx, 'GMAIL_OAUTH_PATH', './secrets/gcp-oauth.keys.json');
      const creds = resolvePath(ctx, 'GMAIL_CREDENTIALS_PATH', './secrets/gmail-credentials.json');
      if (!ctx.fs.exists(keys)) {
        return fail('OAuth client keys file is missing', `put your Google OAuth client JSON there: ${relative(ctx.root, keys) || keys}`);
      }
      const loose: string[] = [];
      for (const f of [keys, creds]) {
        const m = ctx.fs.exists(f) ? ctx.fs.mode(f) : null;
        if (m !== null && (m & 0o077) !== 0) loose.push(`${relative(ctx.root, f) || f}: mode ${(m & 0o777).toString(8)}`);
      }
      if (loose.length) return fail(`Gmail secret file too open (${loose.join('; ')}), expected 600`, 'chmod 600 on the files listed');
      const c = readJson(ctx, creds);
      if (!c.ok || !isObj(c.value) || !('refresh_token' in c.value)) {
        return warn('credentials file is missing or has no refresh token', 'run the auth command for the gmail server');
      }
      // External apps in Testing status: Google expires the refresh token after 7 days.
      const mt = ctx.fs.mtimeMs ? ctx.fs.mtimeMs(creds) : null;
      if (mt !== null) {
        const ageDays = ((ctx.now ? ctx.now() : new Date()).getTime() - mt) / 86400000;
        if (ageDays > GMAIL_TOKEN_WARN_DAYS) {
          return warn(
            `Gmail credentials are ${Math.floor(ageDays)} days old; Google expires tokens of External apps in Testing mode after 7 days`,
            'run the gmail auth again (npm run setup -- --step gmail); see docs/gmail-mcp-setup.md, Testing mode',
          );
        }
      }
      return pass('client keys present, credentials hold a refresh token');
    },
  },
  {
    id: 'sessions',
    title: 'LinkedIn and Naukri sessions captured',
    async run(ctx) {
      const nowSec = (ctx.now ? ctx.now() : new Date()).getTime() / 1000;
      const dir = join(ctx.root, 'secrets');
      const missing: string[] = [];
      const bad: string[] = [];
      const ok: string[] = [];
      for (const s of SESSIONS) {
        const path = join(dir, s.file);
        if (!ctx.fs.exists(path)) {
          missing.push(s.label);
          continue;
        }
        const mode = ctx.fs.mode(path);
        if (mode !== null && (mode & 0o077) !== 0) {
          bad.push(`${s.label}: mode ${(mode & 0o777).toString(8)}, expected 600`);
          continue;
        }
        const r = readJson(ctx, path);
        const cookies = r.ok && isObj(r.value) && Array.isArray(r.value.cookies) ? r.value.cookies.filter(isObj) : [];
        if (cookies.length === 0) {
          bad.push(`${s.label}: no cookies`);
          continue;
        }
        // Only names and expiry are inspected; values are never read into output.
        const auth = cookies.filter((c) => {
          const n = typeof c.name === 'string' ? c.name : '';
          return s.exact ? n === s.cookie : n.includes(s.cookie);
        });
        if (auth.length === 0) {
          bad.push(`${s.label}: no auth cookie (login was not completed)`);
          continue;
        }
        const expired =
          auth.length > 0 && auth.every((c) => typeof c.expires === 'number' && c.expires > 0 && c.expires < nowSec);
        if (expired) {
          bad.push(`${s.label}: session expired`);
          continue;
        }
        ok.push(s.label);
      }
      const fixes = SESSIONS.filter((s) => missing.includes(s.label) || bad.some((b) => b.startsWith(s.label))).map((s) => s.cmd);
      const fix = fixes.length ? fixes.join('; ') : undefined;
      if (bad.length) {
        const rest = missing.length ? `; missing: ${missing.join(', ')}` : '';
        return fail(bad.join('; ') + rest, fix);
      }
      if (missing.length) return warn(`not captured: ${missing.join(', ')}${ok.length ? `; ok: ${ok.join(', ')}` : ''}`, fix);
      return pass(`${ok.join(', ')} look valid`);
    },
  },
  {
    // Wellfound is an optional platform: no session file is a skip (the operator is simply not planned), a file that is
    // there must be private, hold cookies and not be expired. The auth cookie name is unverified (no live login has run).
    id: 'wellfound-session',
    title: 'Wellfound session captured (optional)',
    async run(ctx) {
      const path = join(ctx.root, 'secrets', 'wellfound-state.json');
      const fix = 'npm run wellfound:login';
      if (!ctx.fs.exists(path)) return skip('not captured: Wellfound discovery, inbox and apply stay off', fix);
      const mode = ctx.fs.mode(path);
      if (mode !== null && (mode & 0o077) !== 0) return fail(`Wellfound: mode ${(mode & 0o777).toString(8)}, expected 600`, 'chmod 600 secrets/wellfound-state.json');
      const r = readJson(ctx, path);
      const cookies = r.ok && isObj(r.value) && Array.isArray(r.value.cookies) ? r.value.cookies.filter(isObj) : [];
      if (cookies.length === 0) return fail('Wellfound: no cookies', fix);
      const nowSec = (ctx.now ? ctx.now() : new Date()).getTime() / 1000;
      // Only names and expiry are inspected; values are never read into output.
      const auth = cookies.filter((c) => /^_?(wellfound|angellist)/i.test(typeof c.name === 'string' ? c.name : ''));
      if (auth.length > 0 && auth.every((c) => typeof c.expires === 'number' && c.expires > 0 && c.expires < nowSec)) return fail('Wellfound: session expired', fix);
      return pass('Wellfound session looks valid');
    },
  },
  {
    // Information only: which persistent Chrome profiles exist and whether browser extensions are installed in them (extensions are
    // allowed in general; Default/Extensions entries, extension ids only). `web` is the ONE shared profile of the browser host.
    id: 'browser-profiles',
    title: 'Browser profiles and extensions',
    async run(ctx) {
      const profiles = [
        { label: 'web', dir: join(ctx.root, 'secrets', 'browser-profile') },
        { label: 'linkedin-main', dir: join(ctx.root, 'secrets', 'browser-profile-linkedin-main') },
        { label: 'naukri', dir: join(ctx.root, 'secrets', 'browser-profile-naukri') },
        { label: 'wellfound', dir: join(ctx.root, 'secrets', 'browser-profile-wellfound') },
      ];
      const parts: string[] = [];
      for (const p of profiles) {
        if (!ctx.fs.exists(p.dir)) { parts.push(`${p.label}: no profile yet`); continue; }
        let ids: string[] = [];
        try { ids = (ctx.fs.list?.(join(p.dir, 'Default', 'Extensions')) ?? []).filter((n) => /^[a-p]{32}$/.test(n)); } catch { ids = []; }
        parts.push(`${p.label}: ${ids.length ? `${ids.length} extension${ids.length === 1 ? '' : 's'} (${ids.map((i) => i.slice(0, 8)).join(', ')})` : 'no extensions'}`);
      }
      const any = profiles.some((p) => ctx.fs.exists(p.dir));
      if (!any) return skip('no browser profile yet; npm run browser:open -- --profile <web|linkedin-main|naukri|wellfound> creates one and installs an extension', 'npm run browser:open -- --profile web');
      return pass(parts.join('; '));
    },
  },
  {
    // Information only: the shared browser host (pid, mode, attached clients, tabs; never the endpoint). Read-only: a stale pidfile
    // is reported, `npm run browser:host -- status` (or the next client) removes it.
    id: 'browser-host',
    title: 'Shared browser host',
    async run(ctx) {
      const s = hostStatus(join(ctx.root, 'secrets', 'browser-host.json'));
      if (s.stale) return { status: 'warn', detail: s.line, fix: 'npm run browser:host -- status (removes the stale pidfile)' };
      return pass(s.line);
    },
  },
  {
    // Informational: BROWSER_HOST_HEADED=true makes the shared browser host show a window for agent work (owner debug knob).
    id: 'browser-host-headed',
    title: 'Shared browser host window',
    async run(ctx) {
      const env: Record<string, string> = { ...dotEnv(ctx) };
      for (const [k, v] of Object.entries(ctx.env)) if (v !== undefined) env[k] = v; // process env wins, as at runtime
      if (!loadHostConfig(env).headed) return pass('headless (default)');
      return warn('browser host headed: windows will appear', 'set BROWSER_HOST_HEADED back to false (or remove it), then npm run browser:host -- stop');
    },
  },
  placeholder('mcp-connect', 'MCP servers connect', 'skipped: needs a live launch, run the owner checklist in plan 7B'),
  placeholder('sessions-live', 'sessions log in headless', 'skipped: headless login check is owner-run: npm run linkedin:check and npm run naukri:check'),
  placeholder('dashboard-login', 'dashboard sign-in', 'judged by the doctor per auth mode (plan 8C)'),
  placeholder('backup-configured', 'backup configured', 'skipped until installed (plan 7D)'),
  placeholder('auto-update', 'auto-update configured', 'skipped until installed (plan 7D)'),
  placeholder('last-update', 'last update recent', 'skipped until installed (plan 7D)'),
];

export const setupChecks: Check[] = [...setupToolingChecks, ...setupAccountChecks];
