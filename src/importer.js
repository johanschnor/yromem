// Import fra andre hukommelser: ChatGPT (gemte minder og chathistorik), Claude (chathistorik og hukommelse),
// Notion (Markdown-eksport) og almindelige lister. Filerne læses kun lokalt.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { exportConversations } from './sources.js';

const MAX_FILE = 1024 * 1024 * 1024;
const MAX_ENTRY = 512 * 1024 * 1024;

// ---------- zip (uden afhængigheder: kun "stored" og "deflate", som eksporterne bruger) ----------

export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip file (or a damaged one)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (p === 0xffffffff) throw new Error('this zip file is too large (zip64); unzip it first and import the folder');
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('damaged zip directory');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + elen + clen;
    if (name.endsWith('/')) continue;
    entries.push({
      name, size: usize,
      read() {
        if (usize > MAX_ENTRY) throw new Error(`${name} is too large to import`);
        const lnlen = buf.readUInt16LE(local + 26), lelen = buf.readUInt16LE(local + 28);
        const start = local + 30 + lnlen + lelen;
        const data = buf.subarray(start, start + csize);
        if (method === 0) return Buffer.from(data);
        if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY });
        throw new Error(`${name} uses an unsupported zip compression`);
      },
    });
  }
  return entries;
}

// ---------- formater ----------

const clean = (s) => String(s ?? '').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
// Notion sætter et id efter titlen: "Møde med Novo 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d.md"
const notionTitle = (file) => path.basename(file).replace(/\.(md|markdown|txt|csv)$/i, '').replace(/\s+[0-9a-f]{32}$/i, '').trim();
const isoDay = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null);

/** Én linje = ét minde: lister kopieret fra ChatGPT ("Manage memories"), Claude eller en punktliste. */
export function parseList(text) {
  const out = [];
  let heading = null;
  for (let raw of clean(text).split('\n')) {
    raw = raw.trim();
    if (!raw) continue;
    const h = raw.match(/^#{1,6}\s+(.*)$/);
    if (h) { heading = h[1].trim(); continue; }
    const line = raw.replace(/^(?:[-*•·◦▪]|\d{1,3}[.)])\s+/, '').replace(/^\[[ xX]\]\s+/, '').trim();
    if (line.length < 4 || !/\p{L}/u.test(line)) continue;
    out.push({ content: line.slice(0, 2000), ...(heading ? { heading } : {}) });
  }
  // Samme linje to gange tæller én gang.
  const seen = new Set();
  return out.filter((x) => { const k = x.content.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}

/** ChatGPT-eksport: conversations.json. Kun brugerens egne beskeder (det er dem, der siger noget om brugeren). */
function chatgptChats(arr) {
  return arr.map((c) => {
    const msgs = Object.values(c.mapping ?? {}).map((n) => n?.message).filter((m) => m && m.author?.role === 'user')
      .sort((a, b) => (a.create_time ?? 0) - (b.create_time ?? 0))
      .map((m) => (m.content?.parts ?? []).filter((x) => typeof x === 'string').join('\n')).filter((t) => t.trim());
    return { title: c.title || 'Untitled chat', date: isoDay((c.create_time ?? NaN) * 1000), text: clean(msgs.join('\n---\n')) };
  }).filter((c) => c.text);
}

/** Claude-eksport: conversations.json med chat_messages (sender "human"). */
function claudeChats(arr) {
  return arr.map((c) => {
    const msgs = (c.chat_messages ?? []).filter((m) => m.sender === 'human')
      .map((m) => m.text || (m.content ?? []).map((x) => x.text ?? '').join('\n')).filter((t) => t?.trim());
    return { title: c.name || 'Untitled chat', date: isoDay(Date.parse(c.created_at)), text: clean(msgs.join('\n---\n')) };
  }).filter((c) => c.text);
}

function fromJson(json, name) {
  // Hele samtalerne (begge parter) går også til samtalearkivet; items er kun brugerens beskeder til at udtrække minder.
  if (Array.isArray(json) && json.length && json[0]?.mapping) return { format: 'ChatGPT chat history', type: 'chats', items: chatgptChats(json), conversations: exportConversations(json) };
  if (Array.isArray(json) && json.length && json[0]?.chat_messages) return { format: 'Claude chat history', type: 'chats', items: claudeChats(json), conversations: exportConversations(json) };
  const list = Array.isArray(json) ? json : Array.isArray(json?.memories) ? json.memories : null;
  if (list) {
    const items = list.map((x) => (typeof x === 'string' ? x : x?.content ?? x?.text ?? x?.memory ?? '')).filter((x) => typeof x === 'string' && x.trim());
    return { format: 'list of memories (JSON)', type: 'list', items: parseList(items.join('\n')) };
  }
  throw new Error(`${name}: unknown JSON format. Supported: ChatGPT or Claude conversations.json, or a list of memories`);
}

/** Tekst: en liste bliver til enkelte minder; en side med afsnit læses som én side. */
function fromText(text, name) {
  const lines = clean(text).split('\n').filter((l) => l.trim() && !/^#{1,6}\s/.test(l.trim()));
  const bullets = lines.filter((l) => /^\s*(?:[-*•·◦▪]|\d{1,3}[.)])\s+/.test(l)).length;
  const avg = lines.reduce((n, l) => n + l.length, 0) / Math.max(1, lines.length);
  if (lines.length && (bullets / lines.length >= 0.6 || avg < 160)) return { format: 'list of memories', type: 'list', items: parseList(text) };
  return { format: 'document', type: 'pages', items: [{ title: notionTitle(name), text: clean(text) }] };
}

function fromPages(files, format) {
  const items = files.filter((f) => /\.(md|markdown|txt)$/i.test(f.name))
    .map((f) => ({ title: notionTitle(f.name), folder: path.dirname(f.name).split('/').map((x) => x.replace(/\s+[0-9a-f]{32}$/i, '')).filter((x) => x && x !== '.').join(' / '), text: clean(f.read().toString('utf8')) }))
    .filter((p) => p.text);
  items.sort((a, b) => (a.folder + a.title).localeCompare(b.folder + b.title));
  return { format, type: 'pages', items };
}

function fromZip(buf, name) {
  let entries = readZip(buf);
  // Notion lægger nogle gange eksporten i en zip inde i zip'en.
  const inner = entries.filter((e) => /\.zip$/i.test(e.name));
  if (inner.length && entries.every((e) => /\.zip$/i.test(e.name) || !/\.(md|json)$/i.test(e.name))) {
    entries = inner.flatMap((e) => readZip(e.read()).map((x) => ({ ...x, name: x.name })));
  }
  const conv = entries.find((e) => /(^|\/)conversations\.json$/i.test(e.name));
  if (conv) return fromJson(JSON.parse(conv.read().toString('utf8')), name);
  const mem = entries.find((e) => /(^|\/)memor(y|ies)\.(json|md|txt)$/i.test(e.name));
  if (mem) { const t = mem.read().toString('utf8'); return /\.json$/i.test(mem.name) ? fromJson(JSON.parse(t), mem.name) : fromText(t, mem.name); }
  if (entries.some((e) => /\.(md|markdown)$/i.test(e.name))) return fromPages(entries, 'Notion export (Markdown)');
  throw new Error(`${name}: found nothing to import. Supported: ChatGPT or Claude data export, Notion export (Markdown & CSV), or a text/Markdown/JSON file`);
}

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const f = path.join(dir, e.name);
    if (e.isDirectory()) walk(f, base, out);
    else out.push({ name: path.relative(base, f), size: fs.statSync(f).size, read: () => fs.readFileSync(f) });
  }
  return out;
}

/** Læser en eksport (fil, zip eller mappe) og giver {format, type: list|chats|pages, items}. */
export function readSource(p) {
  const file = path.resolve(String(p).replace(/^~(?=\/|$)/, process.env.HOME ?? ''));
  if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
  const st = fs.statSync(file);
  const name = path.basename(file);
  if (st.isDirectory()) {
    const files = walk(file);
    const conv = files.find((f) => /(^|\/)conversations\.json$/i.test(f.name));
    if (conv) return { ...fromJson(JSON.parse(conv.read().toString('utf8')), name), file };
    return { ...fromPages(files, 'folder of Markdown pages (e.g. Notion)'), file };
  }
  if (st.size > MAX_FILE) throw new Error(`${name} is larger than 1 GB`);
  const buf = fs.readFileSync(file);
  let r;
  if (buf.readUInt32LE(0) === 0x04034b50) r = fromZip(buf, name);
  else if (/\.json$/i.test(name)) r = fromJson(JSON.parse(buf.toString('utf8')), name);
  else if (/\.(md|markdown|txt)$/i.test(name)) r = fromText(buf.toString('utf8'), name);
  else throw new Error(`${name}: unsupported file type. Use the .zip export, a .json, .md or .txt file, or a folder`);
  return { ...r, file };
}

/**
 * En portion til AI'en: så mange emner som der er plads til i `chars` tegn fra `offset`.
 * Lange emner (en lang chat eller side) klippes, så én portion aldrig bliver for stor.
 */
export function portion(src, offset = 0, chars = 12000) {
  const out = [];
  let used = 0, i = offset;
  for (; i < src.items.length; i++) {
    const it = src.items[i];
    let block;
    if (src.type === 'list') block = `${i + 1}. ${it.heading ? `[${it.heading}] ` : ''}${it.content}`;
    else {
      const head = src.type === 'chats' ? `### ${i + 1}. Chat "${it.title}"${it.date ? ` (${it.date})` : ''}` : `### ${i + 1}. Page "${it.title}"${it.folder ? ` in ${it.folder}` : ''}`;
      const max = Math.max(1500, Math.min(6000, chars - used - head.length));
      block = `${head}\n${it.text.length > max ? it.text.slice(0, max) + `\n[… ${it.text.length - max} more characters left out]` : it.text}`;
    }
    if (out.length && used + block.length > chars) break;
    out.push(block);
    used += block.length + 2;
  }
  return { text: out.join(src.type === 'list' ? '\n' : '\n\n'), from: offset, next: i < src.items.length ? i : null, total: src.items.length };
}

// ---------- gemme ----------

export const newBatch = () => `imp_${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;

/** Gemmer importerede emner som almindelige hukommelser, mærket med import-id'et, så de kan fortrydes samlet. */
export function importInto(store, items, { source, batch = newBatch(), origin = null } = {}) {
  let stored = 0, known = 0, secrets = 0;
  const errors = [];
  for (const it of items) {
    try {
      const r = store.remember({ ...it, tags: [...new Set([...(it.tags ?? []), 'imported'])], source: source ? `${source} (import)` : 'import', batch, origin });
      if (r.duplicate) known++; else stored++;
    } catch (e) {
      // En afvist hemmelighed må ikke gentages i fejllisten: vis kun hvad den lignede.
      if (e.code === 'SECRET') { secrets++; continue; }
      errors.push(`"${String(it.content).slice(0, 60)}": ${e.message}`);
    }
  }
  return { stored, known, secrets, errors, batch };
}
