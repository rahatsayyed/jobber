// src/platform/windowMcp.ts
// Per-window MCP server set. Every claude window used to load all of .mcp.json (12 servers, about 1.5 GB each). This reads
// config/window-mcp.json and writes .jobber/window-mcp/<window>.json with only the servers that window needs, for the
// `--mcp-config` of scripts/claude-window.sh. A window that is not listed keeps the full .mcp.json (safe default).
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertName } from './tmux.js';

export interface WindowMcpEntry {
  agents: string[];
  direct: string[];
  servers: string[];
}

export interface WindowMcpConfig {
  windows: Record<string, WindowMcpEntry>;
}

function strList(v: unknown, what: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x.length === 0)) {
    throw new Error(`config/window-mcp.json: ${what} must be a list of names`);
  }
  return v as string[];
}

export function parseWindowMcpConfig(text: string): WindowMcpConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`config/window-mcp.json is not valid JSON: ${(e as Error).message}`);
  }
  const wins = (raw as { windows?: unknown } | null)?.windows;
  if (typeof wins !== 'object' || wins === null || Array.isArray(wins)) {
    throw new Error('config/window-mcp.json: "windows" must be an object');
  }
  const out: Record<string, WindowMcpEntry> = Object.create(null) as Record<string, WindowMcpEntry>;
  for (const [name, e] of Object.entries(wins)) {
    const o = e as Record<string, unknown>;
    out[name] = {
      agents: strList(o.agents ?? [], `${name}.agents`),
      direct: strList(o.direct ?? [], `${name}.direct`),
      servers: strList(o.servers, `${name}.servers`),
    };
  }
  return { windows: out };
}

export function loadWindowMcpConfig(root: string): WindowMcpConfig {
  return parseWindowMcpConfig(readFileSync(path.join(root, 'config', 'window-mcp.json'), 'utf8'));
}

export function readProjectMcpServers(root: string): Record<string, unknown> {
  const raw = JSON.parse(readFileSync(path.join(root, '.mcp.json'), 'utf8')) as { mcpServers?: Record<string, unknown> };
  if (typeof raw.mcpServers !== 'object' || raw.mcpServers === null) throw new Error('.mcp.json has no mcpServers');
  return raw.mcpServers;
}

/** The server list of a window, or null when the window is not listed (it then keeps the full .mcp.json). */
export function windowMcpServers(cfg: WindowMcpConfig, window: string): string[] | null {
  return Object.hasOwn(cfg.windows, window) ? (cfg.windows[window]?.servers ?? null) : null;
}

/**
 * Writes .jobber/window-mcp/<window>.json for a listed window and returns its path. Returns null for an unlisted window
 * (the caller keeps .mcp.json). Throws when a listed server is not in .mcp.json, so the window does not start with a
 * silently missing server (fail closed).
 */
export function writeWindowMcpConfig(root: string, window: string): string | null {
  assertName(window);
  const cfg = loadWindowMcpConfig(root);
  const want = windowMcpServers(cfg, window);
  if (want === null) {
    rmSync(path.join(root, '.jobber', 'window-mcp', `${window}.json`), { force: true }); // no stale subset from an older config
    return null;
  }
  const all = readProjectMcpServers(root);
  const subset: Record<string, unknown> = {};
  for (const name of want) {
    if (!Object.hasOwn(all, name)) throw new Error(`config/window-mcp.json: window ${window} lists "${name}", which is not in .mcp.json`);
    subset[name] = all[name];
  }
  const dir = path.join(root, '.jobber', 'window-mcp');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${window}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ mcpServers: subset }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return file;
}
