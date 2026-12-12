// Betydningssøgning: krypterede vektorer, kombineret ord+betydning, og den rigtige model over MCP.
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
import { Embedder, quantize, similarity } from '../src/embed.js';

process.env.YROMEM_KEY = crypto.randomBytes(32).toString('hex');
const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
const MODELS = fileURLToPath(new URL('./.models', import.meta.url));

// Kunstige 4-dimensionelle "betydninger": dyr, penge, kode, mad.
const unit = (...v) => { const n = Math.hypot(...v); return Float32Array.from(v.map((x) => x / n)); };
const ANIMAL = unit(1, 0.05, 0, 0), MONEY = unit(0, 1, 0.05, 0), CODE = unit(0.05, 0, 1, 0);

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-sem-'));
  return { dir, store: new MemoryStore({ dataDir: dir }) };
}

test('int8 vectors keep similarity', () => {
  const a = unit(0.3, -0.2, 0.9, 0.1), b = unit(0.25, -0.1, 0.95, 0);
  const exact = a.reduce((s, x, i) => s + x * b[i], 0);
  assert.ok(Math.abs(similarity(a, quantize(b)) - exact) < 0.01);
});

test('recall finds by meaning without shared words, and combines with word matches', () => {
  const { store } = fresh();
  const dog = store.remember({ content: 'Johan har en hund der hedder Bølle' }).id;
  const pay = store.remember({ content: 'Maria aftalte netto 30 med Novo' }).id;
  const pnpm = store.remember({ content: 'Projektet bruger pnpm' }).id;
  const pending = store.pendingVectors('test');
  assert.equal(pending.length, 3);
  assert.match(pending.find((p) => p.id === dog).text, /hund/);
  const vec = { [dog]: ANIMAL, [pay]: MONEY, [pnpm]: CODE };
  store.putVectors('test', pending.map((p) => ({ id: p.id, vec: vec[p.id] })));
  assert.equal(store.pendingVectors('test').length, 0);
  assert.deepEqual(store.vectorStats('test'), { have: 3, total: 3 });

  // "kæledyr" deler ingen ord med "hund": uden vektor intet, med vektor findes hunden og kun den.
  assert.equal(store.recall({ query: 'kæledyr' }).hits.length, 0);
  const r = store.recall({ query: 'kæledyr', qvec: ANIMAL, model: 'test' });
  assert.deepEqual(r.hits.map((h) => h.id), [dog]);
  assert.equal(r.hits[0].via, 'meaning');

  // Et ord-match og et betydnings-match: begge med; ord+betydning rangerer øverst.
  const both = store.recall({ query: 'Novo pnpm', qvec: MONEY, model: 'test' }).hits;
  assert.deepEqual(both.map((h) => h.id), [pay, pnpm]);
  assert.equal(both[0].via, 'words+meaning');
  assert.equal(both[1].via, 'words');

  // Andre modellers vektorer bruges ikke.
  assert.equal(store.recall({ query: 'kæledyr', qvec: ANIMAL, model: 'other' }).hits.length, 0);
});

test('vectors are encrypted, follow purge and rekey, and are shared between processes', () => {
  const { store, dir } = fresh();
  const id = store.remember({ content: 'Hemmelig hund Zebrafisk' }).id;
  store.putVectors('test', [{ id, vec: ANIMAL }]);
  // En anden proces (fx Codex ved siden af Claude) ser vektoren uden selv at lave den.
  const other = new MemoryStore({ dataDir: dir });
  assert.equal(other.recall({ query: 'dyr', qvec: ANIMAL, model: 'test' }).hits[0]?.id, id);
  const id2 = store.remember({ content: 'Endnu et dyr: katten Mis' }).id;
  store.putVectors('test', [{ id: id2, vec: ANIMAL }]);
  assert.equal(other.recall({ query: 'kæledyr', qvec: ANIMAL, model: 'test' }).hits.length, 2);
  other.close();

  // Krypteret: rå int8-bytes findes ikke på disken.
  const q = Buffer.from(quantize(ANIMAL).buffer);
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.equal(fs.readFileSync(path.join(dir, 'memory.db')).indexOf(q), -1);

  store.purge({ id });
  assert.equal(store.vectorStats('test').have, 1);
  assert.deepEqual(store.recall({ query: 'kæledyr', qvec: ANIMAL, model: 'test' }).hits.map((h) => h.id), [id2]);
  store.rekey(crypto.randomBytes(32));
  assert.equal(store.vectorStats('test').have, 0);
  assert.equal(store.pendingVectors('test').length, 1);
});

test('embedder off: describes itself and embeds nothing', async () => {
  const e = new Embedder({ cacheDir: MODELS, disabled: true });
  assert.equal(await e.embed(['x']), null);
  assert.match(e.describe(), /off/);
});

test('real model over MCP: Danish and English questions find memories by meaning', { timeout: 600e3 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-sem-e2e-'));
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server],
    env: { ...process.env, YROMEM_DIR: dir, YROMEM_KEY: crypto.randomBytes(32).toString('hex'), YROMEM_SEMANTIC: '', YROMEM_MODEL_DIR: MODELS },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'e2e', version: '0' });
  await client.connect(transport);
  try {
    const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text;
    for (const content of ['Johan har en hund der hedder Bølle', 'Johan er allergisk over for nødder',
      'Johan foretrækker korte svar på dansk', 'Projektet bruger pnpm og vitest', 'Faktura 1042 til Novo er ubetalt']) {
      await call('memory_remember', { content });
    }
    // Modellen er hentet i forvejen her: allerede den første søgning efter at have gemt finder efter betydning.
    if (fs.existsSync(path.join(MODELS, 'Xenova'))) assert.match(await call('memory_recall', { query: 'kæledyr', limit: 1 }), /hund/);
    // Første søgning venter på modellen (hentes første gang); prøv indtil vektorerne er lavet.
    let status = '';
    for (let i = 0; i < 300 && !/5\/5 memories indexed/.test(status); i++) {
      await call('memory_recall', { query: 'warmup' });
      status = await call('memory_status');
      if (!/5\/5/.test(status)) await new Promise((r) => setTimeout(r, 1000));
    }
    assert.match(status, /Meaning search: on · 5\/5 memories indexed/);
    const top = async (query) => (await call('memory_recall', { query, limit: 1 })).split('\n')[3];
    assert.match(await top('kæledyr'), /hund/);
    assert.match(await top('pet'), /hund/);
    assert.match(await top('what food should I avoid'), /nødder/);
    assert.match(await top('hvilke værktøjer bruger projektet'), /pnpm/);
    assert.match(await top('package manager'), /pnpm/);
    assert.match(await top('hvordan vil han have svar'), /korte svar/);
    // Ord virker stadig, også for tal og navne.
    assert.match(await top('1042'), /Faktura 1042/);
  } finally {
    await client.close();
  }
});

test('embedder: a broken model folder falls back to word search instead of failing', async () => {
  const e = new Embedder({ cacheDir: '/dev/null/models', disabled: false });
  assert.equal(await e.embed(['x']), null);
  assert.match(e.describe(), /waiting .*word search/);
});

test('embedder: on an unsupported computer it says so and never starts the model', async () => {
  const e = new Embedder({ cacheDir: MODELS, disabled: false, supported: false });
  assert.equal(await e.embed(['x']), null);
  assert.equal(e.child, null);
  assert.match(e.describe(), /not available on this computer/);
});

test('embedder: the WebAssembly version gives the same meaning search as the fast one', { timeout: 300e3 }, async () => {
  const fast = new Embedder({ cacheDir: MODELS, disabled: false, backend: 'native' });
  const wasm = new Embedder({ cacheDir: MODELS, disabled: false, backend: 'wasm' });
  try {
    const texts = ['Jeg har en hund der hedder Bølle', 'Hvilke kæledyr har jeg?', 'Faktura 1042 til Novo forfalder mandag'];
    const [a, b] = [await fast.embed(texts), await wasm.embed(texts)];
    assert.ok(b, `wasm: ${wasm.describe()}`);
    assert.equal(wasm.describe(), 'on (WebAssembly version)');
    const dot = (x, y) => x.reduce((n, v, i) => n + v * y[i], 0);
    for (let i = 0; i < 3; i++) assert.ok(dot(a[i], b[i]) > 0.98, `sentence ${i}: ${dot(a[i], b[i])}`);
    assert.ok(dot(b[0], b[1]) > dot(b[0], b[2]) + 0.2, 'dog is closer to pets than to the invoice');
  } finally { fast.unload(); wasm.unload(); }
});

test('embedder: if the fast runtime cannot start, the WebAssembly version takes over', { timeout: 300e3 }, async () => {
  process.env.YROMEM_TEST_NATIVE_FAIL = '1';
  const logs = [];
  const e = new Embedder({ cacheDir: MODELS, disabled: false, backend: 'native', log: (m) => logs.push(m) });
  try {
    const v = await e.embed(['Bølle er en labrador']);
    assert.ok(v?.[0]?.length > 100, e.describe());
    assert.equal(e.backend, 'wasm');
    assert.equal(e.state, 'ready');
    assert.ok(logs.some((l) => /using the WebAssembly version/.test(l)));
  } finally { delete process.env.YROMEM_TEST_NATIVE_FAIL; e.unload(); }
});

test('real model over MCP: memory_tidy finds duplicates said in other words, but not different facts', { timeout: 600e3 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-sem-tidy-'));
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server],
    env: { ...process.env, YROMEM_DIR: dir, YROMEM_KEY: crypto.randomBytes(32).toString('hex'), YROMEM_SEMANTIC: '', YROMEM_MODEL_DIR: MODELS },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'e2e', version: '0' });
  await client.connect(transport);
  try {
    const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text;
    const ids = {};
    for (const content of ['Johan har en hund der hedder Bølle', 'Johan bor i Aarhus', 'Johan kører en Tesla Model 3',
      'Johans hund hedder Bølle', 'Johan bor i København', 'Johan kører en Tesla Model Y']) {
      ids[content] = (await call('memory_remember', { content })).match(/\[(m_\w+)\]/)[1];
    }
    const plan = await call('memory_tidy', { action: 'plan' });
    assert.match(plan, /^1 candidate\(s\)/);
    assert.match(plan, new RegExp(`duplicate: \\[${ids['Johan har en hund der hedder Bølle']}\\][\\s\\S]*merge into ${ids['Johans hund hedder Bølle']}`));
    const done = await call('memory_tidy', { action: 'apply', decisions: [{ id: ids['Johan har en hund der hedder Bølle'], action: 'merge', into: ids['Johans hund hedder Bølle'] }] });
    assert.match(done, /1 merged/);
    assert.match(await call('memory_tidy', { action: 'plan' }), /Nothing looks outdated/);
  } finally { await client.close(); }
});

test('embedder as a thread (Claude Desktop\'s built-in Node cannot start processes): both runtimes, closing and reopening', { timeout: 300e3 }, async () => {
  const texts = ['Jeg har en hund der hedder Bølle', 'Hvilke kæledyr har jeg?'];
  const dot = (x, y) => x.reduce((n, v, i) => n + v * y[i], 0);
  for (const backend of ['native', 'wasm']) {
    const e = new Embedder({ cacheDir: MODELS, disabled: false, backend, thread: true });
    try {
      const a = await e.embed(texts);
      assert.ok(a, `${backend}: ${e.describe()}`);
      assert.ok(dot(a[0], a[1]) > 0.4, `${backend} similarity`);
      e.unload();
      assert.equal(e.state, 'idle');
      const b = await e.embed(texts); // en ny tråd indlæser runtime igen
      assert.ok(b && Math.abs(dot(a[0], a[1]) - dot(b[0], b[1])) < 1e-4, `${backend} after reopening: ${e.describe()}`);
    } finally { e.unload(); }
  }
});

test('embedder as a thread: if the fast runtime cannot start, the WebAssembly version takes over', { timeout: 300e3 }, async () => {
  process.env.YROMEM_TEST_NATIVE_FAIL = '1';
  const e = new Embedder({ cacheDir: MODELS, disabled: false, backend: 'native', thread: true });
  try {
    const v = await e.embed(['Bølle er en labrador']);
    assert.ok(v?.[0]?.length > 100, e.describe());
    assert.equal(e.describe(), 'on (WebAssembly version)');
  } finally { delete process.env.YROMEM_TEST_NATIVE_FAIL; e.unload(); }
});
