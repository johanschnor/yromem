#!/usr/bin/env node
// yromem CLI: setup codex|cursor | view | status | brief | recall <tekst> | timeline [fra] [til] | export <fil> | export-md [mappe] | sync [mappe] | pair [mappe] | join <kode> [mappe] | key [show|import <hex>|backup <mappe>|restore <fil>]
import './quiet.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { MemoryStore, formatMemory, formatTimelineEntry } from './store.js';
import { Sync, syncDirFromEnv } from './sync.js';
import { readMasterKeyHex, saveMasterKey, Vault } from './crypto.js';
import { createPairing, redeemPairing, pairingExists, qrAscii } from './pair.js';
import { keyMatchesFolder } from './sync.js';

const dataDir = process.env.YROMEM_DIR || path.join(os.homedir(), '.yromem');
const [cmd = 'status', ...rest] = process.argv.slice(2);

if (cmd === 'key' && rest[0] === 'restore') {
  const { restoreKey } = await import('./keybackup.js');
  if (!rest[1]) { console.error('usage: yromem key restore <path to yromem-key-backup.txt>'); process.exit(1); }
  try {
    const r = restoreKey(dataDir, rest[1]);
    console.log(`Key restored (fingerprint ${r.fingerprint}) to ${r.where === 'keychain' ? 'the macOS Keychain' : r.where === 'env' ? 'YROMEM_KEY' : 'master.key in ' + dataDir}. Restart your AI app.`);
  } catch (e) { console.error(e.message); process.exit(1); }
  process.exit(0);
}
if (cmd === 'key' && rest[0] === 'backup') {
  const { setBackupFolder, backupStatus } = await import('./keybackup.js');
  try {
    if (!rest[1]) { const st = backupStatus(dataDir); console.log(st.on ? `Key backup: ${st.file} (${st.current ? 'up to date' : st.reachable ? 'NOT up to date' : 'folder not connected'})` : 'Key backup: off. usage: yromem key backup <folder>'); process.exit(0); }
    const r = setBackupFolder(dataDir, rest[1], { avoid: [[syncDirFromEnv(), 'the sync folder']] });
    console.log(`Key backup written to ${r.file} (fingerprint ${r.fingerprint}). yromem keeps it up to date. Keep that folder private.`);
  } catch (e) { console.error(e.message); process.exit(1); }
  process.exit(0);
}
if (cmd === 'key' && rest[0] === 'show') {
  console.log(readMasterKeyHex(dataDir));
  console.error('This key decrypts all your memories. Only paste it into yromem on your own computers.');
  process.exit(0);
}
if (cmd === 'key' && rest[0] === 'import') {
  const hex = rest[1];
  if (!hex) { console.error('usage: yromem key import <64 hex chars from "yromem key show" on your first computer>'); process.exit(1); }
  const db = path.join(dataDir, 'memory.db');
  if (fs.existsSync(db)) {
    const s = new MemoryStore({ dataDir }); const n = s.count(); s.close();
    if (n > 0) {
      console.error(`Refusing: ${dataDir} already holds ${n} memories, and a new key would make them unreadable. Move that folder away first.`);
      process.exit(1);
    }
    for (const f of ['memory.db', 'memory.db-wal', 'memory.db-shm', 'master.key']) fs.rmSync(path.join(dataDir, f), { force: true });
  }
  console.log(`Key saved (${saveMasterKey(dataDir, hex)}). Restart your AI apps (Claude, Codex, Cursor) so yromem picks it up.`);
  process.exit(0);
}
if (cmd === 'join') {
  const dir = syncDirFromEnv() || rest[1];
  if (!rest[0] || !dir) { console.error('usage: yromem join <code> <sync folder>  (or set YROMEM_SYNC_DIR)'); process.exit(1); }
  if (fs.existsSync(path.join(dataDir, 'memory.db'))) {
    const s = new MemoryStore({ dataDir }); const n = s.count(); s.close();
    if (n > 0) { console.error(`Refusing: ${dataDir} already holds ${n} memories of its own.`); process.exit(1); }
  }
  let key;
  try { key = redeemPairing(dir, rest[0]); } catch (e) { console.error(`Could not join: ${e.message}`); process.exit(1); }
  if (keyMatchesFolder(dir, new Vault(key)) === false) { console.error('That code belongs to a different sync folder.'); process.exit(1); }
  for (const f of ['memory.db', 'memory.db-wal', 'memory.db-shm', 'master.key']) fs.rmSync(path.join(dataDir, f), { force: true });
  saveMasterKey(dataDir, key.toString('hex'));
  const s = new MemoryStore({ dataDir });
  const r = new Sync(s, dir).run(); s.close();
  console.log(`Connected · ${r.pulled} change(s) from your other computer. Restart your AI apps (Claude, Codex, Cursor) so yromem picks up the key.`);
  process.exit(0);
}
if (cmd === 'pair') {
  const dir = rest[0] || syncDirFromEnv();
  if (!dir) { console.error('usage: yromem pair <sync folder>  (or set YROMEM_SYNC_DIR)'); process.exit(1); }
  const s = new MemoryStore({ dataDir });
  try { new Sync(s, dir).run(); } catch (e) { console.error(`Sync failed: ${e.message}`); process.exit(1); } finally { s.close(); }
  const p = createPairing(dir, Buffer.from(readMasterKeyHex(dataDir), 'hex'));
  console.log(qrAscii(p.code));
  console.log(`Code: ${p.code}  (valid 10 minutes)`);
  console.log('On the new computer: ask your AI to join the yromem memory and scan this, or run: yromem join <code> <sync folder>');
  const t = setInterval(() => {
    if (!pairingExists(dir, p.id)) { console.log('The other computer is connected.'); clearInterval(t); }
    else if (Date.now() > p.expires_at) { console.log('Expired.'); fs.rmSync(p.file, { force: true }); clearInterval(t); }
  }, 2000);
} else if (cmd === 'key') {
  console.log('Show the key to copy it to another computer: yromem key show');
  console.log('Backup your master key (without it the memory cannot be decrypted):');
  console.log('  security find-generic-password -s yromem -a master-key -w');
  console.log(`or the file ${path.join(dataDir, 'master.key')} if Keychain is not used.`);
  process.exit(0);
}

if (cmd === 'setup') {
  const { setup, status, CLIENTS, SetupError } = await import('./setup.js');
  const [client, ...args] = rest;
  const usage = 'usage: yromem setup codex|cursor [--sync <folder>] [--team <folder>] [--name <your name>] ' +
    '[--dir <memory folder>] [--project <folder>] [--remove] [--dry-run]\n       yromem setup status';
  if (!client || client === 'status') {
    for (const r of status()) {
      console.log(`${CLIENTS[r.client].padEnd(7)} ${r.configured ? (r.problems.length ? 'configured, but:' : 'connected') : 'not set up'}`);
      r.problems?.forEach((x) => console.log(`        ! ${x}`));
    }
    if (!client) console.log(`\n${usage}`);
    process.exit(0);
  }
  const opts = {};
  // --license er fra før yromem blev gratis: tages stadig imod (gamle vejledninger), men bruges ikke.
  const flags = { '--license': 'license', '--sync': 'sync', '--team': 'team', '--name': 'name', '--dir': 'dir', '--project': 'project' };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--remove') opts.remove = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (flags[a] && i + 1 < args.length) opts[flags[a]] = args[++i];
    else { console.error(`unknown option ${a}\n${usage}`); process.exit(1); }
  }
  const run = () => setup(client, opts);
  let r;
  try { r = run(); }
  catch (e) {
    if (!(e instanceof SetupError)) throw e;
    console.error(`Setup failed: ${e.message}`); process.exit(1);
  }
  const verb = opts.dryRun ? 'Would change' : 'Changed';
  console.log(r.changed.length ? `${verb}:\n${r.changed.map((f) => `  ${f}`).join('\n')}` : 'Nothing to change; already set up.');
  if (!opts.remove && !opts.dryRun) console.log(`\nyromem is connected to ${CLIENTS[client]}.`);
  r.notes.forEach((n) => console.log(`- ${n}`));
  process.exit(0);
}

const store = new MemoryStore({ dataDir });
switch (cmd) {
  case 'status': {
    const v = store.verify(); const s = store.stats();
    console.log(`integrity ${v.ok ? 'OK' : 'FAILED'} · ${v.ledger_entries} ledger entries · ${s.n} memories`);
    v.problems.forEach((p) => console.log('  !', p));
    console.log(`${s.raw} B plaintext → ${s.stored} B encrypted · key: ${s.key_source} · ${s.data_dir}`);
    break;
  }
  case 'brief': console.log(store.brief({ budget_tokens: 4000 })); break;
  case 'recall': console.log(store.recall({ query: rest.join(' '), include_history: true }).hits.map((m) => formatMemory(m)).join('\n')); break;
  case 'timeline': console.log(store.timeline({ from: rest[0], to: rest[1], limit: 300 }).entries.map((e) => formatTimelineEntry(e)).join('\n')); break;
  case 'export-md': {
    const { renderMarkdown, writeMarkdownExport, defaultExportDir } = await import('./mdexport.js');
    const r = writeMarkdownExport(rest[0] || defaultExportDir(), [['', renderMarkdown(store.exportAll().memories)]]);
    console.log(`${r.files} Markdown files written to ${r.dir} (plain text, NOT encrypted). Open yromem.md, or the folder as an Obsidian vault.`);
    break;
  }
  case 'export': {
    if (!rest[0]) { console.error('usage: yromem export <file.json>  (writes DECRYPTED plaintext)'); process.exit(1); }
    fs.writeFileSync(rest[0], JSON.stringify(store.exportAll(), null, 2), { mode: 0o600 });
    console.log(`Decrypted export written to ${rest[0]} (keep it safe).`);
    break;
  }
  case 'pair': break; // håndteret ovenfor; venter på den anden computer
  case 'view': {
    const { startViewer } = await import('./viewer.js');
    const { Embedder } = await import('./embed.js');
    const { openBrowser } = await import('./pairui.js');
    const embedder = new Embedder({ cacheDir: process.env.YROMEM_MODEL_DIR || path.join(dataDir, 'models') });
    const v = await startViewer({
      stores: () => [{ scope: 'personal', store }], keepAlive: true,
      embed: async (q) => {
        const r = await embedder.embedWithin([q], 8e3);
        if (!r) return null;
        // Nye eller rettede hukommelser får deres vektor først, så de også findes efter betydning.
        for (let todo = store.pendingVectors(embedder.id, 32); todo.length; todo = store.pendingVectors(embedder.id, 32)) {
          const v = await embedder.embed(todo.map((t) => t.text));
          if (!v) break;
          store.putVectors(embedder.id, todo.map((t, i) => ({ id: t.id, vec: v[i] })));
        }
        return { vec: r[0], model: embedder.id };
      },
    });
    console.log(`Your memory overview: ${v.url}\nOnly on this computer. Press Ctrl+C to stop.`);
    openBrowser(v.url);
    await new Promise((r) => v.server.on('close', r));
    break;
  }
  case 'sync': {
    const dir = rest[0] || syncDirFromEnv();
    if (!dir) { console.error('usage: yromem sync <folder>  (or set YROMEM_SYNC_DIR)'); process.exit(1); }
    let r;
    try { r = new Sync(store, dir).run(); }
    catch (e) { console.error(`Sync failed: ${e.message}`); store.close(); process.exit(1); }
    console.log(`synced · ${r.pulled} change(s) in from ${r.devices} other computer(s) · ${r.pushed} change(s) out` +
      (r.pending ? ` · ${r.pending} waiting` : '') + (r.waiting.length ? ' · some files still downloading' : ''));
    break;
  }
  default: console.error('commands: setup codex|cursor | view | status | brief | recall <text> | timeline [from] [to] | export <file> | export-md [folder] | sync [folder] | pair [folder] | join <code> [folder] | key [show | import <hex>]'); process.exit(1);
}
store.close();
