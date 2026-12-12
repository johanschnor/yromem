// Eksport til almindelige Markdown-filer, så brugeren aldrig er låst fast. Mappen kan åbnes direkte som en Obsidian-
// boks: personer og ting (entities) bliver egne noter med [[links]], så de hænger sammen i grafen.
// Filerne er IKKE krypterede; det siges tydeligt til brugeren og står øverst i yromem.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pad = (n) => String(n).padStart(2, '0');
const day = (ms) => { if (!ms) return ''; const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const month = (ms) => day(ms).slice(0, 7);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthName = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
/** Filnavn til en note: tegn, som Obsidian eller filsystemet ikke tåler, fjernes. */
export const noteName = (s) => String(s).replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Unnamed';
const oneLine = (s) => String(s ?? '').replace(/\s*\n\s*/g, ' ').trim();
const STATUS = { superseded: 'replaced', ended: 'no longer true', retracted: 'wrong', archived: 'summarised in a digest' };

function line(m, { dates = 'from', person = noteName } = {}) {
  const when = dates === 'range' ? `${day(m.valid_from)} → ${m.valid_to ? day(m.valid_to) : '…'}` : day(m.valid_from);
  const links = (m.entities || []).map((e) => `[[${person(e)}]]`).join(' ');
  const tags = (m.tags || []).map((t) => '#' + String(t).replace(/[^\p{L}\p{N}_/-]/gu, '-')).join(' ');
  const extra = [m.due ? `due ${m.due}` : '', m.recurs ? `every year` : '', m.author ? `by ${m.author}` : '', m.status !== 'active' ? STATUS[m.status] ?? m.status : '']
    .filter(Boolean).join(', ');
  let out = `- ${when} · ${oneLine(m.content)}${extra ? ` (${extra})` : ''}${links ? ' ' + links : ''}${tags ? ' ' + tags : ''} <!-- ${m.id} -->`;
  if (m.origin?.quote) out += `\n  - said: “${oneLine(m.origin.quote)}”`;
  return out;
}
const section = (title, items, opts = {}) => items.length ? `\n## ${title}\n\n${items.map((m) => line(m, { person: section.person, ...opts })).join('\n')}\n` : '';
const byNewest = (a, b) => (b.valid_from ?? 0) - (a.valid_from ?? 0);

/** Laver filerne (navn → indhold) for én hukommelse. */
export function renderMarkdown(memories, { title = 'yromem', now = Date.now(), team = false } = {}) {
  // Teamets noter får egne navne, så de ikke støder sammen med de personlige i Obsidian.
  const N = team ? { now: 'Team now', timeline: 'Team timeline', history: 'Team history', index: 'Team', people: 'Team people and things' }
    : { now: 'Now', timeline: 'Timeline', history: 'History', index: 'yromem', people: 'People and things' };
  const person = (e) => noteName(e) + (team ? ' (team)' : '');
  section.person = person;
  const all = memories.filter((m) => m.status !== 'purged' && m.content !== '[purged]');
  const active = all.filter((m) => m.status === 'active');
  const state = active.filter((m) => ['fact', 'preference', 'task'].includes(m.kind) && !m.valid_to).sort(byNewest);
  const happenings = all.filter((m) => ['event', 'episode', 'digest'].includes(m.kind) && m.status !== 'retracted').sort(byNewest);
  const history = all.filter((m) => m.status !== 'active').sort(byNewest);
  const files = {};

  const subjects = new Map();
  for (const m of state.filter((x) => x.kind === 'fact')) {
    const k = m.subject ? m.subject.split('.')[0] : 'other';
    if (!subjects.has(k)) subjects.set(k, []);
    subjects.get(k).push(m);
  }
  files[`${N.now}.md`] = `# What is true now\n\nWhat ${title} remembers as currently true, newest first.\n` +
    section('Preferences', state.filter((m) => m.kind === 'preference')) +
    section('Tasks and dates', state.filter((m) => m.kind === 'task')) +
    [...subjects].map(([k, list]) => section(k === 'other' ? 'Facts' : `Facts: ${k}`, list)).join('');

  const months = new Map();
  for (const m of happenings) { const k = month(m.valid_from); if (!months.has(k)) months.set(k, []); months.get(k).push(m); }
  files[`${N.timeline}.md`] = `# Timeline\n\nWhat happened, by month. Summaries ("digest") replace older details that were folded together.\n` +
    [...months].map(([k, list]) => section(monthName(k), list)).join('');

  files[`${N.history}.md`] = `# History\n\nThings that are no longer current: replaced, no longer true, wrong, or summarised. Dates show when each was true.\n` +
    section('Earlier', history, { dates: 'range' });

  const people = new Map();
  for (const m of all) for (const e of m.entities || []) { const n = person(e); if (!people.has(n)) people.set(n, []); people.get(n).push(m); }
  for (const [n, list] of people) {
    files[`${N.people}/${n}.md`] = `# ${n}\n\nEverything ${title} remembers that mentions ${n}.\n` +
      section('Now', list.filter((m) => m.status === 'active').sort(byNewest)) + section('Earlier', list.filter((m) => m.status !== 'active').sort(byNewest), { dates: 'range' });
  }

  files[`${N.index}.md`] = `# ${title}\n\nExported ${day(now)}: ${active.length} current memories, ${history.length} older versions, ${people.size} people and things.\n\n` +
    '> These files are plain text, NOT encrypted. Keep them somewhere private, and delete them when you no longer need them.\n' +
    '> The memory itself stays encrypted in yromem; this is a copy. Changes made here do not go back into yromem.\n\n' +
    `- [[${N.now}]]: what is true now\n- [[${N.timeline}]]: what happened, by month\n- [[${N.history}]]: what used to be true\n` +
    (people.size ? `- People and things: ${[...people.keys()].sort((a, b) => a.localeCompare(b)).map((n) => `[[${n}]]`).join(', ')}\n` : '') +
    '\nOpen this folder in Obsidian ("Open folder as vault") to browse it as linked notes. Each line ends with a hidden memory id.\n';
  return files;
}

export function defaultExportDir(now = Date.now(), home = os.homedir()) {
  const docs = path.join(home, 'Documents');
  return path.join(fs.existsSync(docs) ? docs : home, `yromem export ${day(now)}`);
}

/** Skriver eksporten. Nægter at skrive i en mappe med andet indhold end en tidligere yromem-eksport. */
export function writeMarkdownExport(dir, parts) {
  dir = path.resolve(dir);
  if (fs.existsSync(dir) && fs.readdirSync(dir).filter((f) => !f.startsWith('.')).length && !fs.existsSync(path.join(dir, 'yromem.md'))) {
    throw new Error(`The folder ${dir} already contains other files. Choose an empty or new folder.`);
  }
  let count = 0;
  for (const [prefix, files] of parts) {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(dir, prefix, name);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, content, { mode: 0o600 });
      count++;
    }
  }
  return { dir, files: count };
}
