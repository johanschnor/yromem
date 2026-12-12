import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Team } from '../src/team.js';
import { Sync } from '../src/sync.js';
import { MemoryStore } from '../src/store.js';

// Hvert medlem har sin egen nøglefil (ingen fælles miljøvariabel), som på rigtige computere.
process.env.YROMEM_KEYSTORE = 'file';
delete process.env.YROMEM_TEAM_KEY;
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function setup(names) {
  const root = tmp('yromem-team-');
  const m = Object.fromEntries(names.map((n) => [n, new Team({ root, dataDir: tmp(`yromem-${n}-`), author: n })]));
  return { root, m };
}

test('invite and join: teammates share memories with the author on each', () => {
  const { m: { anna, bo } } = setup(['anna', 'bo']);
  anna.store.remember({ content: 'Novo betaler net 30', subject: 'novo.terms' });
  anna.sync();
  assert.throws(() => bo.sync(), (e) => e.code === 'NOT_JOINED');
  const { code } = anna.invite();
  const r = bo.join(code);
  assert.equal(r.pulled, 1);
  const hit = bo.store.recall({ query: 'novo' }).hits[0];
  assert.equal(hit.author, 'anna');
  assert.match(hit.id, /^t_/);
  bo.store.remember({ content: 'Møde med Novo flyttet til fredag', kind: 'event' });
  bo.sync(); anna.sync();
  assert.equal(anna.store.recall({ query: 'fredag' }).hits[0].author, 'bo');
  assert.equal(bo.canJoin().ok, false);
  assert.equal(anna.store.verify().ok, true);
  assert.equal(bo.store.verify().ok, true);
});

test('rotate: the person who left cannot read new memories; the rest re-join with full history', () => {
  const { root, m: { anna, bo, carl } } = setup(['anna', 'bo', 'carl']);
  anna.store.remember({ content: 'Kunden Zebra er fortrolig', subject: 'zebra' });
  anna.sync();
  bo.join(anna.invite().code);
  carl.join(anna.invite().code);
  const { id } = bo.store.remember({ content: 'Pris til Zebra: 40.000 kr', subject: 'zebra.price' });
  bo.sync(); anna.sync();

  // Carl stopper. Anna laver en ny nøgle.
  const rot = anna.rotate();
  assert.equal(rot.epoch, 'e2');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'team.json'), 'utf8')).current, 'e2');
  assert.equal(anna.store.verify().ok, true);
  assert.equal(anna.store.recall({ query: 'zebra' }).hits.length, 2);

  // Efter rotationen skriver Anna noget nyt.
  anna.store.remember({ content: 'Ny aftale med Zebra: 45.000 kr', subject: 'zebra.price', supersedes: [id] });
  anna.sync();

  // Bo og Carl får besked om ny nøgle; Carl får aldrig en invitation.
  assert.throws(() => bo.sync(), (e) => e.code === 'ROTATED');
  assert.throws(() => carl.sync(), (e) => e.code === 'ROTATED');
  assert.equal(carl.store.recall({ query: '45.000' }).hits.length, 0);
  // Selv med direkte adgang til e2-mappen kan Carls nøgle ikke åbne noget.
  const carlRead = new Sync(carl.store, path.join(root, 'e2'));
  assert.throws(() => carlRead.run(), /not paired/);
  for (const f of fs.readdirSync(path.join(root, 'e2'), { recursive: true })) {
    const p = path.join(root, 'e2', f);
    if (fs.statSync(p).isFile()) assert.ok(!/zebra|45\.000/i.test(fs.readFileSync(p, 'latin1')));
  }

  // Bo inviteres igen og får hele historikken, også fra før rotationen.
  assert.equal(bo.canJoin().replaces, 2);
  const r = bo.join(anna.invite().code);
  assert.equal(r.epoch, 'e2');
  assert.match(bo.store.recall({ query: 'zebra pris' }).hits[0].content, /45\.000/);
  assert.match(bo.store.recall({ query: 'zebra pris', include_history: true }).hits.map((h) => h.content).join(), /40\.000/);
  assert.equal(bo.store.verify().ok, true);
  bo.store.remember({ content: 'Bo overtager Zebra-kontoen', subject: 'zebra.owner' });
  bo.sync(); anna.sync();
  assert.equal(anna.store.recall({ query: 'overtager' }).hits[0].author, 'bo');
});

test('junk from someone without the key does not stop the team', () => {
  const { root, m: { anna, bo } } = setup(['anna', 'bo']);
  bo.join(anna.invite().code);
  fs.mkdirSync(path.join(root, 'e1', 'devices', 'deadbeefdeadbeef'), { recursive: true });
  fs.writeFileSync(path.join(root, 'e1', 'devices', 'deadbeefdeadbeef', '0000000001.ysync'), 'YSY1' + 'x'.repeat(60));
  bo.store.remember({ content: 'Stadig synkroniseret' });
  bo.sync();
  const r = anna.sync();
  assert.equal(r.pulled, 1);
  assert.equal(r.problems.length, 1);
});

test('rekey keeps every memory, history and the ledger valid', () => {
  const dir = tmp('yromem-rekey-');
  process.env.YROMEM_KEY = 'ab'.repeat(32);
  try {
    const s = new MemoryStore({ dataDir: dir });
    const { id } = s.remember({ content: 'Gammel pris 10 kr', subject: 'p' });
    s.remember({ content: 'Ny pris 12 kr', subject: 'p', supersedes: [id] });
    const e = s.remember({ content: 'Slet mig', kind: 'event' });
    s.purge({ id: e.id });
    s.rekey(Buffer.alloc(32, 7));
    assert.equal(s.verify().ok, true);
    assert.match(s.recall({ query: 'pris' }).hits[0].content, /12/);
    assert.equal(s.get([id])[0].status, 'superseded');
    s.close();
    process.env.YROMEM_KEY = Buffer.alloc(32, 7).toString('hex');
    const again = new MemoryStore({ dataDir: dir });
    assert.equal(again.verify().ok, true);
    again.close();
  } finally { delete process.env.YROMEM_KEY; }
});
