// tests/window-mcp.test.ts
// Per-window MCP subset: config/window-mcp.json must cover what each window's agents and role file use, and only name
// servers that exist in .mcp.json. A server missing from a window would make its tool calls fail at run time.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  loadWindowMcpConfig,
  parseWindowMcpConfig,
  readProjectMcpServers,
  windowMcpServers,
  writeWindowMcpConfig,
} from '../src/platform/windowMcp.js';

const ROOT = resolve(__dirname, '..');
const cfg = loadWindowMcpConfig(ROOT);
const projectServers = Object.keys(readProjectMcpServers(ROOT));

function serversOfAgent(name: string): string[] {
  const text = readFileSync(join(ROOT, '.claude', 'agents', `${name}.md`), 'utf8');
  const tools = /^tools:\s*(.+)$/m.exec(text)?.[1] ?? '';
  const set = new Set<string>();
  for (const m of tools.matchAll(/mcp__([a-z-]+)__/g)) set.add(m[1] as string);
  return [...set];
}

describe('config/window-mcp.json', () => {
  it('names only servers that exist in .mcp.json', () => {
    for (const [w, e] of Object.entries(cfg.windows)) {
      for (const s of e.servers) expect(projectServers, `${w}: ${s}`).toContain(s);
    }
  });

  it('every window server list covers its direct servers and the servers of its agents', () => {
    for (const [w, e] of Object.entries(cfg.windows)) {
      for (const d of e.direct) expect(e.servers, `${w} direct ${d}`).toContain(d);
      for (const a of e.agents) {
        for (const s of serversOfAgent(a)) expect(e.servers, `${w} agent ${a} needs ${s}`).toContain(s);
      }
    }
  });

  it('covers every server named as `server.tool` in the window role file', () => {
    for (const [w, e] of Object.entries(cfg.windows)) {
      const file = join(ROOT, 'config', 'windows', `${w}.md`);
      if (!existsSync(file)) continue;
      const text = readFileSync(file, 'utf8');
      for (const s of projectServers) {
        if (new RegExp(`\\b${s.replace('-', '\\-')}\\.[a-z_]+`).test(text)) expect(e.servers, `${w} role mentions ${s}`).toContain(s);
      }
    }
  });

  it('is smaller than the full set for every listed window', () => {
    for (const [w, e] of Object.entries(cfg.windows)) expect(e.servers.length, w).toBeLessThan(projectServers.length);
  });
});

describe('chat window', () => {
  it('config/window-mcp.json gives chat only db and outreach', () => {
    expect(windowMcpServers(cfg, 'chat')).toEqual(['db', 'outreach']);
  });

  it('ensureChatWindow writes the chat subset before it starts the window, and claude-session.sh reads it', async () => {
    const r = mkdtempSync(join(tmpdir(), 'chatmcp-'));
    mkdirSync(join(r, 'config'));
    mkdirSync(join(r, '.jobber'));
    writeFileSync(join(r, 'config', 'window-mcp.json'), JSON.stringify({ windows: { chat: { servers: ['db'] } } }));
    writeFileSync(join(r, '.mcp.json'), JSON.stringify({ mcpServers: { db: { command: 'x' }, gmail: { command: 'y' } } }));
    const run = async (_c: string, args: string[]) => ({ stdout: args[0] === 'list-windows' ? '' : '', code: 0 });
    const { ensureChatWindow } = await import('../src/telegram/chatwin/ensure.js');
    expect(await ensureChatWindow(run, { session: 'Jobber' }, {}, r)).toBe('started');
    expect(JSON.parse(readFileSync(join(r, '.jobber', 'window-mcp', 'chat.json'), 'utf8'))).toEqual({ mcpServers: { db: { command: 'x' } } });
    const sh = readFileSync(join(ROOT, 'scripts', 'claude-session.sh'), 'utf8');
    expect(sh).toContain('.jobber/window-mcp/chat.json');
    expect(sh).toMatch(/--mcp-config "\$MCP_CONFIG" --strict-mcp-config/);
  });

  it('a broken config does not stop the chat window: the stale subset is removed (full .mcp.json is used)', async () => {
    const r = mkdtempSync(join(tmpdir(), 'chatmcp2-'));
    mkdirSync(join(r, '.jobber', 'window-mcp'), { recursive: true });
    writeFileSync(join(r, '.jobber', 'window-mcp', 'chat.json'), '{}');
    const run = async () => ({ stdout: '', code: 0 });
    const { ensureChatWindow } = await import('../src/telegram/chatwin/ensure.js');
    await ensureChatWindow(run, { session: 'Jobber' }, {}, r); // no config/window-mcp.json here
    expect(existsSync(join(r, '.jobber', 'window-mcp', 'chat.json'))).toBe(false);
  });
});

describe('writeWindowMcpConfig', () => {
  function tmpRoot(windows: object): string {
    const r = mkdtempSync(join(tmpdir(), 'wmcp-'));
    mkdirSync(join(r, 'config'));
    writeFileSync(join(r, 'config', 'window-mcp.json'), JSON.stringify({ windows }));
    writeFileSync(join(r, '.mcp.json'), JSON.stringify({ mcpServers: { a: { command: 'x' }, b: { command: 'y' } } }));
    return r;
  }

  it('writes only the listed servers', () => {
    const r = tmpRoot({ mail: { servers: ['a'] } });
    const f = writeWindowMcpConfig(r, 'mail');
    expect(f).not.toBeNull();
    expect(JSON.parse(readFileSync(f as string, 'utf8'))).toEqual({ mcpServers: { a: { command: 'x' } } });
  });

  it('returns null and removes a stale file for an unlisted window', () => {
    const r = tmpRoot({ mail: { servers: ['a'] } });
    mkdirSync(join(r, '.jobber', 'window-mcp'), { recursive: true });
    writeFileSync(join(r, '.jobber', 'window-mcp', 'chat.json'), '{}');
    expect(writeWindowMcpConfig(r, 'chat')).toBeNull();
    expect(existsSync(join(r, '.jobber', 'window-mcp', 'chat.json'))).toBe(false);
  });

  it('refuses a server that is not in .mcp.json', () => {
    const r = tmpRoot({ mail: { servers: ['nope'] } });
    expect(() => writeWindowMcpConfig(r, 'mail')).toThrow(/not in \.mcp\.json/);
  });

  it('rejects a bad config', () => {
    expect(() => parseWindowMcpConfig('{')).toThrow();
    expect(() => parseWindowMcpConfig('{"windows":{"m":{"servers":"db"}}}')).toThrow(/list of names/);
  });

  it('an empty list is allowed (fixer)', () => {
    const r = tmpRoot({ fixer: { servers: [] } });
    const f = writeWindowMcpConfig(r, 'fixer') as string;
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ mcpServers: {} });
    expect(windowMcpServers(loadWindowMcpConfig(r), 'fixer')).toEqual([]);
  });
});
