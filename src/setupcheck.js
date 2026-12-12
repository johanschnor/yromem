// Opsætningstjek, så en ny køber ikke ender med en tom hukommelse ved en fejl:
// 1) Er den valgte datamappe tom, mens der ligger en hukommelse i ~/.yromem, siger briefet det (i stedet for at AI'en
//    foreslår at kopiere minderne over, hvilket giver dubletter).
// 2) Kører to forskellige yromem-servere i samme app (fx udvidelsen og en manuel indgang), ser AI'en alle værktøjer
//    to gange og to forskellige hukommelser. Hver server skriver en lille fil i ~/.yromem/running/, så de kan se hinanden.
// Intet indhold læses: kun antallet af aktive minder (status-kolonnen er ikke krypteret) og filernes tidspunkt.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const defaultDir = (home = os.homedir()) => path.join(home, '.yromem');
const off = () => process.env.YROMEM_SETUP_CHECK === 'off'; // kun til tests, så de aldrig rører den rigtige ~/.yromem
const same = (a, b) => path.resolve(a) === path.resolve(b);

/** Aktive minder i en anden yromem-mappe, uden nøgle: { active, changed } eller null. */
export function countMemories(dir) {
  const file = path.join(dir, 'memory.db');
  if (!fs.existsSync(file)) return null;
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const active = db.prepare("SELECT COUNT(*) n FROM memories WHERE status='active'").get().n;
    return { active, changed: fs.statSync(file).mtimeMs };
  } catch { return null; } finally { try { db?.close(); } catch { /* */ } }
}

/** Ligger der en hukommelse i ~/.yromem, mens denne (en anden mappe) næsten er tom? */
export function strayMemory(dataDir, activeHere, { home = os.homedir() } = {}) {
  const def = defaultDir(home);
  if (same(dataDir, def) || activeHere >= 5) return null;
  const other = countMemories(def);
  if (!other || other.active <= Math.max(activeHere, 2)) return null;
  return { dir: def, ...other };
}

const runDir = (home) => path.join(defaultDir(home), 'running');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Melder denne server: { pid, script, dataDir, app }. app udfyldes, når klienten er kendt. Fjernes ved afslutning. */
export function register(info, { home = os.homedir() } = {}) {
  if (off()) return { update() {}, remove() {} };
  const dir = runDir(home);
  const file = path.join(dir, `${process.pid}.json`);
  const write = (extra = {}) => {
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.writeFileSync(file, JSON.stringify({ ...info, ...extra, pid: process.pid, at: Date.now() }), { mode: 0o600 }); }
    catch { /* må aldrig stoppe yromem */ }
  };
  write();
  const remove = () => { try { fs.unlinkSync(file); } catch { /* */ } };
  process.once('exit', remove);
  return { update: (extra) => { Object.assign(info, extra); write(); }, remove };
}

/** Andre levende yromem-servere i samme app, men med andet program eller anden datamappe. Rydder døde filer op. */
export function duplicates(me, { home = os.homedir() } = {}) {
  const dir = runDir(home);
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)); } catch { return []; }
  const out = [];
  for (const f of names) {
    const pid = Number(f.slice(0, -5));
    if (pid === process.pid) continue;
    if (!alive(pid)) { try { fs.unlinkSync(path.join(dir, f)); } catch { /* */ } continue; }
    let o;
    try { o = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (!me.app || o.app !== me.app) continue;
    if (!same(o.script ?? '', me.script ?? '') || !same(o.dataDir ?? '', me.dataDir ?? '')) out.push(o);
  }
  return out;
}

const when = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Tekst til briefet (tom, hvis alt ser rigtigt ud). */
export function briefNote({ dataDir, activeHere, me, home = os.homedir() }) {
  if (off()) return '';
  const lines = [];
  const stray = strayMemory(dataDir, activeHere, { home });
  if (stray) {
    lines.push(`- This memory (folder ${dataDir}) has ${activeHere} memor${activeHere === 1 ? 'y' : 'ies'}, but there is an existing yromem memory with ${stray.active} memories in ${stray.dir} (last changed ${when(stray.changed)}). ` +
      'Most likely a different memory folder was picked when yromem was installed. Tell the user in one short line, before anything else, and suggest: ' +
      'Claude Desktop → Settings → Extensions → yromem → Configure, clear "Memory folder" (empty means ~/.yromem), save, and restart Claude. ' +
      'Do NOT offer to copy or import the memories into this folder: that creates duplicates.');
  }
  const dups = me ? duplicates(me, { home }) : [];
  if (dups.length) {
    lines.push(`- ${dups.length + 1} different yromem servers are connected to ${me.app} at the same time (${[me, ...dups].map((d) => `${d.script} with data ${d.dataDir}`).join('; ')}), ` +
      'so you see every yromem tool twice and two separate memories. Tell the user once, and suggest keeping only the yromem extension: remove the extra "yromem" entry from mcpServers in ' +
      'claude_desktop_config.json (or the app\'s MCP settings) and restart.');
  }
  return lines.length ? '\n## Setup check\n' + lines.join('\n') : '';
}
