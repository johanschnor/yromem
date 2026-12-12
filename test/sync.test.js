import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { MemoryStore } from '../src/store.js';
import { Sync, SyncError } from '../src/sync.js';

const KEY = crypto.randomBytes(32).toString('hex');
process.env.YROMEM_KEY = KEY;
const DAY = 86400e3;
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

// Flere "computere" med samme master-nøgle og en fælles sync-mappe.
function cluster(n = 2) {
  const shared = tmp('yromem-sync-');
  let t = Date.UTC(2026, 0, 1, 12);
  const clock = { add: (d) => { t += d; }, now: () => t };
  const nodes = Array.from({ length: n }, () => {
    const store = new MemoryStore({ dataDir: tmp('yromem-dev-'), now: () => t });
    return { store, sync: new Sync(store, shared) };
  });
  return { shared, clock, nodes };
}

function allFiles(dir) {
  return fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f)).filter((f) => fs.statSync(f).isFile());
}

test('memories move between computers; the sync folder holds no plaintext', () => {
  const { shared, nodes: [a, b] } = cluster();
  a.store.remember({ content: 'Projekt Zebrafisk starter hos Novo', subject: 'project.zebrafisk', entities: ['Novo'] });
  const ra = a.sync.run();
  assert.equal(ra.pushed, 1);
  const rb = b.sync.run();
  assert.equal(rb.pulled, 1);
  assert.match(b.store.recall({ query: 'zebrafisk novo' }).hits[0].content, /Zebrafisk/);
  for (const f of allFiles(shared)) assert.ok(!/zebrafisk|novo/i.test(fs.readFileSync(f).toString('latin1')), f);
  assert.equal(b.store.verify().ok, true);
  // Igen: intet nyt, ingen dubletter.
  assert.equal(b.sync.run().pulled, 0);
  assert.equal(a.sync.run().pulled, 0);
  assert.equal(b.store.count(), 1);
});

test('supersede on one computer keeps history on the other', () => {
  const { clock, nodes: [a, b] } = cluster();
  const { id: old } = a.store.remember({ content: 'Prisen er 499 kr/md', subject: 'price', valid_from: '2026-01-01' });
  a.sync.run(); b.sync.run();
  clock.add(30 * DAY);
  b.store.remember({ content: 'Prisen er 699 kr/md', subject: 'price', supersedes: [old] });
  b.sync.run(); a.sync.run();
  assert.match(a.store.recall({ query: 'prisen' }).hits[0].content, /699/);
  assert.match(a.store.recall({ query: 'prisen', as_of: '2026-01-15' }).hits[0].content, /499/);
  assert.equal(a.store.get([old])[0].status, 'superseded');
  assert.equal(a.store.verify().ok, true);
});

test('conflicting closes converge to the earliest on every computer', () => {
  const { clock, nodes: [a, b] } = cluster();
  const { id } = a.store.remember({ content: 'Bor i Aarhus', subject: 'home' });
  a.sync.run(); b.sync.run();
  clock.add(DAY);
  a.store.invalidate({ id, mode: 'ended', reason: 'flyttede' });
  clock.add(DAY);
  b.store.invalidate({ id, mode: 'retracted', reason: 'forkert' });
  a.sync.run(); b.sync.run(); a.sync.run();
  const ma = a.store.get([id])[0], mb = b.store.get([id])[0];
  assert.equal(ma.status, 'ended');
  assert.deepEqual([mb.status, mb.closed_at, mb.valid_to], [ma.status, ma.closed_at, ma.valid_to]);
});

test('purge and consolidation propagate', () => {
  const { clock, nodes: [a, b] } = cluster();
  const ids = ['Møde med Sara', 'Møde med Ole', 'Demo for Novo'].map((c) => a.store.remember({ content: c, kind: 'event' }).id);
  const { id: secret } = a.store.remember({ content: 'Hemmeligt kodeord-hint: blå hest' });
  a.sync.run(); b.sync.run();
  clock.add(60 * DAY);
  b.store.consolidateCommit({ covers: ids, summary: 'Januar: møder med Sara og Ole, demo for Novo.' });
  a.store.purge({ id: secret });
  a.sync.run(); b.sync.run(); a.sync.run();
  for (const n of [a, b]) {
    assert.deepEqual(n.store.get(ids).map((m) => m.status), ['archived', 'archived', 'archived']);
    assert.equal(n.store.get([secret])[0].status, 'purged');
    assert.equal(n.store.recall({ query: 'blå hest' }).hits.length, 0);
    assert.equal(n.store.verify().ok, true);
  }
});

test('changes that arrive before the memory they touch wait and apply later', () => {
  const { shared, nodes: [a, b, c] } = cluster(3);
  const { id } = a.store.remember({ content: 'Abonnement på Figma', subject: 'tools.figma' });
  a.sync.run(); b.sync.run();
  b.store.invalidate({ id, mode: 'ended' });
  b.sync.run();
  const aDir = path.join(shared, 'devices', a.sync.deviceId);
  fs.renameSync(aDir, aDir + '-hidden');
  const r1 = c.sync.run();
  assert.equal(r1.pending, 1);
  fs.renameSync(aDir + '-hidden', aDir);
  const r2 = c.sync.run();
  assert.equal(r2.pending, 0);
  assert.equal(c.store.get([id])[0].status, 'ended');
});

test('a computer with another master key is refused with a clear message', () => {
  const { nodes: [a] , shared } = cluster(1);
  a.store.remember({ content: 'x' });
  a.sync.run();
  process.env.YROMEM_KEY = crypto.randomBytes(32).toString('hex');
  try {
    const other = new MemoryStore({ dataDir: tmp('yromem-other-') });
    assert.throws(() => new Sync(other, shared).run(), (e) => e instanceof SyncError && /not paired/.test(e.message));
  } finally { process.env.YROMEM_KEY = KEY; }
});

test('a tampered or swapped sync file is rejected', () => {
  const { shared, nodes: [a, b] } = cluster();
  a.store.remember({ content: 'første' });
  a.sync.run();
  a.store.remember({ content: 'anden' });
  a.sync.run();
  const dir = path.join(shared, 'devices', a.sync.deviceId);
  const [f1, f2] = fs.readdirSync(dir).sort().map((f) => path.join(dir, f));
  // Byt filerne om: AAD binder løbenummeret, så det skal opdages.
  const b1 = fs.readFileSync(f1), b2 = fs.readFileSync(f2);
  fs.writeFileSync(f1, b2); fs.writeFileSync(f2, b1);
  const r = b.sync.run();
  assert.match(r.problems.join(), /cannot decrypt/);
  assert.equal(b.store.count(), 0);
});
