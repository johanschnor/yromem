import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore } from '../src/store.js';

process.env.YROMEM_KEY = crypto.randomBytes(32).toString('hex');
const DAY = 86400e3;

function fresh(start = Date.UTC(2026, 0, 1, 12)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-'));
  let t = start;
  const clock = { set: (v) => { t = v; }, add: (d) => { t += d; } };
  return { store: new MemoryStore({ dataDir: dir, now: () => t }), dir, clock, now: () => t };
}

test('stores encrypted: no plaintext on disk', () => {
  const { store, dir } = fresh();
  store.remember({ content: 'Hemmeligt projekt Zebrafisk kører hos Novo', entities: ['Zebrafisk'] });
  store.close();
  const bytes = fs.readFileSync(path.join(dir, 'memory.db')).toString('latin1') +
    (fs.existsSync(path.join(dir, 'memory.db-wal')) ? fs.readFileSync(path.join(dir, 'memory.db-wal')).toString('latin1') : '');
  assert.ok(!/zebrafisk/i.test(bytes));
  assert.ok(!/novo/i.test(bytes));
});

test('recall finds via blind index incl. inflections', () => {
  const { store } = fresh();
  store.remember({ content: 'Johan sælger Cashfloow til danske kunder', entities: ['Cashfloow'] });
  store.remember({ content: 'Elprisen var høj i november', kind: 'event' });
  const r = store.recall({ query: 'kunderne cashfloow' });
  assert.equal(r.hits.length, 1);
  assert.match(r.hits[0].content, /Cashfloow/);
});

test('supersede keeps history; as_of snapshots', () => {
  const { store, clock, now } = fresh();
  const a = store.remember({ content: 'Johan bor i Aarhus', subject: 'user.city' });
  clock.add(100 * DAY);
  const moveDate = now();
  const b = store.remember({ content: 'Johan bor i København', subject: 'user.city', supersedes: [a.id] });
  assert.deepEqual(b.conflicts, []);
  const cur = store.recall({ query: 'bor' });
  assert.equal(cur.hits.length, 1);
  assert.match(cur.hits[0].content, /København/);
  const past = store.recall({ query: 'bor', as_of: moveDate - 10 * DAY });
  assert.equal(past.hits.length, 1);
  assert.match(past.hits[0].content, /Aarhus/);
  const hist = store.recall({ query: 'bor', include_history: true });
  assert.equal(hist.hits.length, 2);
  const tl = store.timeline({});
  assert.deepEqual(tl.entries.map((e) => e.type), ['start', 'superseded', 'start']);
});

test('known_at: transaction-time snapshot', () => {
  const { store, clock, now } = fresh();
  const a = store.remember({ content: 'Pris er 99 kr', subject: 'pris' });
  clock.add(10 * DAY);
  const before = now();
  clock.add(1 * DAY);
  store.invalidate({ id: a.id, mode: 'retracted' });
  assert.equal(store.recall({ query: 'pris', as_of: before }).hits.length, 0, 'retraction applies retroactively');
  assert.equal(store.recall({ query: 'pris', as_of: before, known_at: before }).hits.length, 1, 'but was believed then');
});

test('conflict detection on same subject', () => {
  const { store } = fresh();
  store.remember({ content: 'Arbejder hos A', subject: 'user.employer' });
  const r = store.remember({ content: 'Arbejder hos B', subject: 'user.employer' });
  assert.equal(r.conflicts.length, 1);
});

test('duplicates are not stored twice', () => {
  const { store } = fresh();
  const a = store.remember({ content: 'Kan lide kaffe' });
  const b = store.remember({ content: 'kan  lide KAFFE' });
  assert.equal(b.duplicate, true);
  assert.equal(b.id, a.id);
});

test('consolidation archives originals into a digest', () => {
  const { store, clock } = fresh();
  for (let i = 0; i < 5; i++) { store.remember({ content: `Møde ${i} med Ørsted om PPA`, kind: 'event', entities: ['Ørsted'] }); clock.add(DAY); }
  clock.add(60 * DAY);
  const plan = store.consolidatePlan({});
  assert.equal(plan.total_eligible, 5);
  const ids = plan.groups.flatMap((g) => g.items.map((m) => m.id));
  const c = store.consolidateCommit({ covers: ids, summary: 'Jan 2026: 5 møder med Ørsted om PPA.' });
  const r = store.recall({ query: 'Ørsted' });
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].kind, 'digest');
  assert.equal(store.get([c.id])[0].covered.length, 5);
  assert.equal(store.recall({ query: 'Ørsted', include_archived: true }).hits.length, 6);
});

test('ledger detects tampering', () => {
  const { store, dir } = fresh();
  const a = store.remember({ content: 'Første' });
  store.remember({ content: 'Anden' });
  assert.equal(store.verify().ok, true);
  store.close();
  const db = new DatabaseSync(path.join(dir, 'memory.db'));
  db.prepare('UPDATE memories SET recorded_at = recorded_at - 1000 WHERE id=?').run(a.id);
  db.close();
  const s2 = new MemoryStore({ dataDir: dir });
  const v = s2.verify();
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => p.includes(a.id)));
});

test('purge erases content but keeps chain valid', () => {
  const { store } = fresh();
  const a = store.remember({ content: 'Slet mig' });
  store.purge({ id: a.id });
  assert.equal(store.recall({ query: 'slet' }).hits.length, 0);
  assert.equal(store.verify().ok, true);
});

test('wrong key is refused, never re-created', () => {
  const { store, dir } = fresh();
  store.remember({ content: 'x y z' });
  store.close();
  const good = process.env.YROMEM_KEY;
  process.env.YROMEM_KEY = crypto.randomBytes(32).toString('hex');
  assert.throws(() => new MemoryStore({ dataDir: dir }), /does not match/);
  process.env.YROMEM_KEY = good;
});

test('brief contains state, timeline, last session', () => {
  const { store, clock } = fresh();
  store.remember({ content: 'Foretrækker svar på dansk', kind: 'preference', importance: 5 });
  store.remember({ content: 'Lancerede Offlist', kind: 'event' });
  const b1 = store.brief();
  assert.match(b1, /Current state/);
  assert.match(b1, /Lancerede Offlist/);
  assert.match(b1, /First session/);
  clock.add(2 * DAY);
  assert.match(store.brief(), /Last session: .*2 d ago/);
});
