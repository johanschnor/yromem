// Hvor en hukommelse kommer fra: program, computer, brugerens ord, samtalen, sync og senere ændringer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MemoryStore, formatMemory } from '../src/store.js';
import { startViewer } from '../src/viewer.js';

process.env.YROMEM_KEY = crypto.randomBytes(32).toString('hex');
const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-origin-'));
const HOST = os.hostname().replace(/\.(local|lan|home)$/i, '');

test('store keeps app, computer, conversation and quote, and nothing else', () => {
  const s = new MemoryStore({ dataDir: tmp() });
  const o = { app: 'Claude', device: 'MacBook', conv: 'c_1', quote: '  jeg har lige fået  en hund  ', evil: 'x', content: 'overwritten?' };
  const dog = s.remember({ content: 'Johan har en hund der hedder Bølle', origin: o }).id;
  const m = s.get([dog])[0];
  assert.deepEqual([m.app, m.device, m.conv, m.quote, m.evil, m.content], ['Claude', 'MacBook', 'c_1', 'jeg har lige fået en hund', undefined, 'Johan har en hund der hedder Bølle']);
  const long = s.get([s.remember({ content: 'Spiller xylofon', origin: { quote: 'q'.repeat(900), app: 7 } }).id])[0];
  assert.deepEqual([long.quote.length, long.app], [400, undefined]);
  assert.match(formatMemory(m), /via Claude on MacBook/);
  assert.ok(!/the user said/.test(formatMemory(m)), 'the quote only in full view');
  assert.match(formatMemory(m, Date.now(), { full: true }), /the user said: "jeg har lige fået en hund"/);
  const old = s.remember({ content: 'Johan bor i Aarhus' }).id;
  assert.ok(!/via/.test(formatMemory(s.get([old])[0])));
});

test('origin: the conversation, what else was stored in it, earlier versions and what happened since', () => {
  const s = new MemoryStore({ dataDir: tmp() });
  const c1 = { app: 'Claude', device: 'MacBook', conv: 'c_one' };
  const dog = s.remember({ content: 'Johan har en hund der hedder Bølle', origin: { ...c1, quote: 'vi har fået en hund' } }).id;
  const vet = s.remember({ content: 'Bølle skal vaccineres i januar', kind: 'task', origin: c1 }).id;
  const ep = s.remember({ content: 'Talte om den nye hund Bølle og dyrlæge', kind: 'episode', origin: c1 }).id;
  s.remember({ content: 'Johan kører en Tesla', origin: { app: 'Codex', device: 'MacBook', conv: 'c_two' } });
  const o = s.origin(dog);
  assert.equal(o.conversation.id, 'c_one');
  assert.equal(o.conversation.episode.id, ep);
  assert.deepEqual(o.conversation.others.map((x) => x.id), [vet]);
  assert.equal(o.created_elsewhere, false);
  assert.deepEqual(o.events.map((e) => e.op), ['create']);

  const fixed = s.edit({ id: dog, content: 'Johan har en labrador der hedder Bølle', origin: { app: 'the overview page', device: 'MacBook' } }).id;
  const f = s.origin(fixed);
  assert.equal(f.m.app, 'the overview page');
  assert.deepEqual(f.older.map((x) => [x.id, x.quote]), [[dog, 'vi har fået en hund']]);
  assert.equal(f.conversation, null, 'an edit on the page is not part of a conversation');
  const later = s.origin(dog).events;
  assert.deepEqual(later.map((e) => [e.op, e.by ?? null]), [['create', null], ['superseded', fixed]]);
  assert.throws(() => s.origin('m_nope'), /Unknown memory id/);
});

test('origin: a memory that came from another computer says so', () => {
  const a = new MemoryStore({ dataDir: tmp() });
  const b = new MemoryStore({ dataDir: tmp() });
  const id = a.remember({ content: 'Novo betaler netto 30', origin: { app: 'Cursor', device: 'iMac', conv: 'c_x' } }).id;
  a.invalidate({ id, reason: 'new terms' });
  b.syncApply(a.syncExport(0).ops, 'dev-a');
  const o = b.origin(id);
  assert.equal(o.created_elsewhere, true);
  assert.deepEqual([o.m.app, o.m.device], ['Cursor', 'iMac']);
  assert.deepEqual(o.events.map((e) => [e.op, e.synced, e.reason ?? null]), [['create', true, null], ['ended', true, 'new terms']]);
  assert.equal(b.origin(id).conversation.id, 'c_x', 'the conversation index travels with the memory');
});

test('MCP: the app and computer are recorded, each brief starts a new conversation, and memory_get shows it all', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server],
    env: { ...process.env, YROMEM_DIR: tmp(), YROMEM_KEY: crypto.randomBytes(32).toString('hex'), YROMEM_NO_BROWSER: '1' },
  });
  const client = new Client({ name: 'claude-ai', version: '0.1' });
  await client.connect(transport);
  try {
    const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text;
    const id = (t) => t.match(/\[(m_\w+)\]/)[1];
    await call('memory_brief');
    const dog = id(await call('memory_remember', { content: 'Johan har en hund der hedder Bølle', quote: 'Vi har lige fået en hund, han hedder Bølle' }));
    const vet = id(await call('memory_remember', { content: 'Bølle skal til dyrlægen 14. januar', kind: 'task' }));
    await call('memory_remember', { content: 'Talte om Johans nye hund Bølle', kind: 'episode' });
    await call('memory_brief');
    await call('memory_remember', { content: 'Johan kører en Tesla' });

    assert.match(await call('memory_recall', { query: 'hund' }), new RegExp(`via Claude on ${HOST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    const got = await call('memory_get', { ids: [dog] });
    assert.match(got, /where from: recorded \d{4}-\d{2}-\d{2} \d{2}:\d{2} via Claude on /);
    assert.match(got, /the user said: "Vi har lige fået en hund, han hedder Bølle"/);
    assert.equal((got.match(/the user said/g) ?? []).length, 1);
    assert.match(got, /in the conversation: \[m_\w+\] Talte om Johans nye hund Bølle/);
    assert.match(got, new RegExp(`also stored in that conversation: \\[${vet}\\] Bølle skal til dyrlægen`));
    assert.ok(!/Tesla/.test(got), 'the next conversation is separate');

    await call('memory_invalidate', { id: vet, reason: 'done' });
    assert.match(await call('memory_get', { ids: [vet] }), /since then: \d{4}-\d{2}-\d{2} ended \(done\)/);
  } finally { await client.close(); }
});

test('MCP: memories stored before 1.10 say the app is not known', async () => {
  const dir = tmp();
  const key = crypto.randomBytes(32).toString('hex');
  process.env.K_PRE = key;
  const pre = new MemoryStore({ dataDir: dir, keyEnv: 'K_PRE' });
  const old = pre.remember({ content: 'Johan bor i Aarhus' }).id;
  pre.close();
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server],
    env: { ...process.env, YROMEM_DIR: dir, YROMEM_KEY: key, YROMEM_NO_BROWSER: '1' },
  });
  const client = new Client({ name: 'codex-mcp-client', version: '0' });
  await client.connect(transport);
  try {
    const got = (await client.callTool({ name: 'memory_get', arguments: { ids: [old] } })).content[0].text;
    assert.match(got, /stored before yromem 1\.10, so the app and conversation are not known/);
    const t = (await client.callTool({ name: 'memory_remember', arguments: { content: 'Projektet bruger pnpm' } })).content[0].text;
    const nid = t.match(/\[(m_\w+)\]/)[1];
    assert.match((await client.callTool({ name: 'memory_get', arguments: { ids: [nid] } })).content[0].text, /via Codex on /);
  } finally { await client.close(); }
});

test('overview page: Where from, and edits and imports there are marked as from the page', async () => {
  const s = new MemoryStore({ dataDir: tmp() });
  const c = { app: 'Claude', device: 'MacBook', conv: 'c_v' };
  const dog = s.remember({ content: 'Johan har en hund', origin: { ...c, quote: 'vi har en hund' } }).id;
  s.remember({ content: 'Hunden hedder Bølle', origin: c });
  const v = await startViewer({ stores: () => [{ scope: 'personal', store: s }] });
  const post = (p, body) => fetch(v.url + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  try {
    const o = await (await fetch(v.url + 'api/origin?id=' + dog)).json();
    assert.deepEqual([o.m.app, o.m.quote, o.m.scope, o.conversation.others.map((x) => x.content)], ['Claude', 'vi har en hund', 'personal', ['Hunden hedder Bølle']]);
    assert.equal((await fetch(v.url + 'api/origin?id=m_nope')).status, 400);
    const e = await post('api/edit', { id: dog, content: 'Johan har en labrador' });
    const after = await (await fetch(v.url + 'api/origin?id=' + e.id)).json();
    assert.deepEqual([after.m.app, after.m.device], ['the overview page', HOST]);
    assert.equal(after.older[0].quote, 'vi har en hund');
    await post('api/import', { items: ['Kan lide lakrids'] });
    assert.equal(s.recall({ query: 'lakrids' }).hits[0].app, 'the overview page');
  } finally { v.close(); }
});
