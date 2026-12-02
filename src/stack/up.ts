// src/stack/up.ts
// `up`: preflight (kill switch, doctor), mode banner, ordered idempotent start of the whole stack.
// It never resumes a stop, never writes a mode flag, never touches halts or permission sets.
import { isAbsolute, join } from 'node:path';
import { authDbPathFromEnv, resolveAuthMode } from '../web/env.js';
import type { CheckOutcome } from '../platform/doctor.js';
import { parseEnv } from '../platform/envFile.js';
import { ensureManagerWindow, loadManagerConfig, restartWindowWithMemory, sessionName, startWindowWithMemory, typeStartup } from '../platform/manager.js';
import { assertName, hasSession, listWindows, newWindow, type Run } from '../platform/tmux.js';
import { stopActive } from '../../scripts/killSwitch.js';
import { ensureChatWindow } from '../telegram/chatwin/ensure.js';
import { DEFAULT_LABEL, SERVICE_NAME } from '../scheduler/units.js';
import { skippedForRoot, type SkippableId } from '../setup/skips.js';
import { nodeAtomicFs, type AtomicFs } from '../settings/atomic.js';
import { clearForScopes } from '../settings/pendingRestart.js';
import type { RestartScope } from '../settings/types.js';
import { recycleStaleRoleWindow } from './staleRole.js';
import { currentMode, fileFlags, shellDivergence } from './mode.js';
import { staleKeys } from './stale.js';
import { attentionLines, formatCompact, type UpSummary } from './summary.js';
import { cleanEnvArgv, DEFAULT_STACK_SESSION, BRIDGE_CMD, SCHEDULER_CMD, WEB_CMD, type UpPlan } from './plan.js';

export { currentMode } from './mode.js';
export type { UpPlan } from './plan.js';

export interface StackFs {
  exists(path: string): boolean;
  read(path: string): string;
}

export interface StackDeps {
  root: string;
  env: NodeJS.ProcessEnv;
  run: Run;
  fs: StackFs;
  now: () => Date;
  doctor(): Promise<CheckOutcome[]>;
  say(l: string): void;
  sleep(ms: number): Promise<void>;
  // Loopback GET; a 200 or 401 status counts as up.
  probe(url: string): Promise<boolean>;
  // Offline read of whether the dashboard auth db holds an access token; null when unreadable. Optional.
  authTokenSet?(path: string): boolean | null;
  // Optional: makes a fresh dashboard sign-in URL (token mode, terminal only); null when there is none. `up` then prints ONE dashboard line.
  dashboardLogin?(): Promise<string | null>;
  // Optional fs for the pending-restart list (tests); the real one is used when absent.
  pendingFs?: AtomicFs;
}

/**
 * Scopes a successful start covers: `dashboard` when the web window was started, `scheduler` when the
 * scheduler window was started, `stack` only when both were started. `mcp` is never cleared here: it
 * needs a full Claude Code restart that `up` cannot do. Components already running are not restarted.
 */
export function scopesCovered(startedOk: readonly string[]): RestartScope[] {
  const out: RestartScope[] = [];
  const web = startedOk.includes('web');
  const sched = startedOk.includes('scheduler');
  if (web) out.push('dashboard');
  if (sched) out.push('scheduler');
  if (web && sched) out.push('stack');
  return out;
}

const PROBE_SECONDS = 20;

function readFileEnv(deps: StackDeps): Record<string, string> {
  const f = join(deps.root, '.env');
  try {
    if (deps.fs.exists(f)) return parseEnv(deps.fs.read(f));
  } catch {
    // unreadable: treated as empty
  }
  return {};
}

export function mergedEnv(deps: StackDeps): NodeJS.ProcessEnv {
  return { ...readFileEnv(deps), ...deps.env };
}

export function stackSession(env: NodeJS.ProcessEnv): string {
  const s = (env.STACK_TMUX_SESSION ?? '').trim() || DEFAULT_STACK_SESSION;
  assertName(s);
  return s;
}

export async function unitLoaded(run: Run): Promise<string | null> {
  const l = await run('launchctl', ['list']);
  if (l.code === 0 && l.stdout.includes(DEFAULT_LABEL)) return `launchd unit ${DEFAULT_LABEL}`;
  const s = await run('systemctl', ['--user', 'is-active', SERVICE_NAME]);
  if (s.code === 0 && s.stdout.trim() === 'active') return `systemd unit ${SERVICE_NAME}`;
  return null;
}

export async function windowNames(run: Run, session: string): Promise<Set<string>> {
  return new Set((await listWindows(run, session)).map((w) => w.name));
}

function webUrl(env: NodeJS.ProcessEnv): string {
  const raw = (env.WEB_PORT ?? '').trim();
  const port = /^\d+$/.test(raw) && Number(raw) >= 1024 && Number(raw) <= 65535 ? Number(raw) : 8787;
  return `http://127.0.0.1:${port}`;
}

/** Auth mode (default per plan 8C) and, in token mode with no token stored, the command that sets one. */
export function dashboardAuthLines(deps: StackDeps, env: NodeJS.ProcessEnv): string[] {
  const m = resolveAuthMode(env);
  if ('error' in m) return ['dashboard auth mode: invalid (WEB_AUTH_MODE must be token, google_desktop or oidc)'];
  const lines = [`dashboard auth mode: ${m.mode}${m.implicit ? ' (implicit, set WEB_AUTH_MODE=oidc)' : ''}`];
  if (m.mode === 'token') {
    const rel = authDbPathFromEnv(env);
    const p = isAbsolute(rel) ? rel : join(deps.root, rel);
    let set: boolean | null = null;
    try {
      if (!deps.fs.exists(p)) set = false;
      else if (deps.authTokenSet) set = deps.authTokenSet(p);
    } catch {
      set = null;
    }
    if (set === false) lines.push('dashboard token: not set, run npm run dashboard -- token');
  }
  return lines;
}

function lastVerify(deps: StackDeps): string {
  const f = join(deps.root, '.jobber', 'verify.json');
  try {
    if (!deps.fs.exists(f)) return 'dry-run: no result yet (npm run dry-run)';
    const v = JSON.parse(deps.fs.read(f)) as Record<string, unknown>;
    const n = (k: string): number => (typeof v[k] === 'number' ? (v[k] as number) : 0);
    return `dry-run: last ${String(v.at ?? 'unknown time')} passed ${n('passed')} failed ${n('failed')} skipped ${n('skipped')}`;
  } catch {
    return 'dry-run: result file unreadable';
  }
}

export async function planUp(deps: StackDeps): Promise<UpPlan> {
  const env = mergedEnv(deps);
  const session = stackSession(env);
  const names = await windowNames(deps.run, session);
  const running: Record<string, boolean> = { scheduler: names.has('scheduler'), web: names.has('web') };
  const notes: string[] = [];
  const wouldStart: string[] = [];
  const unit = await unitLoaded(deps.run);
  if (env.SCHEDULER_ENABLED === 'false') notes.push('scheduler disabled (SCHEDULER_ENABLED=false)');
  else if (unit) notes.push(`scheduler runs as a ${unit}`);
  else if (!running.scheduler) wouldStart.push('scheduler');
  if (!running.web) wouldStart.push('web');
  return { session, running, wouldStart, notes };
}

function table(rows: Array<[string, string, string]>): string[] {
  const w = [0, 0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => `  ${r[0].padEnd(w[0])}  ${r[1].padEnd(w[1])}  ${r[2]}`);
}

async function startStackWindow(
  deps: StackDeps, session: string, name: string, argv: string[],
): Promise<void> {
  if (await hasSession(deps.run, session)) {
    await newWindow(deps.run, session, name, argv, deps.root);
    return;
  }
  const r = await deps.run('tmux', ['new-session', '-d', '-s', session, '-n', name, '-c', deps.root, '--', ...argv]);
  if (r.code !== 0) throw new Error(`failed to create tmux session ${session}`);
}

interface ModeInfo { line: string; attention: boolean; warnings: string[] }

// `compact` (the CLI default) prints only what needs the owner: one status line, the problems, the dashboard URL and
// the MODE line when it needs attention. Routine lines stay for `--verbose` (compact false) and `npm run doctor`.
async function inner(deps: StackDeps, env: NodeJS.ProcessEnv, status: boolean, compact: boolean, mode: ModeInfo): Promise<number> {
  const say = compact ? (_l: string): void => {} : deps.say;
  const problems: string[] = [];
  const session = stackSession(env);
  const rows: Array<[string, string, string]> = [];
  const warnings: string[] = [];
  const started: string[] = [];
  let settle = false; // a window was started or restarted: let claude come up before the doctor runs again
  let outcomes: CheckOutcome[] = [];
  let startFailed = false; // a bridge, scheduler or web start error, or a window that exited at once
  const kill = stopActive(deps.root, env);
  // One definition of skipped (src/setup/skips.ts): recorded as skipped and still unconfigured.
  const skipped: SkippableId[] = skippedForRoot({ root: deps.root, env, fs: deps.fs });
  const noTelegram = skipped.includes('telegram');
  const noDashboard = skipped.includes('dashboard');
  let cfg;
  try {
    cfg = loadManagerConfig(deps.fs.read(join(deps.root, 'config', 'manager-windows.json')));
  } catch (e) {
    warnings.push(`manager config unreadable: ${(e as Error).message}`);
  }

  if (!status) {
    if (kill.stopped) {
      deps.say('kill switch is on: `npm run jobber:control -- resume` when you are sure');
      return 4;
    }
    outcomes = await deps.doctor();
    const fails = outcomes.filter((o) => o.result.status === 'fail');
    for (const o of outcomes.filter((x) => x.result.status === 'warn')) say(`warn ${o.id}: ${o.result.detail}`);
    if (fails.length > 0) {
      deps.say('doctor has failures, nothing was started:');
      for (const o of fails) deps.say(`  fail ${o.id}: ${o.result.detail}${o.result.fix ? ` (fix: ${o.result.fix})` : ''}`);
      return 1;
    }

    // Bridge.
    if (noTelegram) {
      say('bridge: skipped (setup)');
    } else if ((env.TELEGRAM_BOT_TOKEN ?? '') === '') {
      say('bridge: skipped (TELEGRAM_BOT_TOKEN not set)');
    } else {
      // The grammY bridge (src/telegram/bridge.ts) runs in window `bridge` of the stack session, like scheduler and web.
      if ((await windowNames(deps.run, session)).has('bridge')) say('bridge: already running');
      else {
        try {
          await startStackWindow(deps, session, 'bridge', cleanEnvArgv(env, BRIDGE_CMD));
          started.push('bridge');
          say('bridge: started (window bridge)');
        } catch (e) {
          warnings.push(`bridge: ${(e as Error).message}`);
          startFailed = true;
        }
      }
    }

    // Manager windows.
    if (cfg && !noTelegram) {
      const csession = sessionName(cfg, env);
      if (!(await hasSession(deps.run, csession))) {
        const r = await deps.run('tmux', ['new-session', '-d', '-s', csession, '-c', deps.root]);
        if (r.code !== 0) warnings.push(`could not create tmux session ${csession}`);
      }
      for (const name of Object.keys(cfg.windows)) {
        // An on-demand window (apply, sources, boards, fixer) is not started here: the scheduler starts it when an item is due and stops it when idle.
        if (cfg.windows[name].on_demand === true) {
          say(`window ${name}: on demand (the scheduler starts it when an item is due)`);
          continue;
        }
        try {
          // An idle worker window that runs with an old role (started before the role prompt, or the role file changed) is restarted
          // first; a busy one is left alone and reported.
          if (cfg.windows[name].kind === 'worker') {
            const r = await recycleStaleRoleWindow(deps.run, cfg, env, name, {
              root: deps.root, killed: () => stopActive(deps.root, env).stopped, startup: { sleep: deps.sleep },
            });
            if (r.status === 'restarted') say(`window ${name}: restarted for a new role prompt, startup line ${r.startup}`);
            else if (r.reason === 'busy' || r.reason === 'active') say(`window ${name}: old role prompt, busy now; run npm run up again when idle`);
          }
          // A worker window also gets its startup line (reads the handoff file and its role file).
          const s = await startWindowWithMemory(deps.run, cfg, env, name, deps.root, { sleep: deps.sleep });
          say(`window ${name}: ${s.state}${s.startup === 'skipped' ? '' : `, startup line ${s.startup}`}`);
          if (s.state === 'started') settle = true;
          else {
            // A window that was already running keeps the env it started with. Restart it when its recorded start values differ from
            // .env now and it is idle (a busy one is refused by the dispatcher lock and stays listed by the doctor below).
            const stale = staleKeys(deps.root, deps.fs, name, env);
            if (stale.length > 0) {
              try {
                const r = await restartWindowWithMemory(deps.run, cfg, env, name, deps.root, { sleep: deps.sleep });
                say(`window ${name}: restarted (old values of ${stale.join(', ')}), startup line ${r.startup}`);
                settle = true;
              } catch (e) {
                say(`window ${name}: not restarted (${(e as Error).message})`);
              }
            }
          }
          if (s.startup === 'not_ready') warnings.push(`window ${name}: claude was not ready, startup line not typed; tell it to read .jobber/handoff.md by hand`);
        } catch (e) {
          warnings.push(`window ${name}: ${(e as Error).message}`);
        }
      }
      try {
        const m = await ensureManagerWindow(deps.run, cfg, env, deps.root);
        // The manager reads the handoff file on every start: its startup line is typed once, when this call started it.
        const mStartup = m === 'started' ? await typeStartup(deps.run, cfg, env, 'manager', deps.root, { sleep: deps.sleep }) : 'skipped';
        say(`window manager: ${m}${mStartup === 'skipped' ? '' : `, startup line ${mStartup}`}`);
      } catch (e) {
        warnings.push(`window manager: ${(e as Error).message}`);
      }
      try {
        say(`window chat: ${await ensureChatWindow(deps.run, cfg, env, deps.root)}`);
      } catch (e) {
        warnings.push(`window chat: ${(e as Error).message}`);
      }
    }

    // Scheduler.
    const names = await windowNames(deps.run, session);
    const unit = await unitLoaded(deps.run);
    if (env.SCHEDULER_ENABLED === 'false') say('scheduler: skipped (SCHEDULER_ENABLED=false)');
    else if (unit) say(`scheduler: skipped (${unit} is loaded)`);
    else if (names.has('scheduler')) say('scheduler: already running');
    else {
      try {
        await startStackWindow(deps, session, 'scheduler', cleanEnvArgv(env, SCHEDULER_CMD));
        started.push('scheduler');
        say('scheduler: started');
      } catch (e) {
        warnings.push(`scheduler: ${(e as Error).message}`);
        startFailed = true;
      }
    }

    // Dashboard.
    const url = webUrl(env);
    const names2 = await windowNames(deps.run, session);
    if (noDashboard) say('web: skipped (setup)');
    else if (names2.has('web')) say('web: already running');
    else {
      try {
        await startStackWindow(deps, session, 'web', cleanEnvArgv(env, WEB_CMD));
        started.push('web');
        say('web: started');
        let up = false;
        for (let i = 0; i < PROBE_SECONDS && !up; i++) {
          up = await deps.probe(`${url}/api/auth/mode`);
          if (!up) await deps.sleep(1000);
        }
        if (!up) warnings.push(`web: no answer within ${PROBE_SECONDS}s; read it with: tmux attach -t ${session}`);
      } catch (e) {
        warnings.push(`web: ${(e as Error).message}`);
        startFailed = true;
      }
    }
  } else if (kill.stopped) {
    deps.say(`kill switch is ON (${kill.reason}); \`up\` would refuse`);
  }

  // Final table. Re-check the windows we just started: one that exited at once is not running.
  const stackNames = await windowNames(deps.run, session);
  if (!status) {
    // The first doctor run happened BEFORE anything was started, so it still reports components that `up` has just started. Run it
    // again now (after a short wait for the claude panes) and list only the problems that still exist.
    if (started.length > 0 || settle) await deps.sleep(1500);
    try {
      outcomes = await deps.doctor();
    } catch { /* keep the first result */ }
    problems.push(...attentionLines(outcomes));
    for (const n of started) {
      if (!stackNames.has(n)) {
        warnings.push(`window ${n} exited immediately`);
        startFailed = true;
      }
    }
    // Pending-restart list: clear what this start covered. Never touches modes, flags or halts.
    if (!startFailed) {
      try {
        const cleared = clearForScopes({ root: deps.root, fs: deps.pendingFs ?? nodeAtomicFs, now: deps.now }, scopesCovered(started));
        if (cleared.length > 0) say(`pending restart cleared: ${cleared.length} setting${cleared.length === 1 ? '' : 's'}`);
      } catch (e) {
        warnings.push(`pending restart list not updated: ${(e as Error).message}`);
      }
    }
  }
  const unitNow = await unitLoaded(deps.run);
  const csess = cfg ? sessionName(cfg, env) : session;
  const cNames = await windowNames(deps.run, csess);
  const telegramFix = 'npm run setup -- --step telegram';
  if (noTelegram) {
    rows.push(['bridge', 'skipped (setup)', telegramFix]);
    rows.push(['windows', 'skipped (setup)', telegramFix]);
  } else {
    rows.push(['bridge', stackNames.has('bridge') ? 'running' : 'not running', `tmux attach -t ${session}`]);
    for (const n of [...Object.keys(cfg?.windows ?? {}), 'manager', 'chat']) {
      const onDemand = cfg?.windows[n]?.on_demand === true; // not started by design: the scheduler starts it when an item is due
      rows.push([n, cNames.has(n) ? 'running' : onDemand ? 'on demand' : 'not running', `tmux attach -t ${csess}`]);
    }
  }
  const sched = env.SCHEDULER_ENABLED === 'false' ? 'disabled' : unitNow ? 'unit loaded' : stackNames.has('scheduler') ? 'running' : 'not running';
  rows.push(['scheduler', sched, `tmux attach -t ${session}`]);
  if (noDashboard) {
    rows.push(['web', 'skipped (setup)', 'npm run setup -- --step dashboard']);
  } else {
    let webState = stackNames.has('web') ? 'running' : 'not running';
    if (status && stackNames.has('web')) webState = (await deps.probe(`${webUrl(env)}/api/auth/mode`)) ? 'running' : 'window up, no answer';
    rows.push(['web', webState, `tmux attach -t ${session}`]);
  }
  // ONE dashboard line: the sign-in URL with its token when a fresh one was made (shown once), else the plain URL.
  let dashShown: string | null = noDashboard ? null : webUrl(env);
  if (!status && !startFailed && !noDashboard && deps.dashboardLogin) {
    try {
      const login = await deps.dashboardLogin();
      if (login) dashShown = `${login}  (sign-in link, shown once)`;
    } catch (e) {
      warnings.push(`dashboard sign-in URL not created: ${e instanceof Error ? e.message : 'error'}`);
    }
  }
  say('components:');
  for (const l of table(rows)) say(l);
  for (const w of warnings) say(`warning: ${w}`);
  if (dashShown) {
    say(`dashboard: ${dashShown}`);
    for (const l of dashboardAuthLines(deps, env)) say(l);
  }
  if (compact) {
    const authLines = noDashboard ? [] : dashboardAuthLines(deps, env);
    const bridgeDown = !noTelegram && (env.TELEGRAM_BOT_TOKEN ?? '') !== '' && !stackNames.has('bridge');
    const summary: UpSummary = {
      // A skipped (setup) or disabled component is the owner's choice, not a problem.
      components: rows.map(([name, state]) => ({ name, ok: !/^not running|no answer/.test(state), state })),
      dashboardUrl: dashShown,
      modeLine: mode.line,
      modeNeedsAttention: mode.attention,
      modeWarnings: mode.warnings,
      problems: [
        ...problems,
        ...warnings,
        // A missing dashboard token is not listed: `npm run up` creates a fresh sign-in URL right after this summary.
        ...authLines.filter((l) => l.includes('invalid')),
        ...(bridgeDown ? ['the Telegram bridge is not running. Fix: npm run up (or npm run setup -- --step telegram)'] : []),
      ],
    };
    for (const l of formatCompact(summary)) deps.say(l);
    return !status && startFailed ? 1 : 0;
  }
  if (noTelegram) say('local-only windows: npx tsx scripts/manager.ts list');
  else say(`windows: tmux attach -t ${csess}   scheduler and web: tmux attach -t ${session}`);
  say(`ticks (run by the scheduler after a wake): auto-update ${env.AUTO_UPDATE === 'true' ? 'on' : 'off'}, backup ${env.BACKUP_ENABLED === 'true' ? 'on' : 'off'}`);
  say(lastVerify(deps));
  if (skipped.length > 0) {
    say(`STACK: skipped by choice: ${skipped.join(', ')}. Re-enable: npm run setup -- --step <id>`);
  }
  say('Stop: npm stop (or npm run down)   Emergency: npm run jobber:control -- stop');
  return !status && startFailed ? 1 : 0;
}

export async function runUp(deps: StackDeps, opts: { status: boolean; compact?: boolean }): Promise<number> {
  const env = mergedEnv(deps);
  const fileEnv = readFileEnv(deps);
  // The children run under `env -i` and read .env themselves: the banner shows what they will use.
  const modeView = currentMode(fileFlags(fileEnv));
  const warns = shellDivergence(fileEnv, deps.env);
  const killLine = `JOBBER_KILL=${env.JOBBER_KILL ?? '(unset)'}`;
  const banner = (): void => {
    for (const l of modeView.lines) deps.say(l);
    deps.say(`  ${killLine}`);
    for (const w of warns) deps.say(w);
  };
  const compact = opts.compact === true;
  const mode: ModeInfo = { line: modeView.lines[0], attention: modeView.mode === 'DRY RUN' || warns.length > 0, warnings: warns };
  if (!compact) banner();
  let code: number;
  try {
    code = await inner(deps, env, opts.status, compact, mode);
  } catch (e) {
    deps.say(`up failed: ${(e as Error).message}`);
    code = 1;
  }
  if (!compact) banner();
  return code;
}
