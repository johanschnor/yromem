// Samtalearkiv: hele samtaler (ikke kun det, AI'en valgte at gemme), krypteret og komprimeret med samme nøgle som
// hukommelsen, så brugeren kan spørge "hvad var det nu med x?" om tidligere samtaler.
//
// Kilder: Claude Code gemmer hver samtale som en fil på computeren (læses automatisk), og Claude og ChatGPT kan
// eksportere al chathistorik (importeres, når brugeren beder om det). Arkivet ligger i sine egne tabeller i samme
// databasefil som hukommelsen, med eget blindt ordindeks og egne vektorer, så almindelig recall ikke påvirkes.
// Hemmeligheder (nøgler, adgangskoder, kortnumre …) skjules, før noget gemmes. Arkivet synkroniseres ikke mellem
// computere: det er en kopi af samtaler, der allerede findes på den enkelte computer.
import { redactSecrets } from './secrets.js';
import { indexTokens, queryTokens, words, fmtDate } from './text.js';
import { quantize, similarity } from './embed.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, key BLOB UNIQUE NOT NULL,
  started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, messages INTEGER NOT NULL, chars INTEGER NOT NULL,
  iv BLOB NOT NULL, ct BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS conv_time ON conversations(updated_at);
CREATE TABLE IF NOT EXISTS conv_chunks (
  cid INTEGER PRIMARY KEY AUTOINCREMENT, conv_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, iv BLOB NOT NULL, ct BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS chunk_conv ON conv_chunks(conv_id, seq);
CREATE TABLE IF NOT EXISTS conv_tokens (token BLOB NOT NULL, cid INTEGER NOT NULL, w REAL NOT NULL, PRIMARY KEY (token, cid)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS conv_tok_cid ON conv_tokens(cid);
CREATE TABLE IF NOT EXISTS conv_vectors (cid INTEGER PRIMARY KEY, model TEXT NOT NULL, iv BLOB NOT NULL, ct BLOB NOT NULL);
`;
const CHUNK = 900;          // tegn pr. stykke: små nok til at betydningssøgningen rammer præcist
const SEM_MIN = 0.3;
const PAGE = 6000;          // tegn pr. side, når en hel samtale vises
const SOURCES = { live: 'Claude', 'claude-code': 'Claude Code', 'claude-export': 'Claude (export)', 'chatgpt-export': 'ChatGPT (export)' };

const label = (who) => (who === 'user' ? 'User' : who === 'log' ? 'Log' : 'Assistant');

/** Deler en samtale i stykker på højst CHUNK tegn: flere korte beskeder sammen, lange beskeder delt op. */
export function chunkMessages(messages) {
  const out = [];
  let cur = null;
  const flush = () => { if (cur?.text) out.push(cur); cur = null; };
  for (const m of messages) {
    const parts = [];
    for (let i = 0; i < m.text.length; i += CHUNK) parts.push(m.text.slice(i, i + CHUNK));
    for (const [pi, part] of parts.entries()) {
      const line = `${pi === 0 ? label(m.role) + ': ' : ''}${part}`;
      if (cur && cur.text.length + line.length + 1 > CHUNK) flush();
      if (!cur) cur = { text: '', at: m.at };
      cur.text += (cur.text ? '\n' : '') + line;
    }
  }
  flush();
  return out;
}

export class ConversationArchive {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(SCHEMA);
    this.vecCache = null;
  }

  get vault() { return this.store.vault; }

  #tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  #key(source, ext) { return this.vault.token(`conv:${source}:${ext}`); }
  #skipped() { try { return new Set(JSON.parse(this.store.meta('archive_skip') || '[]')); } catch { return new Set(); } }

  /** Er samtalen allerede gemt med samme indhold? (så en uændret fil ikke skrives igen) */
  known(source, ext) {
    const r = this.db.prepare('SELECT id, messages, chars FROM conversations WHERE key=?').get(this.#key(source, ext));
    return r ? { id: r.id, messages: r.messages, chars: r.chars } : null;
  }

  /**
   * Gemmer eller opdaterer en hel samtale. messages: [{ role: 'user'|'assistant', text, at }].
   * Returnerer { id, status: 'new'|'updated'|'same'|'skipped'|'empty' }.
   */
  put({ source, ext, title, app, project, cwd, messages }) {
    const key = this.#key(source, ext);
    if (this.#skipped().has(key.toString('hex'))) return { status: 'skipped' };
    const msgs = messages.map((m) => ({ role: m.role === 'user' || m.role === 'log' ? m.role : 'assistant', at: m.at, text: redactSecrets(String(m.text ?? '').trim()) }))
      .filter((m) => m.text && Number.isFinite(m.at));
    if (!msgs.length) return { status: 'empty' };
    const chars = msgs.reduce((n, m) => n + m.text.length, 0);
    const old = this.db.prepare('SELECT id, messages, chars FROM conversations WHERE key=?').get(key);
    if (old && old.messages === msgs.length && old.chars === chars) return { id: old.id, status: 'same' };
    const id = old?.id ?? 'c_' + this.vault.token(`convid:${source}:${ext}`).toString('hex').slice(0, 12);
    const started = msgs[0].at, updated = msgs[msgs.length - 1].at;
    const meta = { title: redactSecrets(String(title || msgs.find((m) => m.role === 'user')?.text || 'Untitled').replace(/\s+/g, ' ').slice(0, 120)),
      app: app || SOURCES[source] || source, ...(project ? { project } : {}), ...(cwd ? { cwd } : {}) };
    this.#tx(() => {
      if (old) this.#deleteChunks(id);
      const { iv, ct } = this.vault.seal(meta, `conv|${id}`);
      this.db.prepare(`INSERT INTO conversations(id,source,key,started_at,updated_at,messages,chars,iv,ct) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET started_at=excluded.started_at, updated_at=excluded.updated_at, messages=excluded.messages,
        chars=excluded.chars, iv=excluded.iv, ct=excluded.ct`).run(id, source, key, started, updated, msgs.length, chars, iv, ct);
      const insChunk = this.db.prepare('INSERT INTO conv_chunks(conv_id,seq,at,iv,ct) VALUES(?,?,?,?,?)');
      const insTok = this.db.prepare('INSERT OR REPLACE INTO conv_tokens(token,cid,w) VALUES(?,?,?)');
      for (const [seq, ch] of chunkMessages(msgs).entries()) {
        const sealed = this.vault.seal({ text: ch.text }, `chunk|${id}|${seq}`);
        const cid = Number(insChunk.run(id, seq, ch.at, sealed.iv, sealed.ct).lastInsertRowid);
        const toks = indexTokens({ content: ch.text });
        if (seq === 0) for (const [t, w] of indexTokens({ content: meta.title })) toks.set(t, Math.max(toks.get(t) ?? 0, w * 1.5));
        for (const [t, w] of toks) insTok.run(this.vault.token(t), cid, w);
      }
    });
    return { id, status: old ? 'updated' : 'new' };
  }

  /**
   * Tilføjer et logpunkt til en samtale, mens den foregår (fra apps, hvis samtaler ikke ligger på computeren, fx
   * almindelige Claude-chats). Samtalen oprettes ved første punkt. Returnerer { id, entries }.
   */
  append({ source = 'live', ext, title, app, text, at = Date.now() }) {
    const clean = redactSecrets(String(text ?? '').trim());
    if (!clean) throw new Error('text is empty');
    const key = this.#key(source, ext);
    if (this.#skipped().has(key.toString('hex'))) return { status: 'skipped' };
    const id = 'c_' + this.vault.token(`convid:${source}:${ext}`).toString('hex').slice(0, 12);
    const old = this.db.prepare('SELECT * FROM conversations WHERE id=?').get(id);
    const prev = old ? this.#meta(old) : {};
    const meta = { title: redactSecrets(String(title || prev.title || clean).replace(/\s+/g, ' ').slice(0, 120)),
      app: app || prev.app || SOURCES[source] || source };
    return this.#tx(() => {
      const { iv, ct } = this.vault.seal(meta, `conv|${id}`);
      this.db.prepare(`INSERT INTO conversations(id,source,key,started_at,updated_at,messages,chars,iv,ct) VALUES(?,?,?,?,?,1,?,?,?)
        ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, messages=messages+1, chars=chars+excluded.chars, iv=excluded.iv, ct=excluded.ct`)
        .run(id, source, key, at, at, clean.length, iv, ct);
      let seq = (this.db.prepare('SELECT MAX(seq) m FROM conv_chunks WHERE conv_id=?').get(id).m ?? -1) + 1;
      const insChunk = this.db.prepare('INSERT INTO conv_chunks(conv_id,seq,at,iv,ct) VALUES(?,?,?,?,?)');
      const insTok = this.db.prepare('INSERT OR REPLACE INTO conv_tokens(token,cid,w) VALUES(?,?,?)');
      for (const ch of chunkMessages([{ role: 'log', text: clean, at }])) {
        const sealed = this.vault.seal({ text: ch.text }, `chunk|${id}|${seq}`);
        const cid = Number(insChunk.run(id, seq, at, sealed.iv, sealed.ct).lastInsertRowid);
        const toks = indexTokens({ content: ch.text });
        for (const [t, w] of indexTokens({ content: meta.title })) toks.set(t, Math.max(toks.get(t) ?? 0, w * 0.5));
        for (const [t, w] of toks) insTok.run(this.vault.token(t), cid, w);
        seq++;
      }
      return { id, status: old ? 'appended' : 'new', entries: (old?.messages ?? 0) + 1 };
    });
  }

  #deleteChunks(id) {
    const cids = this.db.prepare('SELECT cid FROM conv_chunks WHERE conv_id=?').all(id).map((r) => r.cid);
    const delTok = this.db.prepare('DELETE FROM conv_tokens WHERE cid=?');
    const delVec = this.db.prepare('DELETE FROM conv_vectors WHERE cid=?');
    for (const cid of cids) { delTok.run(cid); delVec.run(cid); this.vecCache?.map.delete(cid); }
    this.db.prepare('DELETE FROM conv_chunks WHERE conv_id=?').run(id);
  }

  /** Sletter en samtale for altid og sørger for, at den ikke kommer igen ved næste læsning af kilden. */
  forget(id) {
    const r = this.db.prepare('SELECT key FROM conversations WHERE id=?').get(id);
    if (!r) throw new Error(`Unknown conversation: ${id}`);
    this.#tx(() => {
      this.#deleteChunks(id);
      this.db.prepare('DELETE FROM conversations WHERE id=?').run(id);
      const skip = this.#skipped();
      skip.add(Buffer.from(r.key).toString('hex'));
      this.store.meta('archive_skip', JSON.stringify([...skip]));
    });
  }

  #meta(row) {
    let m = {};
    try { m = this.vault.open(row.iv, row.ct, `conv|${row.id}`); } catch { /* fx efter nøgleskift */ }
    return { id: row.id, source: row.source, started_at: row.started_at, updated_at: row.updated_at, messages: row.messages, ...m };
  }

  #chunkText(r) { try { return this.vault.open(r.iv, r.ct, `chunk|${r.conv_id}|${r.seq}`).text; } catch { return ''; } }

  stats() {
    const c = this.db.prepare('SELECT COUNT(*) n, COALESCE(SUM(messages),0) m, MIN(started_at) a, MAX(updated_at) b FROM conversations').get();
    const bySource = Object.fromEntries(this.db.prepare('SELECT source, COUNT(*) n FROM conversations GROUP BY source').all().map((r) => [r.source, r.n]));
    return { conversations: c.n, messages: c.m, first: c.a, last: c.b, bySource };
  }

  // ---------- betydningssøgning ----------
  pendingVectors(model, limit = 64) {
    return this.db.prepare(`SELECT * FROM conv_chunks c WHERE NOT EXISTS (SELECT 1 FROM conv_vectors v WHERE v.cid=c.cid AND v.model=?)
      ORDER BY c.at DESC LIMIT ?`).all(model, limit).map((r) => ({ id: r.cid, text: this.#chunkText(r).slice(0, 600) }));
  }

  putVectors(model, items) {
    const ins = this.db.prepare('INSERT OR REPLACE INTO conv_vectors(cid, model, iv, ct) VALUES(?,?,?,?)');
    const exists = this.db.prepare('SELECT 1 FROM conv_chunks WHERE cid=?');
    this.#tx(() => {
      for (const { id, vec } of items) {
        if (!exists.get(id)) continue;
        const q = quantize(vec);
        const { iv, ct } = this.vault.seal({ v: Buffer.from(q.buffer, q.byteOffset, q.byteLength).toString('base64') }, `cvec|${id}|${model}`);
        ins.run(id, model, iv, ct);
      }
    });
  }

  vectorStats(model) {
    return { have: this.db.prepare('SELECT COUNT(*) n FROM conv_vectors WHERE model=?').get(model).n,
      total: this.db.prepare('SELECT COUNT(*) n FROM conv_chunks').get().n };
  }

  #vectors(model) {
    if (this.vecCache?.model !== model) this.vecCache = { model, map: new Map(), seen: 0 };
    const c = this.vecCache;
    const n = this.db.prepare('SELECT COUNT(*) n FROM conv_vectors WHERE model=?').get(model).n;
    if (n !== c.seen) {
      for (const r of this.db.prepare('SELECT cid, iv, ct FROM conv_vectors WHERE model=?').iterate(model)) {
        if (c.map.has(r.cid)) continue;
        try { const b = Buffer.from(this.vault.open(r.iv, r.ct, `cvec|${r.cid}|${model}`).v, 'base64'); c.map.set(r.cid, new Int8Array(b.buffer, b.byteOffset, b.length)); } catch { /* */ }
      }
      c.seen = n;
    }
    return c.map;
  }

  // ---------- søgning ----------
  /**
   * Søger i alle samtaler efter ord og (når qvec er givet) betydning. Returnerer de bedste stykker, højst to pr. samtale.
   * from/to: epoch ms.
   */
  search({ query, qvec = null, model = null, from = null, to = null, limit = 8 }) {
    const N = Math.max(1, this.db.prepare('SELECT COUNT(*) n FROM conv_chunks').get().n);
    const scores = new Map();
    const qWords = new Set(words(query));
    const matched = new Map();
    for (const [tok, qw] of queryTokens(query)) {
      const hits = this.db.prepare('SELECT cid, w FROM conv_tokens WHERE token=?').all(this.vault.token(tok));
      if (!hits.length) continue;
      const idf = Math.log(1 + N / hits.length);
      for (const { cid, w } of hits) {
        scores.set(cid, (scores.get(cid) ?? 0) + qw * w * idf);
        if (tok.startsWith('w:') || tok.startsWith('p:')) { if (!matched.has(cid)) matched.set(cid, new Set()); matched.get(cid).add(tok.slice(2)); }
      }
    }
    const maxText = Math.max(1e-9, ...scores.values());
    const combined = new Map();
    for (const [cid, s] of scores) {
      const cover = qWords.size > 1 ? 0.5 + (matched.get(cid)?.size ?? 0) / (qWords.size * 2) : 1;
      combined.set(cid, (s / maxText) * 0.6 * cover);
    }
    if (qvec && model) {
      for (const [cid, v] of this.#vectors(model)) {
        const sim = similarity(qvec, v);
        if (sim >= SEM_MIN) combined.set(cid, (combined.get(cid) ?? 0) + (sim - SEM_MIN) / (1 - SEM_MIN));
      }
    }
    const ranked = [...combined].sort((a, b) => b[1] - a[1]).slice(0, 400);
    const getChunk = this.db.prepare('SELECT * FROM conv_chunks WHERE cid=?');
    const getConv = this.db.prepare('SELECT * FROM conversations WHERE id=?');
    const perConv = new Map();
    const out = [];
    for (const [cid, score] of ranked) {
      const ch = getChunk.get(cid);
      if (!ch || (from && ch.at < from) || (to && ch.at > to)) continue;
      const n = perConv.get(ch.conv_id) ?? 0;
      if (n >= 2) continue;
      perConv.set(ch.conv_id, n + 1);
      out.push({ conv: this.#meta(getConv.get(ch.conv_id)), at: ch.at, seq: ch.seq, score, text: this.#chunkText(ch) });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Seneste samtaler (uden indhold). */
  recent({ limit = 10, from = null, to = null } = {}) {
    return this.db.prepare(`SELECT * FROM conversations WHERE (? IS NULL OR updated_at >= ?) AND (? IS NULL OR started_at <= ?)
      ORDER BY updated_at DESC LIMIT ?`).all(from, from, to, to, limit).map((r) => this.#meta(r));
  }

  /** En hel samtale, side for side. around: et stykke-nummer (seq), så siden med det stykke vises. */
  get(id, { page = null, around = null } = {}) {
    const row = this.db.prepare('SELECT * FROM conversations WHERE id=?').get(id);
    if (!row) throw new Error(`Unknown conversation: ${id}`);
    const chunks = this.db.prepare('SELECT * FROM conv_chunks WHERE conv_id=? ORDER BY seq').all(id);
    const pages = [];
    let cur = { text: '', seqs: [] };
    for (const ch of chunks) {
      const t = this.#chunkText(ch);
      if (cur.text && cur.text.length + t.length > PAGE) { pages.push(cur); cur = { text: '', seqs: [] }; }
      cur.text += (cur.text ? '\n' : '') + t;
      cur.seqs.push(ch.seq);
    }
    if (cur.text) pages.push(cur);
    let p = page ?? (around !== null ? pages.findIndex((x) => x.seqs.includes(around)) + 1 : 1);
    p = Math.min(Math.max(1, p || 1), Math.max(1, pages.length));
    return { conv: this.#meta(row), page: p, pages: pages.length, text: pages[p - 1]?.text ?? '' };
  }
}

export const describeConv = (c) => `${fmtDate(c.started_at)}${c.updated_at - c.started_at > 86400e3 ? `–${fmtDate(c.updated_at)}` : ''} · ${c.app}${c.project ? ` · ${c.project}` : ''} · "${c.title}" (${c.messages} messages)`;
