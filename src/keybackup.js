// Automatisk backup af hovednøglen til en mappe, brugeren selv vælger (fx et USB-stik eller en anden disk).
// Uden nøglen kan hukommelsen ikke læses; ligger den kun i nøgleringen, er den væk, hvis computeren geninstalleres.
// Nøglen vises aldrig i chatten: den skrives kun til filen, og gendannelse læser den direkte fra filen.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readMasterKeyHex, saveMasterKey, Vault } from './crypto.js';

export const BACKUP_NAME = 'yromem-key-backup.txt';
const settingsFile = (dataDir) => path.join(dataDir, 'settings.json');

export function readSettings(dataDir) {
  try { return JSON.parse(fs.readFileSync(settingsFile(dataDir), 'utf8')); } catch { return {}; }
}
function writeSettings(dataDir, s) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(settingsFile(dataDir), JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
}

const expand = (p) => path.resolve(String(p).trim().replace(/^~(?=\/|\\|$)/, os.homedir()));
const inside = (child, parent) => { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const fingerprint = (hex) => crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex').slice(0, 12);

function content(hex) {
  return [
    'yromem key backup',
    '',
    'This file is the key to your yromem memory. Keep it private and somewhere safe, apart from your computer',
    '(for example a USB stick or an external disk). Anyone who has this file AND your memory files can read your memories.',
    '',
    'To restore it on a reinstalled computer, put your ~/.yromem folder back (for example from Time Machine) and either',
    'start yromem with this folder chosen for key backup, or run:',
    `  node ~/.yromem/app/src/cli.js key restore "<path to this file>"`,
    '',
    `Fingerprint: ${fingerprint(hex)}`,
    `key: ${hex}`,
    '',
  ].join('\n');
}

/** Skriver backuppen (kun hvis den mangler eller er forældet). Returnerer 'written' eller 'unchanged'. */
export function writeBackup(dataDir, dir) {
  const hex = readMasterKeyHex(dataDir);
  const file = path.join(dir, BACKUP_NAME);
  let old = null;
  try { old = fs.readFileSync(file, 'utf8'); } catch { /* ny */ }
  if (old !== null && readKeyFromText(old) === hex) return { state: 'unchanged', file, fingerprint: fingerprint(hex) };
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, content(hex), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* fx FAT-formateret USB-stik */ }
  return { state: 'written', file, fingerprint: fingerprint(hex) };
}

/**
 * Vælger mappen og laver backuppen med det samme. Afviser mapper, hvor nøglen ville ligge sammen med
 * de krypterede hukommelser (datamappen eller sync-mapperne): så ville den ikke beskytte noget.
 */
export function setBackupFolder(dataDir, folder, { avoid = [] } = {}) {
  const dir = expand(folder);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`Folder not found: ${dir}. Choose an existing folder, e.g. on a USB stick or an external disk`);
  for (const [p, what] of [[dataDir, "yromem's own data folder"], ...avoid.filter(([p]) => p)]) {
    const a = expand(p);
    if (inside(dir, a) || inside(a, dir)) throw new Error(`Choose another folder: ${dir} is or contains ${what} (${a}). The key must not lie next to the encrypted memories, or the backup protects nothing`);
  }
  const r = writeBackup(dataDir, dir);
  writeSettings(dataDir, { ...readSettings(dataDir), key_backup_dir: dir, key_backup_at: Date.now() });
  return r;
}

export function turnOff(dataDir) {
  const s = readSettings(dataDir);
  const dir = s.key_backup_dir ?? null;
  delete s.key_backup_dir; delete s.key_backup_at;
  writeSettings(dataDir, s);
  return dir ? path.join(dir, BACKUP_NAME) : null;
}

/** Ved start: holder backuppen opdateret, hvis den er slået til. Fejler aldrig (en frakoblet disk er normalt). */
export function refreshBackup(dataDir) {
  const dir = readSettings(dataDir).key_backup_dir;
  if (!dir) return { state: 'off' };
  const file = path.join(dir, BACKUP_NAME);
  if (!fs.existsSync(dir)) return { state: 'missing', file };
  try {
    const r = writeBackup(dataDir, dir);
    if (r.state === 'written') writeSettings(dataDir, { ...readSettings(dataDir), key_backup_at: Date.now() });
    return r;
  } catch (e) { return { state: 'error', file, error: e.message }; }
}

export function readKeyFromText(text) {
  const m = String(text).match(/^key: ([0-9a-f]{64})\s*$/m);
  return m ? m[1] : null;
}

/** Passer nøglen til hukommelsen i dataDir? (null = der er ingen hukommelse endnu). */
function matchesData(dataDir, hex) {
  const db = path.join(dataDir, 'memory.db');
  if (!fs.existsSync(db)) return null;
  const d = new DatabaseSync(db, { readOnly: true });
  try {
    const row = d.prepare("SELECT v FROM meta WHERE k='keycheck'").get();
    if (!row) return null;
    const { iv, ct } = JSON.parse(row.v);
    try { new Vault(Buffer.from(hex, 'hex')).open(Buffer.from(iv, 'base64'), Buffer.from(ct, 'base64'), 'keycheck'); return true; } catch { return false; }
  } finally { d.close(); }
}

/** Gendanner nøglen fra en backupfil, men kun hvis den passer til hukommelsen på denne computer. */
export function restoreKey(dataDir, file) {
  const f = expand(file);
  const hex = readKeyFromText(fs.readFileSync(f, 'utf8'));
  if (!hex) throw new Error(`${f} is not a yromem key backup`);
  const ok = matchesData(dataDir, hex);
  if (ok === false) throw new Error(`The key in ${f} does not belong to the memory in ${dataDir} (fingerprint ${fingerprint(hex)})`);
  const where = saveMasterKey(dataDir, hex);
  return { where, fingerprint: fingerprint(hex), file: f };
}

/** Ved start, hvis nøglen mangler: prøv backuppen i den valgte mappe. */
export function tryAutoRestore(dataDir) {
  const dir = readSettings(dataDir).key_backup_dir;
  if (!dir) return null;
  const file = path.join(dir, BACKUP_NAME);
  if (!fs.existsSync(file)) return null;
  try { return restoreKey(dataDir, file); } catch { return null; }
}

export function backupStatus(dataDir) {
  const s = readSettings(dataDir);
  if (!s.key_backup_dir) return { on: false };
  const file = path.join(s.key_backup_dir, BACKUP_NAME);
  let current = null;
  try { current = readKeyFromText(fs.readFileSync(file, 'utf8')) === readMasterKeyHex(dataDir); } catch { current = null; }
  return { on: true, dir: s.key_backup_dir, file, at: s.key_backup_at ?? null, reachable: fs.existsSync(s.key_backup_dir), current };
}
