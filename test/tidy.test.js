// Oprydning: datoer der er gået, gamle opgaver, tidsbundne udsagn, ubrugte småting, dubletter, briefet og oversigtssiden.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { MemoryStore } from '../src/store.js';
import { startViewer } from '../src/viewer.js';

process.env.YROMEM_KEY = crypto.randomBytes(32).toString('hex');
const DAY = 86400e3;
// Fredag 11. december 2026 kl. 10 (lokal tid).
const NOW = new Date(2026, 11, 11, 10).getTime();

function fresh() {
  let t = NOW;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-tidy-'));
  const store = new MemoryStore({ dataDir: dir, now: () => t });
  return { store, set: (v) => { t = v; } };
}
const byReason = (plan) => Object.fromEntries(plan.items.map((c) => [c.m.content, c.reason]));

test('dated appointments end by themselves once their day is over; tasks and yearly dates do not', () => {
  const { store } = fresh();
  const dentist = store.remember({ content: 'Tandlæge 3. december kl. 10', due: '2026-12-03', valid_from: '2026-11-01' }).id;
  const yesterday = store.remember({ content: 'Frisør i går', due: '2026-12-10', valid_from: '2026-11-01' }).id;
  const bday = store.remember({ content: 'Ida har fødselsdag', due: '2019-12-01', recurs: 'yearly' }).id;
  const task = store.remember({ content: 'Send faktura til Novo', kind: 'task', due: '2026-12-01' }).id;
  const brief = store.brief();
  assert.match(brief, /Tidied automatically: 1 memory whose date has passed was ended \(still in the timeline\): \[m_\w+\] Tandlæge/);
  assert.equal(store.lastAutoTidy, 1);
  const [d, y, b, t] = store.get([dentist, yesterday, bday, task]);
  assert.equal(d.status, 'ended');
  assert.equal(d.valid_to, new Date(2026, 11, 4).getTime(), 'ended at the end of that day');
  assert.deepEqual([y.status, b.status, t.status], ['active', 'active', 'active']);
  assert.ok(!/Tandlæge/.test(brief.split('## Current state')[1].split('##')[0]));
  // Stadig i tidslinjen.
  assert.ok(store.timeline({ from: '2026-11-01' }).entries.some((e) => e.m.id === dentist && e.type === 'ended'));
  assert.equal(store.autoTidy().length, 0, 'nothing twice');
});

test('plan finds overdue and old tasks, time-bound statements, passed dates and unused trivia, with reasons', () => {
  const { store, set } = fresh();
  set(new Date(2026, 2, 1).getTime()); // 1. marts: gemt for 9 måneder siden
  store.remember({ content: 'Kan godt lide lakrids', kind: 'preference', importance: 2 });
  store.remember({ content: 'Bruger en blå kaffekop', importance: 1 });
  const used = store.remember({ content: 'Har en cykel fra Kildemoes', importance: 2 }).id;
  store.remember({ content: 'Johan er født i Aarhus', importance: 4 });
  set(new Date(2026, 5, 1).getTime());
  store.remember({ content: 'Rydde op i kælderen', kind: 'task' });
  set(new Date(2026, 8, 1).getTime());
  store.remember({ content: 'Johan bor i øjeblikket hos sin bror', importance: 4 });
  store.remember({ content: 'Currently reading Dune', kind: 'preference' });
  set(NOW - 5 * DAY);
  store.remember({ content: 'Arbejder lige nu på yromem 1.9' });
  set(NOW - 2 * DAY);
  store.remember({ content: 'Johans bror har ikke en blå kaffekop' });
  set(NOW);
  store.remember({ content: 'Betale moms', kind: 'task', due: '2026-10-01', valid_from: '2026-09-01' });
  store.remember({ content: 'Ring til Novo', kind: 'task', due: '2026-12-01' });
  store.remember({ content: 'Frisør i går', due: '2026-12-10', valid_from: '2026-11-01' });
  // Brugt for nylig: ikke "ubrugt".
  set(NOW - 30 * DAY);
  store.recall({ query: 'cykel Kildemoes' });
  set(NOW);

  const plan = store.tidyPlan();
  assert.deepEqual(byReason(plan), {
    'Frisør i går': 'date_passed',
    'Betale moms': 'overdue_task',
    'Johan bor i øjeblikket hos sin bror': 'time_bound',
    'Currently reading Dune': 'time_bound',
    'Rydde op i kælderen': 'old_task',
    'Kan godt lide lakrids': 'unused',
    'Bruger en blå kaffekop': 'unused',
  });
  const why = Object.fromEntries(plan.items.map((c) => [c.reason + ':' + c.m.content.slice(0, 5), c.why]));
  assert.match(why['time_bound:Johan'], /says "i øjeblikket" but was written 3 months ago/);
  assert.match(why['overdue_task:Betal'], /task was due Thu 1 Oct, 2 months ago/);
  assert.match(why['unused:Kan g'], /importance 2 and never used in 9 months/);
  assert.ok(!plan.items.some((c) => c.m.id === used));
  assert.equal(store.tidyPlan({ limit: 2 }).items.length, 2);
  assert.equal(store.tidyPlan({ limit: 2 }).total, 7);
});

test('near-duplicates (by meaning vectors) are merged into the newer one', () => {
  const { store, set } = fresh();
  set(NOW - 60 * DAY);
  const old = store.remember({ content: 'Johan har en hund der hedder Bølle' }).id;
  set(NOW);
  const neu = store.remember({ content: 'Johans hund hedder Bølle' }).id;
  const other = store.remember({ content: 'Johan kører en Tesla' }).id;
  const v = (a) => Float32Array.from({ length: 384 }, (_, i) => Math.sin(i * a));
  const base = v(1);
  const near = base.map((x, i) => x + (i % 50 === 0 ? 0.05 : 0));
  store.putVectors('test', [{ id: old, vec: base }, { id: neu, vec: near }, { id: other, vec: v(2.7) }]);
  assert.equal(store.tidyPlan().total, 0, 'without a model, no duplicate check');
  const plan = store.tidyPlan({ model: 'test' });
  assert.equal(plan.total, 1);
  assert.deepEqual([plan.items[0].m.id, plan.items[0].reason, plan.items[0].into], [old, 'duplicate', neu]);
  assert.match(plan.items[0].why, /says nearly the same as \[m_\w+\] "Johans hund hedder Bølle"/);
  const r = store.tidyApply([{ id: old, action: 'merge', into: plan.items[0].into }]);
  assert.equal(r.merged, 1);
  const m = store.get([old])[0];
  assert.deepEqual([m.status, m.superseded_by], ['superseded', neu]);
  assert.equal(store.tidyPlan({ model: 'test' }).total, 0);
});

test('apply: end, retract, keep (not suggested again for six months) and errors', () => {
  const { store, set } = fresh();
  set(new Date(2026, 8, 1).getTime());
  const a = store.remember({ content: 'Johan bor i øjeblikket hos sin bror' }).id;
  const b = store.remember({ content: 'Currently reading Dune', kind: 'preference' }).id;
  const c = store.remember({ content: 'For now the office is in Vejle' }).id;
  set(NOW);
  const r = store.tidyApply([{ id: a, action: 'end' }, { id: b, action: 'keep' }, { id: c, action: 'retract' },
    { id: 'm_nope', action: 'end' }, { id: a, action: 'end' }, { id: b, action: 'merge' }]);
  assert.deepEqual([r.ended, r.kept, r.retracted], [1, 1, 1]);
  assert.equal(r.errors.length, 3);
  assert.match(r.errors.join(' | '), /m_nope: unknown id.*already ended.*merge needs "into"/);
  const [ma, mc] = store.get([a, c]);
  assert.deepEqual([ma.status, ma.valid_to], ['ended', NOW]);
  assert.equal(mc.status, 'retracted');
  assert.equal(store.tidyPlan().total, 0, 'kept is not suggested again');
  set(NOW + 190 * DAY);
  assert.equal(store.tidyPlan().items[0]?.m.id, b, 'but is after six months');
});

test('brief: shows a few suggestions at most every third day, and not what reminders already show', () => {
  const { store, set } = fresh();
  set(new Date(2026, 5, 1).getTime());
  for (let i = 0; i < 6; i++) store.remember({ content: `Midlertidig adgangskode-regel nummer ${i} for kontoret i dag` });
  store.remember({ content: 'Rydde op i kælderen', kind: 'task' }); // stod åben længe: står allerede under Reminders
  set(NOW);
  const b1 = store.brief();
  const maint = b1.split('## Maintenance')[1];
  assert.match(maint, /7 memories look outdated or no longer relevant|6 memories look outdated or no longer relevant/);
  assert.match(maint, /never as an interruption[\s\S]*memory_tidy action "apply" \(action "plan" lists all\)/);
  assert.equal((maint.match(/^ {2}- \[m_/gm) ?? []).length, 4);
  assert.ok(!/kælderen/.test(maint), 'the task is already a reminder');
  assert.ok(!/## Maintenance/.test(store.brief()), 'not again the same day');
  set(NOW + 4 * DAY);
  assert.match(store.brief(), /## Maintenance/);
});

test('overview page: list suggestions, mark outdated, merge and keep', async () => {
  const { store, set } = fresh();
  set(new Date(2026, 8, 1).getTime());
  const a = store.remember({ content: 'Johan bor i øjeblikket hos sin bror' }).id;
  const b = store.remember({ content: 'Currently reading Dune', kind: 'preference' }).id;
  set(NOW);
  const writes = [];
  const v = await startViewer({ stores: () => [{ scope: 'personal', store }], onWrite: (x) => writes.push(x) });
  const post = (p, body) => fetch(v.url + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const list = await (await fetch(v.url + 'api/tidy')).json();
    assert.equal(list.total, 2);
    assert.deepEqual(list.items.map((x) => [x.m.scope, x.reason]), [['personal', 'time_bound'], ['personal', 'time_bound']]);
    const r = (await post('api/tidy', { decisions: [{ id: a, action: 'end' }, { id: b, action: 'keep' }, { id: b, action: 'purge' }] })).body;
    assert.deepEqual([r.ended, r.kept, r.errors.length], [1, 1, 1]);
    assert.equal((await post('api/tidy', { decisions: [] })).status, 400);
    assert.equal((await (await fetch(v.url + 'api/tidy')).json()).total, 0);
    assert.deepEqual(writes, ['personal']);
    assert.equal(store.get([a])[0].status, 'ended');
  } finally { v.close(); }
});
