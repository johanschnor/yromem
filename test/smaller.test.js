// De mindre ting: ugens opsummering, backup af nøglen (og gendannelse af sig selv) og betydningssøgning på Windows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MemoryStore, weekRange, formatRecap } from '../src/store.js';
import { startViewer } from '../src/viewer.js';
import * as kb from '../src/keybackup.js';

process.env.YROMEM_KEY = crypto.randomBytes(32).toString('hex');
const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-small-'));
const DAY = 86400e3;
const at = (y, m, d, h = 10) => new Date(y, m - 1, d, h).getTime();

/** Uden YROMEM_KEY og uden nøgleringen: nøglen ligger i master.key, så testene aldrig rører brugerens rigtige nøglering. */
function fileKeys(fn) {
  const saved = { key: process.env.YROMEM_KEY, store: process.env.YROMEM_KEYSTORE };
  delete process.env.YROMEM_KEY; process.env.YROMEM_KEYSTORE = 'file';
  try { return fn(); } finally { process.env.YROMEM_KEY = saved.key; if (saved.store === undefined) delete process.env.YROMEM_KEYSTORE; else process.env.YROMEM_KEYSTORE = saved.store; }
}
const fileEnv = () => { const e = { ...process.env, YROMEM_KEYSTORE: 'file', YROMEM_NO_BROWSER: '1' }; delete e.YROMEM_KEY; return e; };

test('weeks run Monday to Monday with ISO week numbers, also across the new year', () => {
  const w = weekRange(at(2026, 12, 11));
  assert.deepEqual([w.week, w.year, new Date(w.from).getDay(), (w.to - w.from) / DAY], [50, 2026, 1, 7]);
  assert.equal(new Date(w.from).getDate(), 7);
  assert.equal(weekRange(at(2026, 12, 11), -1).week, 49);
  assert.deepEqual([weekRange(at(2027, 1, 1)).week, weekRange(at(2027, 1, 1)).year], [53, 2026]);
  assert.equal(weekRange(at(2027, 1, 4)).week, 1);
  assert.equal(weekRange(at(2026, 12, 14, 0)).week, 51, 'Monday at midnight starts the new week');
});

test('recap: new, changed, done, ended, happened, conversations and what comes next; wrong ones do not count', () => {
  let t = at(2026, 11, 20);
  const s = new MemoryStore({ dataDir: tmp(), now: () => t });
  const city = s.remember({ content: 'Johan bor i Aarhus', subject: 'user.home' }).id;
  const task = s.remember({ content: 'Send faktura til Novo', kind: 'task' }).id;
  const job = s.remember({ content: 'Johan arbejder hos OFFLIST' }).id;
  t = at(2026, 12, 8); // tirsdag i uge 50
  s.remember({ content: 'Johan bor i København', subject: 'user.home', supersedes: [city] });
  s.invalidate({ id: task });
  s.invalidate({ id: job });
  s.remember({ content: 'Johan har fået en hund', importance: 4 });
  s.remember({ content: 'Ring til dyrlægen', kind: 'task', due: '2026-12-16' });
  s.remember({ content: 'Møde med banken', kind: 'event', valid_from: '2026-12-09' });
  s.remember({ content: 'Talte om hunden og flytningen', kind: 'episode' });
  s.invalidate({ id: s.remember({ content: 'Forkert: Johan har en kat' }).id, mode: 'retracted' });
  s.remember({ content: 'Ida har fødselsdag', due: '2019-12-17', recurs: 'yearly' });
  t = at(2026, 12, 11);
  const w = weekRange(t);
  const r = s.recap({ from: w.from, to: w.to });
  const c = (xs) => xs.map((x) => (x.m ?? x).content);
  assert.deepEqual(c(r.new), ['Johan har fået en hund', 'Ida har fødselsdag']);
  assert.deepEqual(r.changed.map((x) => [x.m.content, x.was.content]), [['Johan bor i København', 'Johan bor i Aarhus']]);
  assert.deepEqual([c(r.done), c(r.ended), c(r.tasks)], [['Send faktura til Novo'], ['Johan arbejder hos OFFLIST'], ['Ring til dyrlægen']]);
  assert.deepEqual([c(r.happened), c(r.conversations)], [['Møde med banken'], ['Talte om hunden og flytningen']]);
  assert.deepEqual(c(r.coming), ['Ring til dyrlægen', 'Ida har fødselsdag']);
  assert.equal(r.total, 8);
  const txt = formatRecap(r, 'This week (week 50, 2026)');
  assert.match(txt, /^This week \(week 50, 2026\) · Mon 7 Dec – Sun 13 Dec/);
  assert.match(txt, /Changed \(1\):\n- \[m_\w+\] Johan bor i København \(was: Johan bor i Aarhus\)/);
  assert.match(txt, /Coming up the week after \(2\):\n- Wed 16 Dec .*dyrlægen\n- Thu 17 Dec .*Ida har fødselsdag \(every year\)/);
  assert.ok(!/kat/.test(txt));
  assert.match(formatRecap(s.recap({ from: w.from - 30 * DAY, to: w.from - 29 * DAY }), 'X'), /nothing new was stored/);
});

test('brief: "Last week" once, in the first conversation of a new week, and only when something happened', () => {
  let t = at(2026, 12, 8);
  const s = new MemoryStore({ dataDir: tmp(), now: () => t });
  s.remember({ content: 'Johan har fået en hund', importance: 4 });
  s.remember({ content: 'Møde med banken', kind: 'event' });
  const task = s.remember({ content: 'Send faktura', kind: 'task' }).id;
  s.invalidate({ id: task });
  assert.ok(!/## Last week/.test(s.brief()), 'nothing last week');
  t = at(2026, 12, 14, 9);
  const b = s.brief();
  assert.match(b, /## Last week \(week 50\): 2 new, 1 tasks done, 1 happened/);
  assert.match(b, /- done: \[m_\w+\] Send faktura/);
  assert.match(b, /end your first reply with one short offer/);
  t += 3600e3;
  assert.ok(!/## Last week/.test(s.brief()), 'only once a week');
  t = at(2026, 12, 21);
  assert.ok(!/## Last week/.test(s.brief()), 'a quiet week is not mentioned');
});

test('key backup: written to the chosen folder, kept current, never next to the data, and restorable', () => fileKeys(() => {
  const data = tmp(), usb = tmp(), syncDir = tmp();
  const s = new MemoryStore({ dataDir: data });
  s.remember({ content: 'Johan bor i Aarhus' });
  const hex = fs.readFileSync(path.join(data, 'master.key'), 'utf8').trim();
  s.close();
  assert.deepEqual(kb.backupStatus(data), { on: false });
  assert.equal(kb.refreshBackup(data).state, 'off');
  assert.throws(() => kb.setBackupFolder(data, path.join(usb, 'nope')), /Folder not found/);
  assert.throws(() => kb.setBackupFolder(data, data), /yromem's own data folder/);
  assert.throws(() => kb.setBackupFolder(data, path.join(syncDir), { avoid: [[syncDir, 'the sync folder']] }), /the sync folder/);
  fs.mkdirSync(path.join(syncDir, 'sub'));
  assert.throws(() => kb.setBackupFolder(data, path.join(syncDir, 'sub'), { avoid: [[syncDir, 'the sync folder']] }), /the sync folder/);

  const r = kb.setBackupFolder(data, usb);
  assert.equal(r.state, 'written');
  const text = fs.readFileSync(r.file, 'utf8');
  assert.equal(kb.readKeyFromText(text), hex);
  assert.match(text, /Keep it private[\s\S]*key restore/i);
  assert.equal(fs.statSync(r.file).mode & 0o777, 0o600);
  assert.equal(kb.refreshBackup(data).state, 'unchanged');
  fs.writeFileSync(r.file, 'tampered');
  assert.equal(kb.backupStatus(data).current, false);
  assert.equal(kb.refreshBackup(data).state, 'written');
  assert.equal(kb.backupStatus(data).current, true);

  // Disken er ikke tilsluttet: ingen fejl, bare "missing".
  const st = kb.readSettings(data);
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ ...st, key_backup_dir: path.join(usb, 'unplugged') }));
  assert.equal(kb.refreshBackup(data).state, 'missing');
  assert.equal(kb.backupStatus(data).reachable, false);
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify(st));

  // Gendannelse: kun med den rigtige nøgle.
  fs.rmSync(path.join(data, 'master.key'));
  assert.throws(() => new MemoryStore({ dataDir: data }), /no master key was found/);
  const other = path.join(tmp(), kb.BACKUP_NAME);
  fs.writeFileSync(other, `key: ${crypto.randomBytes(32).toString('hex')}\n`);
  assert.throws(() => kb.restoreKey(data, other), /does not belong to the memory/);
  assert.throws(() => kb.restoreKey(data, path.join(data, 'settings.json')), /not a yromem key backup/);
  assert.equal(kb.tryAutoRestore(data).where, 'file');
  const back = new MemoryStore({ dataDir: data });
  assert.equal(back.recall({ query: 'Aarhus' }).hits.length, 1);
  back.close();
  assert.match(kb.turnOff(data), /yromem-key-backup\.txt$/);
  assert.equal(kb.backupStatus(data).on, false);
}));

test('MCP: memory_key_backup, and a missing key is restored from the backup at start', async () => {
  const data = tmp(), usb = tmp();
  const start = async (name) => {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server], env: { ...fileEnv(), YROMEM_DIR: data }, stderr: 'pipe' });
    const client = new Client({ name, version: '0' });
    await client.connect(transport);
    return { client, call: async (n, a = {}) => (await client.callTool({ name: n, arguments: a })).content[0].text };
  };
  let { client, call } = await start('claude-ai');
  try {
    await call('memory_remember', { content: 'Johan har en hund der hedder Bølle' });
    assert.match(await call('memory_key_backup', { action: 'status' }), /kept in a file in .* Key backup: off/);
    assert.match(await call('memory_key_backup', { action: 'set', folder: data }), /Error: Choose another folder/);
    const set = await call('memory_key_backup', { action: 'set', folder: usb });
    assert.match(set, /Key backup is on: .*yromem-key-backup\.txt \(fingerprint [0-9a-f]{12}\)/);
    assert.ok(!set.includes(fs.readFileSync(path.join(data, 'master.key'), 'utf8').trim()), 'the key never appears in the chat');
    assert.match(await call('memory_key_backup', { action: 'status' }), /Key backup: on · .* · up to date/);
    assert.match(await call('memory_status'), /Key backup: on · .* · up to date/);
  } finally { await client.close(); }

  fs.rmSync(path.join(data, 'master.key')); // fx en geninstalleret computer
  ({ client, call } = await start('claude-ai'));
  try {
    assert.match(await call('memory_recall', { query: 'Bølle' }), /hund der hedder Bølle/);
    assert.ok(fs.existsSync(path.join(data, 'master.key')));
    assert.match(await call('memory_key_backup', { action: 'off' }), /Key backup is off\. The last backup is still at /);
  } finally { await client.close(); }
});

test('MCP: the brief suggests a key backup once, when there is something to lose', async () => {
  const data = tmp();
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server], env: { ...fileEnv(), YROMEM_DIR: data } });
  const client = new Client({ name: 'claude-ai', version: '0' });
  await client.connect(transport);
  try {
    const call = async (n, a = {}) => (await client.callTool({ name: n, arguments: a })).content[0].text;
    assert.ok(!/memory_key_backup/.test(await call('memory_brief')), 'not with an empty memory');
    for (let i = 0; i < 20; i++) await call('memory_remember', { content: `Fakta nummer ${i} om Johans projekt ${'abcdefghijklmnopqrstu'[i]}` });
    assert.match(await call('memory_brief'), /The key to this memory exists only on this computer[\s\S]*memory_key_backup/);
    assert.ok(!/memory_key_backup/.test(await call('memory_brief')), 'once a month at most');
  } finally { await client.close(); }
});

test('CLI: key backup and key restore', () => {
  const data = tmp(), usb = tmp();
  fileKeys(() => { const s = new MemoryStore({ dataDir: data }); s.remember({ content: 'Johan bor i Aarhus' }); s.close(); });
  const run = (...a) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...a], { env: { ...fileEnv(), YROMEM_DIR: data }, encoding: 'utf8' });
  assert.match(run('key', 'backup', usb), /Key backup written to .*yromem-key-backup\.txt/);
  assert.match(run('key', 'backup'), /up to date/);
  fs.rmSync(path.join(data, 'master.key'));
  assert.match(run('key', 'restore', path.join(usb, kb.BACKUP_NAME)), /Key restored \(fingerprint [0-9a-f]{12}\) to master\.key/);
});

test('overview page: week recap', async () => {
  const s = new MemoryStore({ dataDir: tmp() });
  const old = s.remember({ content: 'Johan bor i Aarhus' }).id;
  s.edit({ id: old, content: 'Johan bor i Aarhus C' });
  s.remember({ content: 'Møde med banken', kind: 'event' });
  const v = await startViewer({ stores: () => [{ scope: 'personal', store: s }] });
  try {
    const r = await (await fetch(v.url + 'api/recap?offset=0')).json();
    assert.equal(r.week, weekRange(Date.now()).week);
    assert.deepEqual(r.changed.map((x) => [x.m.content, x.was.content, x.m.scope]), [['Johan bor i Aarhus C', 'Johan bor i Aarhus', 'personal']]);
    assert.deepEqual(r.happened.map((m) => m.content), ['Møde med banken']);
    assert.equal((await (await fetch(v.url + 'api/recap?offset=-1')).json()).changed.length, 0);
  } finally { v.close(); }
});

test('the fast runtime is used on Apple Silicon Macs and 64-bit Windows, WebAssembly everywhere else', async () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../src/embed.js', import.meta.url)), 'utf8');
  const expr = src.match(/export const NATIVE = (.*);/)[1];
  const native = (platform, arch) => new Function('process', `return ${expr}`)({ platform, arch });
  assert.deepEqual([native('darwin', 'arm64'), native('win32', 'x64'), native('darwin', 'x64'), native('win32', 'arm64'), native('linux', 'x64')],
    [true, true, false, false, false]);
  const worker = fs.readFileSync(fileURLToPath(new URL('../src/embed-worker.js', import.meta.url)), 'utf8');
  assert.match(worker, /device: 'cpu'/);
  assert.match(worker, /executionProviders: \['wasm'\]/);
});

test('Claude Desktop can start it: the script is the first argument after node, and no SQLite warning is printed', async () => {
  const m = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../manifest.json', import.meta.url)), 'utf8'));
  // Claude Desktops indbyggede Node bruger det første argument efter "node" som scriptet.
  assert.equal(m.server.mcp_config.command, 'node');
  assert.match(m.server.mcp_config.args[0], /^\$\{__dirname\}\/src\/server\.js$/);
  const { spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-noflag-'));
  try {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../src/server.js', import.meta.url))], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n',
      env: { ...process.env, YROMEM_DIR: dir, YROMEM_KEY: 'ab'.repeat(32), YROMEM_SEMANTIC: 'off', YROMEM_NO_BROWSER: '1' }, encoding: 'utf8', timeout: 20e3 });
    assert.match(r.stdout, /"serverInfo":\{"name":"yromem"/);
    assert.doesNotMatch(r.stderr, /ExperimentalWarning|SQLite is an experimental/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
