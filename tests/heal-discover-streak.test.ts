// tests/heal-discover-streak.test.ts
// A LinkedIn discovery streak (page has results, 0 cards read, 2+ runs in a row) becomes a heal signature even when its diag file is
// old, and is recorded again at most every STANDING_EVERY_MS. Temp project, nothing live.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { ingestFailures, STANDING_EVERY_MS, STREAK_HEAL_AT } from '../src/heal/detect.js';
import { getLedgerBySignature } from '../src/heal/ledger.js';
import { bumpStreak } from '../src/linkedin/discoverHealth.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'heal-streak-')); mkdirSync(path.join(dir, '.jobber'), { recursive: true }); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const NOW = new Date('2026-12-02T12:00:00Z');
const SIG = 'discover:linkedin:no_cards_parse_drift';

describe('discovery streak detection', () => {
  it('records nothing for a streak below the threshold', () => {
    const db = openDb(path.join(dir, 'd.sqlite'));
    bumpStreak(db, 'search_posts', 'hiring-react', new Date('2026-11-21T06:00:00Z'), 'x.json');
    ingestFailures(db, dir, NOW);
    expect(getLedgerBySignature(db, SIG)).toBeUndefined();
  });

  it('records a streak at the threshold even when it started long ago, and heals it as a live read-only discovery check', () => {
    const db = openDb(path.join(dir, 'd.sqlite'));
    for (let i = 0; i < STREAK_HEAL_AT; i++) bumpStreak(db, 'search_posts', 'hiring-fullstack-gulf', new Date('2026-11-21T07:01:00Z'), 'linkedin-discover-search_posts-x.json');
    ingestFailures(db, dir, NOW);
    const row = getLedgerBySignature(db, SIG);
    expect(row).toBeDefined();
    expect(row?.state).toBe('open');
  });

  it('records the standing condition again only after STANDING_EVERY_MS', () => {
    const db = openDb(path.join(dir, 'd.sqlite'));
    for (let i = 0; i < STREAK_HEAL_AT; i++) bumpStreak(db, 'search_posts', 'hiring-fullstack-gulf', new Date('2026-11-21T07:01:00Z'), null);
    ingestFailures(db, dir, NOW);
    const first = getLedgerBySignature(db, SIG)?.count ?? 0;
    ingestFailures(db, dir, new Date(NOW.getTime() + 60_000));
    expect(getLedgerBySignature(db, SIG)?.count).toBe(first);
    ingestFailures(db, dir, new Date(NOW.getTime() + STANDING_EVERY_MS + 1000));
    expect(getLedgerBySignature(db, SIG)?.count).toBe(first + 1);
  });
});
