// Påmindelser: forfaldsdatoer, årlige mærkedage, gamle åbne opgaver og hvordan briefet viser dem.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { MemoryStore, nextYearly } from '../src/store.js';
import { Sync } from '../src/sync.js';
import { startViewer } from '../src/viewer.js';

process.env.YROMEM_KEY = crypto.randomBytes(32).toString('hex');
const DAY = 86400e3;
// Fredag 11. december 2026 kl. 10 (lokal tid).
const NOW = new Date(2026, 11, 11, 10).getTime();

function fresh(opts = {}) {
  let t = NOW;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-rem-'));
  const store = new MemoryStore({ dataDir: dir, now: () => t, ...opts });
  return { store, dir, set: (v) => { t = v; } };
}
const section = (brief) => (brief.match(/## Reminders[^\n]*\n((?:- .*\n?)*)/)?.[1] ?? '').trim().split('\n').filter(Boolean);

test('yearly dates: next occurrence, age, and 29 February', () => {
  const today = new Date(2026, 11, 11).getTime();
  const a = nextYearly(new Date(2019, 11, 14).getTime(), today);
  assert.equal(new Date(a.at).getDate(), 14);
  assert.equal(new Date(a.at).getFullYear(), 2026);
  assert.equal(a.years, 7);
  const b = nextYearly(new Date(2000, 4, 4).getTime(), today); // maj er passeret → næste år
  assert.equal(new Date(b.at).getFullYear(), 2027);
  assert.equal(b.years, 27);
  const leap = nextYearly(new Date(2024, 1, 29).getTime(), new Date(2026, 0, 1).getTime());
  assert.deepEqual([new Date(leap.at).getMonth(), new Date(leap.at).getDate()], [1, 28]);
  assert.equal(nextYearly(new Date(2026, 11, 11).getTime(), today).years, null);
});

test('brief lists overdue, today, soon and yearly dates in order, and long-open tasks', () => {
  const { store, set } = fresh();
  const at = (d, h = 12) => new Date(2026, 11, 11 + d, h).toISOString();
  store.remember({ kind: 'task', content: 'Send faktura 1042 til Novo', due: at(3), importance: 4 });
  store.remember({ kind: 'task', content: 'Ring til revisoren', due: at(-2) });
  store.remember({ kind: 'event', content: 'Møde med banken', valid_from: at(0, 15) });
  store.remember({ content: 'Ida har fødselsdag', subject: 'ida.birthday', due: '2019-12-12', recurs: 'yearly' });
  store.remember({ content: 'Mors fødselsdag', due: '1956-05-04', recurs: 'yearly' }); // langt ude: ikke med
  store.remember({ kind: 'task', content: 'Søg om tilskud', due: at(40) }); // langt ude: ikke med
  store.remember({ kind: 'event', content: 'Gammel hændelse', valid_from: at(-5) });
  set(NOW - 40 * DAY);
  store.remember({ kind: 'task', content: 'Rydde op i kælderen' });
  set(NOW);

  const lines = section(store.brief());
  assert.equal(lines.length, 5, lines.join('\n'));
  assert.match(lines[0], /OVERDUE by 2 days.*Ring til revisoren/);
  assert.match(lines[1], /today .*Møde med banken/);
  assert.match(lines[2], /tomorrow \(Sat 12 Dec\).*Ida har fødselsdag \(7 years\) · every year/);
  assert.match(lines[3], /in 3 days \(Mon 14 Dec\).*Novo/);
  assert.match(lines[4], /open for 6 weeks.*kælderen.*memory_invalidate/);
  assert.match(store.brief(), /## Reminders \(today is Fri 11 Dec\)/);
  // Mødet står kun under påmindelser, ikke også under "Upcoming".
  assert.equal(store.brief().match(/Møde med banken/g).length, 1);

  // En færdig opgave forsvinder.
  const novo = store.recall({ query: 'Novo' }).hits[0].id;
  store.invalidate({ id: novo });
  assert.ok(!section(store.brief()).some((l) => /Novo/.test(l)));

  // Uden datoer: ingen sektion.
  assert.ok(!/## Reminders/.test(fresh().store.brief()));
});

test('due and recurs are validated, shown, kept on edit and survive sync', () => {
  const { store, dir } = fresh();
  assert.throws(() => store.remember({ content: 'x', recurs: 'yearly' }), /recurs needs due/);
  assert.throws(() => store.remember({ content: 'x', due: '2026-12-01', recurs: 'monthly' }), /recurs must be/);
  const id = store.remember({ kind: 'task', content: 'Forny pas', due: '2026-12-20' }).id;
  const e1 = store.edit({ id, content: 'Forny pas på borgerservice' }).id;
  assert.equal(store.get([e1])[0].due, new Date(2026, 11, 20).getTime());
  const e2 = store.edit({ id: e1, due: '' }).id;
  assert.equal(store.get([e2])[0].due, undefined);
  assert.ok(!section(store.brief()).some((l) => /pas/.test(l)), 'no date, not old: no reminder');

  // Synkroniseret til en anden computer: påmindelsen følger med.
  const syncDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-rem-sync-'));
  store.remember({ content: 'Annas fødselsdag', due: '1990-12-13', recurs: 'yearly' });
  new Sync(store, syncDir).run();
  const other = new MemoryStore({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-rem-2-')), now: () => NOW });
  new Sync(other, syncDir).run();
  assert.match(section(other.brief()).join('\n'), /in 2 days.*Annas fødselsdag \(36 years\)/);
  assert.ok(dir);
});

test('team brief has its own reminders, and project dates show only in that project', () => {
  const { store } = fresh();
  const p = { key: 'git:github.com/x/shop', name: 'shop' };
  store.remember({ kind: 'task', content: 'Release shop 2.0', due: new Date(2026, 11, 15).toISOString(), project: p });
  assert.equal(section(store.brief()).length, 0);
  assert.match(section(store.brief({ project: p })).join('\n'), /in 4 days.*Release shop 2\.0/);
  const team = fresh({ idPrefix: 't_', author: 'Maria' }).store;
  team.remember({ kind: 'task', content: 'Kvartalsmøde med Novo', due: new Date(2026, 11, 12).toISOString() });
  assert.match(team.brief({ label: 'Team memory' }), /## Team memory: Reminders[^\n]*\n- tomorrow.*Kvartalsmøde med Novo \(Maria\)/);
});

test('overview page: set, change and clear a date', async () => {
  const { store } = fresh();
  const id = store.remember({ kind: 'task', content: 'Betal husleje' }).id;
  const v = await startViewer({ stores: () => [{ scope: 'personal', store }] });
  const post = (body) => fetch(v.url + 'api/edit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    assert.equal((await post({ id, due: 'next friday' })).status, 400);
    const a = (await post({ id, due: '2026-12-31' })).body.id;
    assert.equal(store.get([a])[0].due, new Date(2026, 11, 31).getTime());
    const b = (await post({ id: a, due: '2026-03-01', recurs: 'yearly' })).body.id;
    assert.equal(store.get([b])[0].recurs, 'yearly');
    const c = (await post({ id: b, due: '' })).body.id;
    const m = store.get([c])[0];
    assert.equal(m.due, undefined);
    assert.equal(m.recurs, undefined);
  } finally { v.close(); }
});

test('brief marks reminders already shown earlier the same day, and not the next day', () => {
  const { store, set } = fresh();
  store.remember({ content: 'Ring til dyrlægen', kind: 'task', due: '2026-12-14' });
  const first = section(store.brief());
  assert.ok(!first.some((l) => /already mentioned/.test(l)));
  set(NOW + 3 * 3600e3);
  const again = store.brief();
  assert.match(again, /Ring til dyrlægen.* · already mentioned in an earlier conversation today/);
  assert.match(again, /Do not bring up reminders marked/);
  set(NOW + DAY);
  assert.ok(!/already mentioned/.test(store.brief()), 'a new day starts fresh');
});
