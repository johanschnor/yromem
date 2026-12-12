// Oversigtssiden: rette/versioner i lageret, sidens API og dens beskyttelse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MemoryStore } from '../src/store.js';
import { startViewer } from '../src/viewer.js';

process.env.YROMEM_KEY = crypto.randomBytes(32).toString('hex');
const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
const fresh = (opts = {}) => new MemoryStore({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-view-')), ...opts });

test('edit makes a new version, keeps the start date and project, and versions() shows the chain', () => {
  const s = fresh();
  const a = s.remember({ content: 'Johan bor i Aarhus', subject: 'user.home', valid_from: '2025-03', project: { key: 'git:github.com/x/y', name: 'y' } }).id;
  const b = s.edit({ id: a, content: 'Johan bor i Odense' }).id;
  const c = s.edit({ id: b, importance: 5 }).id;
  const [old, mid, now] = s.get([a, b, c]);
  assert.equal(old.status, 'superseded');
  assert.equal(mid.status, 'superseded');
  assert.equal(now.status, 'active');
  assert.equal(now.content, 'Johan bor i Odense');
  assert.equal(now.importance, 5);
  assert.equal(now.valid_from, old.valid_from);
  assert.equal(now.subject, 'user.home');
  assert.equal(now.project_name, 'y');
  assert.equal(now.source, 'edited by the user');
  assert.deepEqual(s.versions(b).map((m) => m.id), [a, b, c]);
  assert.throws(() => s.edit({ id: a, content: 'x' }), /only the current version/);
  // Den rettede tekst gælder også bagud i tiden ("as of"), fordi den gamle var forkert.
  assert.match(s.recall({ query: 'bor', as_of: '2025-06' }).hits[0].content, /Odense/);
});

test('list: newest first, with or without old versions, and searches do not count as use', () => {
  const s = fresh();
  const a = s.remember({ content: 'Første', valid_from: '2026-01' }).id;
  s.remember({ content: 'Anden', valid_from: '2026-02' });
  s.edit({ id: a, content: 'Første, rettet' });
  assert.deepEqual(s.list().items.map((m) => m.content), ['Anden', 'Første, rettet']);
  assert.equal(s.list({ history: true }).total, 3);
  s.recall({ query: 'Anden', count_hits: false });
  assert.equal(s.list().items[0].hits, 0);
});

async function viewer(store, team = null) {
  const writes = [];
  const v = await startViewer({ stores: () => [{ scope: 'personal', store }, ...(team ? [{ scope: 'team', store: team }] : [])], onWrite: (sc) => writes.push(sc), member: 'Johan' });
  const get = async (p) => { const r = await fetch(v.url + p); return { status: r.status, body: await r.json() }; };
  const post = async (p, body, headers = {}) => {
    const r = await fetch(v.url + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  return { v, get, post, writes };
}

test('viewer: page is locked to its token and host, and sends a strict content policy', async () => {
  const s = fresh();
  const { v } = await viewer(s);
  try {
    const page = await fetch(v.url);
    assert.equal(page.status, 200);
    const csp = page.headers.get('content-security-policy');
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'nonce-/);
    const html = await page.text();
    assert.ok(!/https?:\/\/(?!127)/.test(html.replace(/http:\/\/www\.w3\.org[^"]*/g, '')), 'no external resources');
    const base = v.url.replace(/[0-9a-f]{32}\/$/, '');
    assert.equal((await fetch(base)).status, 404);
    assert.equal((await fetch(base + 'f'.repeat(32) + '/api/info')).status, 404);
    // DNS-rebinding: et andet værtsnavn afvises, selv med det rigtige token.
    const { request } = await import('node:http');
    const u = new URL(v.url + 'api/info');
    const status = await new Promise((res) => request({ host: '127.0.0.1', port: u.port, path: u.pathname, headers: { host: `evil.example:${u.port}` } }, (r) => res(r.statusCode)).end());
    assert.equal(status, 404);
  } finally { v.close(); }
});

test('viewer: list, search, edit, end, versions and erase work; other sites cannot change anything', async () => {
  const s = fresh();
  const t = fresh({ idPrefix: 't_', author: 'Maria' });
  const dog = s.remember({ content: 'Johan har en hund der hedder <b>Bølle</b>' }).id;
  const nuts = s.remember({ content: 'Johan er allergisk over for nødder', importance: 5 }).id;
  const teamId = t.remember({ content: 'Novo betaler netto 30' }).id;
  const { v, get, post, writes } = await viewer(s, t);
  try {
    const info = (await get('api/info')).body;
    assert.deepEqual(info.scopes, ['personal', 'team']);
    assert.equal(info.counts.personal.active, 2);
    assert.equal(info.member, 'Johan');

    const all = (await get('api/list')).body;
    assert.equal(all.total, 3);
    assert.deepEqual(new Set(all.items.map((m) => m.scope)), new Set(['personal', 'team']));
    assert.equal(all.items.find((m) => m.id === teamId).author, 'Maria');
    assert.equal((await get('api/list?scope=team')).body.items.length, 1);
    const found = (await get('api/list?q=hund')).body;
    assert.equal(found.items[0].id, dog);
    assert.equal(found.meaning, false);

    // Andre sider (anden Origin) og formularer (ikke JSON) må ikke ændre noget.
    assert.equal((await post('api/end', { id: dog }, { origin: 'https://evil.example' })).status, 403);
    const form = await fetch(v.url + 'api/end', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ id: dog }) });
    assert.equal(form.status, 403);
    assert.equal(s.get([dog])[0].status, 'active');

    const ed = await post('api/edit', { id: dog, content: 'Johan har en hund der hedder Bølle (en labrador)' });
    assert.equal(ed.status, 200);
    assert.equal(s.get([ed.body.id])[0].content, 'Johan har en hund der hedder Bølle (en labrador)');
    assert.equal((await post('api/edit', { id: ed.body.id, content: '   ' })).status, 400);
    assert.equal((await get(`api/versions?id=${ed.body.id}`)).body.items.length, 2);

    assert.equal((await post('api/end', { id: nuts, mode: 'retracted' })).status, 200);
    assert.equal(s.get([nuts])[0].status, 'retracted');
    assert.equal((await get('api/list?history=1')).body.total, 4);

    assert.equal((await post('api/purge', { id: teamId })).status, 400);
    assert.equal((await post('api/purge', { id: teamId, confirm: true })).status, 200);
    assert.equal(t.get([teamId])[0].content, '[purged]');
    assert.deepEqual(writes, ['personal', 'personal', 'team']);

    const tl = (await get('api/timeline?from=-1y')).body.entries;
    assert.ok(tl.some((e) => e.type === 'superseded'));
  } finally { v.close(); }
});

test('MCP: memory_view opens the overview and its page shows the memories', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-view-e2e-'));
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server],
    env: { ...process.env, YROMEM_DIR: dir, YROMEM_KEY: crypto.randomBytes(32).toString('hex'), YROMEM_NO_BROWSER: '1' },
  });
  const client = new Client({ name: 'e2e', version: '0' });
  await client.connect(transport);
  try {
    const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text;
    await call('memory_remember', { content: 'Johan drikker kun te' });
    const out = await call('memory_view');
    const url = out.match(/\((http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/)\)/)[1];
    assert.equal(url, (await call('memory_view')).match(/\((http[^)]+)\)/)[1], 'the same page is reused');
    const list = await (await fetch(url + 'api/list')).json();
    assert.equal(list.items[0].content, 'Johan drikker kun te');
    const r = await fetch(url + 'api/end', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: list.items[0].id }) });
    assert.equal(r.status, 200);
    assert.match(await call('memory_recall', { query: 'te', include_history: true }), /ended/);
  } finally {
    await client.close();
  }
});
