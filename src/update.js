// Besked om nye versioner: yromem læser højst en gang i døgnet en lille offentlig fil (latest.json i det offentlige
// repo) med det nyeste versionsnummer og et par linjer om nyhederne. Der sendes intet om brugeren eller hukommelsen;
// GitHub ser kun en IP-adresse. Slås fra med YROMEM_UPDATE_CHECK=off.
// Svaret gemmes i <datamappe>/update.json, så briefet kan vise beskeden uden at vente på netværket.
import fs from 'node:fs';
import path from 'node:path';

export const UPDATE_URL = 'https://raw.githubusercontent.com/johanschnor/yromem/main/latest.json';
const DAY = 86400e3;
const REMIND_DAYS = 7;

const file = (dataDir) => path.join(dataDir, 'update.json');

function read(dataDir) {
  try { return JSON.parse(fs.readFileSync(file(dataDir), 'utf8')); } catch { return {}; }
}
function write(dataDir, st) {
  try { fs.writeFileSync(file(dataDir), JSON.stringify(st, null, 2), { mode: 0o600 }); } catch { /* en skrivefejl må aldrig stoppe yromem */ }
}

/** -1, 0 eller 1 for to versionsnumre som "1.12.1". */
export function compareVersions(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1;
  return 0;
}

const VERSION = /^\d+\.\d+\.\d+$/;
/** Kun de felter, vi bruger, og kun i forventet form: filen kommer fra nettet. */
function clean(j) {
  if (!j || !VERSION.test(String(j.version))) return null;
  const txt = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
  return {
    version: String(j.version),
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(j.date)) ? String(j.date) : null,
    highlights: (Array.isArray(j.highlights) ? j.highlights : []).slice(0, 5).map((h) => txt(h, 200)).filter(Boolean),
  };
}

export function disabled(env = process.env) { return /^(off|0|false|no)$/i.test(String(env.YROMEM_UPDATE_CHECK ?? '')); }

/** Henter latest.json, hvis det er mere end et døgn siden sidst. Fejl (offline, timeout) ignoreres og prøves igen senere. */
export async function checkForUpdate(dataDir, { now = Date.now(), url = process.env.YROMEM_UPDATE_URL || UPDATE_URL, fetchImpl = globalThis.fetch, force = false, env = process.env } = {}) {
  if (disabled(env) || !fetchImpl) return read(dataDir);
  const st = read(dataDir);
  if (!force && typeof st.checked_at === 'number' && now - st.checked_at < DAY) return st;
  st.checked_at = now;
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
    if (r.ok) { const latest = clean(await r.json()); if (latest) st.latest = latest; }
  } catch { /* offline eller GitHub nede: brug det, vi kendte i forvejen */ }
  write(dataDir, st);
  return st;
}

const HOW = 'To update, download yromem.mcpb from https://github.com/johanschnor/yromem/releases/latest and double-click it; ' +
  'in Claude Desktop that replaces the old version and keeps the settings and memories. In Codex or Cursor, unpack it over ~/.yromem/app as in the README.';

/** Linje til memory_status. */
export function statusLine(dataDir, current, env = process.env) {
  if (disabled(env)) return 'Updates: not checked (YROMEM_UPDATE_CHECK=off)';
  const st = read(dataDir);
  if (st.latest && compareVersions(st.latest.version, current) > 0) {
    return `Updates: yromem ${st.latest.version} is available (this is ${current})${st.latest.highlights.length ? ': ' + st.latest.highlights.join('; ') : ''}. ${HOW}`;
  }
  return typeof st.checked_at === 'number' ? `Updates: up to date (${current}, checked ${new Date(st.checked_at).toISOString().slice(0, 10)})` : `Updates: ${current}, not checked yet`;
}

/** Tekst til briefet, når der er en ny version: første gang og igen efter 7 dage, ellers tom. Markerer den som vist. */
export function briefNote(dataDir, current, { now = Date.now(), env = process.env } = {}) {
  if (disabled(env)) return '';
  const st = read(dataDir);
  const l = st.latest;
  if (!l || compareVersions(l.version, current) <= 0) return '';
  if (st.shown_version === l.version && now - (st.shown_at || 0) < REMIND_DAYS * DAY) return '';
  st.shown_version = l.version;
  st.shown_at = now;
  write(dataDir, st);
  return `\n## Update available\n- yromem ${l.version} is out (this computer has ${current})${l.highlights.length ? '. New: ' + l.highlights.join('; ') : ''}.\n` +
    '- Mention it once in this conversation, in one short line at the end of your first reply, e.g. "By the way, yromem ' + l.version + ' is out. Want to know how to update?". ' +
    'If the user came with a task, still add the line after your answer, without letting it interrupt the task. Explain how only if they ask: ' + HOW;
}
