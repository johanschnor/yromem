// Tokenisering til blind index, tidsparsing og kompakt formattering.

const STOP = new Set((
  'og i at det en den til er som på de med han af for ikke der var mig sig men et har om vi min ' +
  'havde hun nu over da fra du ud sin dem os op man hans hvor eller hvad skal selv her alle vil blev ' +
  'kunne ind når være dog noget ville jo deres efter ned skulle denne end dette mit også under have dig ' +
  'anden hende mine alt meget sit sine vor mod disse hvis din nogle hos blive mange ad bliver hendes ' +
  'været thi jer sådan ' +
  'the a an and or of to in on at for with is are was were be been it this that these those by as ' +
  'from has have had not but if then so than into about over i you he she we they me my our your'
).split(' '));

export function normalize(s) {
  return String(s ?? '').normalize('NFKC').toLowerCase();
}

export function words(s) {
  return normalize(s).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2 && !STOP.has(w));
}

/**
 * Indekstokens med vægte. Præfiks-tokens (5 tegn) fanger bøjninger:
 * kunde/kunden/kunderne matcher hinanden.
 */
export function indexTokens({ content, subject, entities = [], tags = [] }) {
  const out = new Map();
  const add = (t, w) => out.set(t, Math.max(out.get(t) ?? 0, w));
  for (const w of words(content)) {
    add('w:' + w, 1);
    if (w.length >= 5) add('p:' + w.slice(0, 5), 0.5);
  }
  for (const e of entities) {
    add('e:' + normalize(e).trim(), 3);
    for (const w of words(e)) { add('w:' + w, 1.5); if (w.length >= 5) add('p:' + w.slice(0, 5), 0.75); }
  }
  for (const t of tags) add('t:' + normalize(t).trim(), 2);
  if (subject) {
    add('s:' + normalize(subject).trim(), 4);
    for (const w of words(subject)) { add('w:' + w, 1.5); if (w.length >= 5) add('p:' + w.slice(0, 5), 0.75); }
  }
  return out;
}

export function queryTokens(q) {
  const out = new Map();
  const n = normalize(q).trim();
  if (n) { out.set('e:' + n, 3); out.set('s:' + n, 3); out.set('t:' + n, 2); }
  for (const w of words(q)) {
    out.set('w:' + w, 1);
    out.set('e:' + w, 2);
    out.set('t:' + w, 1.5);
    if (w.length >= 5) out.set('p:' + w.slice(0, 5), 0.5);
  }
  return out;
}

/** Accepterer ISO-tid, "YYYY", "YYYY-MM", "YYYY-MM-DD", "now", "today", "-7d", "-3m", "-1y" eller epoch ms. */
export function parseTime(v, now = Date.now()) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'number') return v;
  const s = String(v).trim().toLowerCase();
  if (s === 'now' || s === 'nu') return now;
  if (s === 'today' || s === 'i dag') { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); }
  let m = s.match(/^-(\d+)\s*([hdwmy])$/);
  if (m) {
    const n = +m[1]; const d = new Date(now);
    if (m[2] === 'h') return now - n * 3600e3;
    if (m[2] === 'd') return now - n * 86400e3;
    if (m[2] === 'w') return now - n * 7 * 86400e3;
    if (m[2] === 'm') { d.setMonth(d.getMonth() - n); return d.getTime(); }
    d.setFullYear(d.getFullYear() - n); return d.getTime();
  }
  m = s.match(/^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?$/);
  if (m) return new Date(+m[1], m[2] ? +m[2] - 1 : 0, m[3] ? +m[3] : 1).getTime();
  if (/^\d{12,}$/.test(s)) return +s;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`Unparseable time: "${v}"`);
  return t;
}

const pad = (n) => String(n).padStart(2, '0');
export function fmtDate(ms, withTime = false) {
  if (ms === null || ms === undefined) return '…';
  const d = new Date(ms);
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return withTime && (d.getHours() || d.getMinutes()) ? `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}` : day;
}

export function ago(ms, now = Date.now()) {
  const s = (now - ms) / 1000;
  if (s < 0) return 'in the future';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  if (d < 14) return `${d} d ago`;
  if (d < 60) return `${Math.round(d / 7)} wk ago`;
  if (d < 730) return `${Math.round(d / 30.4)} mo ago`;
  return `${(d / 365).toFixed(1)} y ago`;
}

export const estTokens = (s) => Math.ceil(String(s).length / 3.6);
