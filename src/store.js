// Bitemporal, krypteret og komprimeret hukommelseslager oven på SQLite (node:sqlite).
//
// Tidsakser:
//   valid_from / valid_to  – hvornår noget var sandt i verden (gyldighedstid)
//   recorded_at / closed_at – hvornår systemet lærte det / holdt op med at tro på det (transaktionstid)
// Intet overskrives: nye fakta lukker de gamle (valid_to), og alle skrivninger lægges i en
// hash-kædet ledger, så tidslinjen er manipulationssikret.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { loadMasterKey, Vault, sha256 } from './crypto.js';
import { withLock } from './lock.js';
import { assertNoSecrets, findSecrets } from './secrets.js';
import { quantize, similarity, cosine, embedText } from './embed.js';
import { indexTokens, queryTokens, parseTime, fmtDate, ago, estTokens, normalize, words } from './text.js';

export const KINDS = ['fact', 'preference', 'event', 'episode', 'task', 'digest'];
const STATE_KINDS = new Set(['fact', 'preference', 'task']);
const CONSOLIDATABLE = new Set(['event', 'episode', 'digest']);
const GENESIS = '0'.repeat(64);
const DAY = 86400e3;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS memories (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  id            TEXT UNIQUE NOT NULL,
  kind          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',  -- active|superseded|ended|retracted|archived|purged
  importance    INTEGER NOT NULL DEFAULT 3,
  recorded_at   INTEGER NOT NULL,
  valid_from    INTEGER NOT NULL,
  valid_to      INTEGER,
  closed_at     INTEGER,
  superseded_by TEXT,
  digest_id     TEXT,
  iv            BLOB,
  ct            BLOB,
  ct_hash       TEXT NOT NULL,
  raw_bytes     INTEGER NOT NULL,
  stored_bytes  INTEGER NOT NULL,
  hits          INTEGER NOT NULL DEFAULT 0,
  last_hit      INTEGER
);
CREATE INDEX IF NOT EXISTS mem_valid  ON memories(valid_from, valid_to);
CREATE INDEX IF NOT EXISTS mem_status ON memories(status, kind);
CREATE TABLE IF NOT EXISTS tokens (
  token BLOB NOT NULL, id TEXT NOT NULL, w REAL NOT NULL, PRIMARY KEY (token, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS tok_id ON tokens(id);
-- Betydningssøgning: krypterede vektorer (én pr. hukommelse og model). Kan altid genberegnes.
CREATE TABLE IF NOT EXISTS vectors (
  rid INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, model TEXT NOT NULL, iv BLOB NOT NULL, ct BLOB NOT NULL
);
-- Oprydning: hukommelser, brugeren har sagt stadig er relevante (foreslås ikke igen i et halvt år).
CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ledger (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  at        INTEGER NOT NULL,
  op        TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  iv        BLOB,
  ct        BLOB,
  prev_hash TEXT NOT NULL,
  hash      TEXT NOT NULL
);
`;

// Lighed under denne grænse tæller ikke som et betydningsmatch (modellen giver ~0.1 for urelaterede tekster).
const SEM_MIN = 0.2, SEM_FULL = 0.6;

// Ord, der binder en påstand til en bestemt periode ("currently", "denne uge"): bliver hurtigt forældet.
const TIME_BOUND = /(?<!\p{L})(currently|right now|at the moment|for now|for the time being|these days|this (?:week|weekend|month|year|semester|quarter)|next (?:week|month)|today|tomorrow|tonight|temporar(?:y|ily)|i øjeblikket|lige nu|for tiden|for nu|indtil videre|denne (?:uge|weekend|måned)|i denne (?:uge|måned)|i år|næste (?:uge|måned)|i dag|i morgen|i aften|midlertidig(?:t)?|p\.t\.)(?!\p{L})/iu;
// Næsten-dublet: samme udsagn med andre ord (målt på rigtige par; navne- og tal-forskelle ligger lavere).
const DUP_MIN = 0.9;
const TIDY_ORDER = { duplicate: 0, date_passed: 1, overdue_task: 2, time_bound: 3, old_task: 4, unused: 5 };

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

export class MemoryStore {
  /** Afviser hemmeligheder ved gemning. Kun tests slår det fra for at efterligne minder gemt af ældre versioner. */
  static secretGuard = true;

  /**
   * keyAccount/keyEnv: hvor master-nøglen hentes (teamhukommelsen har sin egen nøgle).
   * idPrefix: "m_" for den personlige hukommelse, "t_" for teamet, så et id viser, hvor det hører til.
   * author: navn, der gemmes (krypteret) på hvert nyt minde – bruges i teamhukommelsen.
   */
  constructor({ dataDir, now = () => Date.now(), keyAccount, keyEnv, idPrefix = 'm_', author = null }) {
    this.keyOpts = { ...(keyAccount ? { account: keyAccount } : {}), ...(keyEnv ? { envVar: keyEnv } : {}) };
    this.idPrefix = idPrefix;
    this.author = author;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.dataDir = dataDir;
    this.dbPath = path.join(dataDir, 'memory.db');
    this.now = now;
    this.db = new DatabaseSync(this.dbPath);
    // Claude, Codex og Cursor kan køre hver sin yromem-proces mod samme fil: vent på låsen i stedet for at fejle.
    this.db.exec('PRAGMA busy_timeout=10000;');
    // Skema, opgradering og (første gang) ny nøgle under én lås, så to programmer, der starter samtidig,
    // hverken opgraderer databasen to gange eller laver hver sin nøgle.
    withLock(path.join(dataDir, 'init.lock'), () => {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
      this.db.exec(SCHEMA);
      // Synkronisering: origin = enheds-id for ændringer hentet fra en anden computer (NULL = lokal).
      if (!this.db.prepare('PRAGMA table_info(ledger)').all().some((c) => c.name === 'origin')) {
        this.db.exec('ALTER TABLE ledger ADD COLUMN origin TEXT');
      }
      try { fs.chmodSync(this.dbPath, 0o600); } catch { /* ignore */ }

      const check = this.#meta('keycheck');
      const { key, source } = loadMasterKey(dataDir, { allowCreate: !check, ...this.keyOpts });
      this.vault = new Vault(key);
      this.keySource = source;
      if (check) {
        const { iv, ct } = JSON.parse(check);
        try { this.vault.open(Buffer.from(iv, 'base64'), Buffer.from(ct, 'base64'), 'keycheck'); }
        catch { throw new Error('yromem: master key does not match this database (keycheck failed).'); }
      } else {
        const { iv, ct } = this.vault.seal({ yromem: 1 }, 'keycheck');
        this.#meta('keycheck', JSON.stringify({ iv: iv.toString('base64'), ct: ct.toString('base64') }));
        this.#meta('created_at', String(this.now()));
      }
    });
  }

  close() { this.db.close(); }

  /** Lokal nøgle/værdi-tilstand (bruges af sync.js). */
  meta(k, v) { return this.#meta(k, v); }

  // ---------- intern infrastruktur ----------

  #meta(k, v) {
    if (v === undefined) return this.db.prepare('SELECT v FROM meta WHERE k=?').get(k)?.v ?? null;
    this.db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v);
  }

  #tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  #aad(row) { return `${row.id}|${row.kind}|${row.recorded_at}|${row.valid_from}`; }

  #ledger(op, memoryId, at, { bodyHash, detail, origin = null } = {}) {
    let iv = null, ct = null;
    if (detail) {
      ({ iv, ct } = this.vault.seal(detail, `ledger|${op}|${memoryId}|${at}`));
      bodyHash = sha256(ct);
    }
    const prev = this.db.prepare('SELECT hash FROM ledger ORDER BY seq DESC LIMIT 1').get()?.hash ?? GENESIS;
    const hash = sha256(prev, '|', op, '|', memoryId, '|', String(at), '|', bodyHash);
    this.db.prepare('INSERT INTO ledger(at,op,memory_id,body_hash,iv,ct,prev_hash,hash,origin) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(at, op, memoryId, bodyHash, iv, ct, prev, hash, origin);
  }

  #newId(at) {
    return this.idPrefix + at.toString(36) + crypto.randomBytes(3).toString('hex');
  }

  #row(id) { return this.db.prepare('SELECT * FROM memories WHERE id=?').get(id); }

  #decode(row) {
    const base = {
      id: row.id, kind: row.kind, status: row.status, importance: row.importance,
      recorded_at: row.recorded_at, valid_from: row.valid_from, valid_to: row.valid_to,
      closed_at: row.closed_at, superseded_by: row.superseded_by, digest_id: row.digest_id, hits: row.hits,
    };
    if (!row.ct) return { ...base, content: '[purged]', entities: [], tags: [] };
    return { entities: [], tags: [], ...base, ...this.vault.open(row.iv, row.ct, this.#aad(row)) };
  }

  #insert({ kind, content, subject, entities, tags, source, importance, validFrom, project = null, due = null, recurs = null, extra = {} }, at) {
    const id = this.#newId(at);
    const row = { id, kind, recorded_at: at, valid_from: validFrom };
    const payload = { content, ...(subject ? { subject } : {}), ...(entities.length ? { entities } : {}),
      ...(tags.length ? { tags } : {}), ...(source ? { source } : {}), ...(this.author ? { author: this.author } : {}),
      ...(project ? { project: project.key, project_name: project.name } : {}),
      ...(due !== null && due !== undefined ? { due } : {}), ...(recurs ? { recurs } : {}), ...extra };
    const { iv, ct, rawBytes } = this.vault.seal(payload, this.#aad(row));
    const ctHash = sha256(ct);
    this.db.prepare(`INSERT INTO memories(id,kind,importance,recorded_at,valid_from,iv,ct,ct_hash,raw_bytes,stored_bytes)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, kind, importance, at, validFrom, iv, ct, ctHash, rawBytes, ct.length + 12);
    this.#index(id, payload);
    this.#ledger('create', id, at, { bodyHash: ctHash });
    return id;
  }

  #index(id, { content, subject, entities = [], tags = [], project, due, import_batch, conv }) {
    const ins = this.db.prepare('INSERT OR REPLACE INTO tokens(token,id,w) VALUES(?,?,?)');
    for (const [t, w] of indexTokens({ content, subject, entities, tags })) ins.run(this.vault.token(t), id, w);
    ins.run(this.vault.token('h:' + normalize(content).replace(/\s+/g, ' ').trim()), id, 0);
    // Projekt: blinde tokens (vægt 0, så de aldrig påvirker søgning) til at filtrere på projekt.
    if (project) { ins.run(this.vault.token('j:*'), id, 0); ins.run(this.vault.token('j:' + project), id, 0); }
    // Påmindelser: blindt token, så briefet kun dekrypterer hukommelser med en dato.
    if (due !== undefined && due !== null) ins.run(this.vault.token('d:*'), id, 0);
    // Import: hvert import får et id, så det kan fortrydes samlet.
    if (import_batch) ins.run(this.vault.token('i:' + import_batch), id, 0);
    // Samtalen, hukommelsen blev gemt i: så kan man se, hvad der ellers blev sagt og gemt dengang.
    if (conv) ins.run(this.vault.token('c:' + conv), id, 0);
  }

  /** id'er for hukommelser i et projekt (key), eller i et hvilket som helst projekt ('*'). */
  #projectIds(key) { return new Set(this.#idsForToken('j:' + key).map((h) => h.id)); }

  #close(id, { validTo, at, status, by, reason }) {
    const r = this.#row(id);
    if (!r) throw new Error(`Unknown memory id: ${id}`);
    if (r.status !== 'active') throw new Error(`${id} is already ${r.status}`);
    this.db.prepare('UPDATE memories SET status=?, valid_to=?, closed_at=?, superseded_by=? WHERE id=?')
      .run(status, validTo, at, by ?? null, id);
    this.#ledger(status, id, at, { detail: { valid_to: validTo, by: by ?? null, reason: reason ?? null } });
  }

  #idsForToken(tok) {
    return this.db.prepare('SELECT id, w FROM tokens WHERE token=?').all(this.vault.token(tok));
  }

  /** Tekstscorer via blind index: Σ query-vægt × dokument-vægt × idf. */
  #textScores(query) {
    const N = Math.max(1, this.db.prepare("SELECT COUNT(*) n FROM memories WHERE status!='purged'").get().n);
    const scores = new Map();
    const matchedWords = new Map();
    const qWords = new Set(words(query));
    for (const [tok, qw] of queryTokens(query)) {
      const hits = this.#idsForToken(tok);
      if (!hits.length) continue;
      const idf = Math.log(1 + N / hits.length);
      const word = tok.slice(2);
      for (const { id, w } of hits) {
        scores.set(id, (scores.get(id) ?? 0) + qw * w * idf);
        if (qWords.has(word) || (tok.startsWith('p:') && [...qWords].some((q) => q.startsWith(word)))) {
          if (!matchedWords.has(id)) matchedWords.set(id, new Set());
          for (const q of qWords) if (q === word || q.startsWith(word)) matchedWords.get(id).add(q);
        }
      }
    }
    if (qWords.size > 1) {
      for (const [id, s] of scores) scores.set(id, s * (0.5 + (matchedWords.get(id)?.size ?? 0) / qWords.size));
    }
    return scores;
  }

  /** SQL-filter for gyldighed på tidspunkt t, som systemet kendte det på tidspunkt k. */
  #temporalWhere(t, k) {
    return {
      sql: `recorded_at <= :k AND status != 'purged' AND valid_from <= :t
            AND (closed_at IS NULL OR closed_at > :k OR (status != 'retracted' AND valid_to > :t))`,
      params: { t, k },
    };
  }

  // ---------- offentlige operationer ----------

  remember({ content, kind = 'fact', subject, entities = [], tags = [], importance = 3, valid_from, source, supersedes = [], project = null, due, recurs, batch = null, origin = null }) {
    if (!KINDS.includes(kind) || kind === 'digest') throw new Error(`kind must be one of ${KINDS.filter((k) => k !== 'digest').join(', ')}`);
    content = String(content ?? '').trim();
    if (!content) throw new Error('content is empty');
    MemoryStore.secretGuard && assertNoSecrets({ content, subject, entities, tags, quote: origin?.quote });
    importance = Math.min(5, Math.max(1, Math.round(importance)));
    const at = this.now();
    const validFrom = parseTime(valid_from, at) ?? at;
    const dueAt = due === undefined || due === null || due === '' ? null : parseTime(due, at);
    if (recurs && recurs !== 'yearly') throw new Error('recurs must be "yearly"');
    if (recurs && dueAt === null) throw new Error('recurs needs due: the date it repeats on (e.g. a birthday)');

    const dupHash = this.vault.token('h:' + normalize(content).replace(/\s+/g, ' ').trim());
    const dup = this.db.prepare(`SELECT m.id FROM tokens t JOIN memories m ON m.id=t.id
      WHERE t.token=? AND m.status='active' AND m.kind=?`).get(dupHash, kind);
    if (dup && !supersedes.length) return { id: dup.id, duplicate: true, superseded: [], conflicts: [] };

    const id = this.#tx(() => {
      const newId = this.#insert({ kind, content, subject, entities, tags, source, importance, validFrom, project, due: dueAt, recurs: recurs || null,
        extra: { ...(batch ? { import_batch: batch } : {}), ...cleanOrigin(origin) } }, at);
      for (const sid of supersedes) this.#close(sid, { validTo: validFrom, at, status: 'superseded', by: newId, reason: 'superseded' });
      return newId;
    });

    // Mulige konflikter: andre aktive tilstande med samme subject, som ikke blev lukket.
    let conflicts = [];
    if (subject && STATE_KINDS.has(kind)) {
      conflicts = this.#idsForToken('s:' + normalize(subject).trim())
        .map((h) => this.#row(h.id))
        .filter((r) => r && r.id !== id && r.status === 'active' && r.valid_to === null && STATE_KINDS.has(r.kind))
        .map((r) => this.#decode(r))
        // Samme subject i to forskellige projekter (fx "build.tool") er ikke en konflikt.
        .filter((m) => (m.project ?? null) === (project?.key ?? null));
    }
    return { id, duplicate: false, superseded: supersedes, conflicts };
  }

  invalidate({ id, mode = 'ended', ended_at, reason }) {
    const at = this.now();
    const r = this.#row(id);
    if (!r) throw new Error(`Unknown memory id: ${id}`);
    const validTo = mode === 'retracted' ? r.valid_from : (parseTime(ended_at, at) ?? at);
    this.#tx(() => this.#close(id, { validTo, at, status: mode === 'retracted' ? 'retracted' : 'ended', reason }));
    return this.#decode(this.#row(id));
  }

  // ---------- betydningssøgning (vektorer) ----------

  #vecCache = null;

  /** Hukommelser, der mangler en vektor for denne model (nyeste først). */
  pendingVectors(model, limit = 64) {
    return this.db.prepare(`SELECT * FROM memories m WHERE ct IS NOT NULL AND status != 'purged'
      AND NOT EXISTS (SELECT 1 FROM vectors v WHERE v.id = m.id AND v.model = ?) ORDER BY seq DESC LIMIT ?`)
      .all(model, limit).map((r) => ({ id: r.id, text: embedText(this.#decode(r)) }));
  }

  /** Gemmer vektorer krypteret (int8, AES-256-GCM, bundet til id og model). */
  putVectors(model, items) {
    const ins = this.db.prepare('INSERT OR REPLACE INTO vectors(id, model, iv, ct) VALUES(?,?,?,?)');
    const exists = this.db.prepare("SELECT 1 FROM memories WHERE id=? AND ct IS NOT NULL");
    this.#tx(() => {
      for (const { id, vec } of items) {
        if (!exists.get(id)) continue;
        const q = quantize(vec);
        const { iv, ct } = this.vault.seal({ v: Buffer.from(q.buffer, q.byteOffset, q.byteLength).toString('base64') }, `vec|${id}|${model}`);
        ins.run(id, model, iv, ct);
      }
    });
  }

  vectorStats(model) {
    const have = this.db.prepare('SELECT COUNT(*) n FROM vectors WHERE model=?').get(model).n;
    const total = this.db.prepare('SELECT COUNT(*) n FROM memories WHERE ct IS NOT NULL').get().n;
    return { have, total };
  }

  /** Dekrypterede vektorer i hukommelsen; kun nye rækker læses (andre programmer kan have tilføjet nogle). */
  #vectors(model) {
    if (this.#vecCache?.model !== model) this.#vecCache = { model, rid: 0, map: new Map() };
    const c = this.#vecCache;
    for (const r of this.db.prepare('SELECT rid, id, iv, ct FROM vectors WHERE model=? AND rid>? ORDER BY rid').iterate(model, c.rid)) {
      c.rid = r.rid;
      try {
        const b = Buffer.from(this.vault.open(r.iv, r.ct, `vec|${r.id}|${model}`).v, 'base64');
        c.map.set(r.id, new Int8Array(b.buffer, b.byteOffset, b.length));
      } catch { /* fx efter nøgleskift: springes over og laves igen */ }
    }
    return c.map;
  }

  #semanticScores(qvec, model) {
    const out = new Map();
    for (const [id, v] of this.#vectors(model)) {
      const s = similarity(qvec, v);
      if (s >= SEM_MIN) out.set(id, s);
    }
    if (out.size > 300) return new Map([...out].sort((a, b) => b[1] - a[1]).slice(0, 300));
    return out;
  }

  /**
   * qvec/model: vektor for søgningen (fra embed.js). Så findes også hukommelser, der betyder det samme
   * uden at dele ord ("kæledyr" → "hund"). Uden qvec bruges kun ordsøgningen.
   */
  recall({ query = '', as_of, known_at, kinds, include_history = false, include_archived = false, limit = 12, project = null, only_project = false, qvec = null, model = null, count_hits = true }) {
    const now = this.now();
    const t = parseTime(as_of, now);
    const k = parseTime(known_at, now) ?? now;
    const where = [];
    let params = {};
    if (t !== undefined || known_at !== undefined) {
      const tw = this.#temporalWhere(t ?? now, k);
      where.push(tw.sql); params = { ...params, ...tw.params };
      if (!include_archived) where.push("status != 'archived'");
    } else {
      const ok = ['active'];
      if (include_history) ok.push('superseded', 'ended', 'retracted');
      if (include_archived) ok.push('archived');
      where.push(`status IN (${ok.map((s) => `'${s}'`).join(',')})`);
    }
    if (kinds?.length) where.push(`kind IN (${kinds.map((x) => `'${KINDS.includes(x) ? x : 'none'}'`).join(',')})`);

    const wordScores = query.trim() ? this.#textScores(query) : null;
    const semScores = query.trim() && qvec && model ? this.#semanticScores(qvec, model) : null;
    // Samlet relevans 0..1: ord og betydning kombineres som "enten/eller", og begge dele tæller mest.
    let textScores = null;
    const via = new Map();
    if (wordScores) {
      textScores = new Map();
      const maxW = Math.max(0, ...wordScores.values()) || 1;
      for (const id of new Set([...wordScores.keys(), ...(semScores?.keys() ?? [])])) {
        const w = (wordScores.get(id) ?? 0) / maxW;
        const s = semScores?.has(id) ? Math.min(1, (semScores.get(id) - SEM_MIN) / (SEM_FULL - SEM_MIN) * 0.9 + 0.1) : 0;
        textScores.set(id, semScores ? 1 - (1 - 0.85 * w) * (1 - 0.85 * s) : w);
        via.set(id, w && s ? 'words+meaning' : w ? 'words' : 'meaning');
      }
    }
    let rows;
    if (textScores) {
      if (!textScores.size) return { hits: [], as_of: t, known_at: known_at !== undefined ? k : undefined };
      const ids = [...textScores.keys()];
      rows = [];
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        rows.push(...this.db.prepare(`SELECT * FROM memories WHERE ${where.join(' AND ')} AND id IN (${chunk.map(() => '?').join(',')})`)
          .all(params, ...chunk));
      }
    } else {
      rows = this.db.prepare(`SELECT * FROM memories WHERE ${where.join(' AND ')} ORDER BY importance DESC, valid_from DESC LIMIT 400`).all(params);
    }

    const inProject = project ? this.#projectIds(project.key) : null;
    if (only_project) rows = rows.filter((r) => inProject?.has(r.id));
    const ref = t ?? now;
    const scored = rows.map((r) => {
      const ageDays = Math.abs(ref - r.valid_from) / DAY;
      const recency = STATE_KINDS.has(r.kind) ? 0.6 + 0.4 * Math.exp(-ageDays / 365) : Math.exp(-ageDays / 120);
      const text = textScores ? textScores.get(r.id) : 1;
      const statusPenalty = r.status === 'active' ? 1 : 0.6;
      const projectBoost = inProject?.has(r.id) ? 1.3 : 1;
      return { r, score: text * (0.4 + 0.6 * recency) * (0.6 + 0.16 * r.importance) * statusPenalty * projectBoost * (1 + Math.log1p(r.hits) * 0.05) };
    }).sort((a, b) => b.score - a.score).slice(0, limit);

    const hits = scored.map(({ r, score }) => ({ ...this.#decode(r), score: +score.toFixed(3), ...(via.has(r.id) ? { via: via.get(r.id) } : {}) }));
    if (count_hits) {
      const bump = this.db.prepare('UPDATE memories SET hits=hits+1, last_hit=? WHERE id=?');
      for (const h of hits) bump.run(now, h.id);
    }
    return { hits, as_of: t, known_at: known_at !== undefined ? k : undefined };
  }

  /** Fortryder et import: alle dets hukommelser, der stadig er aktive, markeres som forkerte (de bliver i historikken). */
  undoImport(batch) {
    const at = this.now();
    const ids = this.#idsForToken('i:' + batch).map((x) => x.id);
    let undone = 0;
    this.#tx(() => {
      for (const id of ids) {
        const r = this.#row(id);
        if (r?.status !== 'active') continue;
        this.#close(id, { validTo: r.valid_from, at, status: 'retracted', reason: `import ${batch} undone` });
        undone++;
      }
    });
    return { undone, total: ids.length };
  }

  // ---------- oprydning af forældede hukommelser ----------

  /**
   * Det sikre, der sker af sig selv: en aftale eller et faktum med en dato (ikke opgaver og ikke årlige datoer),
   * hvis dato er mere end et døgn forbi, afsluttes ved udgangen af den dag. Det står stadig i tidslinjen.
   */
  autoTidy() {
    const now = this.now();
    const today = startOfDay(now);
    const dated = new Set(this.#idsForToken('d:*').map((x) => x.id));
    const done = [];
    const rows = this.db.prepare(`SELECT * FROM memories WHERE status='active' AND valid_to IS NULL AND kind IN ('fact','preference')`).all()
      .filter((r) => dated.has(r.id));
    this.#tx(() => {
      for (const r of rows) {
        const m = this.#decode(r);
        if (m.due === undefined || m.due === null || m.recurs) continue;
        const end = startOfDay(m.due) + DAY;
        if (end > today - DAY + 1) continue; // dagen efter er også gået
        this.#close(r.id, { validTo: Math.max(end, r.valid_from), at: now, status: 'ended', reason: 'tidy: its date has passed' });
        done.push(this.#decode(this.#row(r.id)));
      }
    });
    return done;
  }

  /**
   * Forslag til oprydning: hukommelser, der sandsynligvis er forældede eller ikke længere relevante, med en grund.
   * Intet lukkes her. model: med betydningsvektorer findes også næsten-dubletter.
   */
  tidyPlan({ project = null, model = null, limit = 40, exclude = new Set() } = {}) {
    const now = this.now();
    const today = startOfDay(now);
    const inAnyProject = this.#projectIds('*');
    const inThisProject = project ? this.#projectIds(project.key) : new Set();
    const visible = (id) => !inAnyProject.has(id) || inThisProject.has(id);
    const kept = new Set(this.db.prepare('SELECT id FROM reviews WHERE at > ?').all(now - 182 * DAY).map((r) => r.id));
    const rows = this.db.prepare(`SELECT * FROM memories WHERE status='active' AND valid_to IS NULL AND kind IN ('fact','preference','task')
      ORDER BY valid_from`).all().filter((r) => visible(r.id) && !kept.has(r.id) && !exclude.has(r.id));
    const out = [];
    const seen = new Set();
    const add = (m, reason, why, extra = {}) => { if (seen.has(m.id)) return; seen.add(m.id); out.push({ m, reason, why, ...extra }); };
    const age = (ms) => { const d = Math.round(ms / DAY); return d >= 60 ? `${Math.round(d / 30.4)} months` : d >= 14 ? `${Math.round(d / 7)} weeks` : `${d} days`; };
    const decoded = rows.map((r) => ({ r, m: this.#decode(r) }));

    if (model) {
      const vecs = this.#vectors(model);
      const withVec = decoded.filter(({ m }) => vecs.has(m.id)).slice(-3000);
      for (let i = 0; i < withVec.length; i++) {
        for (let j = i + 1; j < withVec.length; j++) {
          const a = withVec[i].m, b = withVec[j].m;
          if (a.kind !== b.kind || seen.has(a.id) || seen.has(b.id)) continue;
          if (cosine(vecs.get(a.id), vecs.get(b.id)) < DUP_MIN) continue;
          // Den ældste foreslås afløst af den nyeste (rækkerne er sorteret efter valid_from).
          add(a, 'duplicate', `says nearly the same as [${b.id}] "${clip(b.content, 80)}"`, { into: b.id });
        }
      }
    }
    for (const { r, m } of decoded) {
      const hasDue = m.due !== undefined && m.due !== null && !m.recurs;
      if (m.kind === 'task') {
        if (hasDue) {
          const late = Math.round((today - startOfDay(m.due)) / DAY);
          if (late > 30) add(m, 'overdue_task', `task was due ${fmtDay(m.due)}, ${age(late * DAY)} ago`);
        } else if (now - r.valid_from > 90 * DAY) add(m, 'old_task', `task open for ${age(now - r.valid_from)} with no date`);
        continue;
      }
      if (hasDue && startOfDay(m.due) < today) { add(m, 'date_passed', `its date (${fmtDay(m.due)}) has passed`); continue; }
      const tb = m.content.match(TIME_BOUND);
      if (tb && now - r.valid_from > 30 * DAY) { add(m, 'time_bound', `says "${tb[0]}" but was written ${age(now - r.valid_from)} ago`); continue; }
      const lastUse = r.last_hit ?? r.recorded_at;
      if (r.importance <= 2 && now - r.valid_from > 180 * DAY && now - lastUse > 180 * DAY) {
        add(m, 'unused', `importance ${r.importance} and ${r.hits ? `not used in ${age(now - lastUse)}` : `never used in ${age(now - r.recorded_at)}`}`);
      }
    }
    out.sort((a, b) => TIDY_ORDER[a.reason] - TIDY_ORDER[b.reason] || a.m.valid_from - b.m.valid_from);
    return { items: out.slice(0, limit), total: out.length };
  }

  /**
   * Udfører beslutninger fra oprydningen. end: ikke længere sand/relevant (bliver i tidslinjen); retract: var aldrig sand;
   * merge: afløses af `into`; keep: stadig relevant, foreslås ikke igen i et halvt år.
   */
  tidyApply(decisions) {
    const at = this.now();
    const res = { ended: 0, retracted: 0, merged: 0, kept: 0, errors: [] };
    const keep = this.db.prepare('INSERT OR REPLACE INTO reviews(id, at) VALUES(?, ?)');
    for (const d of decisions) {
      try {
        const r = this.#row(d.id);
        if (!r) throw new Error('unknown id');
        if (d.action === 'keep') { keep.run(d.id, at); res.kept++; continue; }
        if (r.status !== 'active') throw new Error(`already ${r.status}`);
        if (d.action === 'merge') {
          const into = d.into ? this.#row(d.into) : null;
          if (!into || into.status !== 'active' || into.id === r.id) throw new Error('merge needs "into": another current memory');
          this.#tx(() => this.#close(d.id, { validTo: Math.max(into.valid_from, r.valid_from), at, status: 'superseded', by: into.id, reason: 'tidy: duplicate' }));
          res.merged++;
        } else if (d.action === 'retract') {
          this.#tx(() => this.#close(d.id, { validTo: r.valid_from, at, status: 'retracted', reason: d.reason || 'tidy: was not true' }));
          res.retracted++;
        } else if (d.action === 'end') {
          this.#tx(() => this.#close(d.id, { validTo: Math.max(at, r.valid_from), at, status: 'ended', reason: d.reason || 'tidy: no longer relevant' }));
          res.ended++;
        } else throw new Error(`unknown action ${d.action}`);
      } catch (e) { res.errors.push(`${d.id}: ${e.message}`); }
    }
    return res;
  }

  /** Alle hukommelser, nyeste først (til oversigtssiden). history: også lukkede; archived: også dem i et digest. */
  list({ history = false, archived = false, kinds, limit = 100, offset = 0 } = {}) {
    const ok = ['active', ...(history ? ['superseded', 'ended', 'retracted'] : []), ...(archived ? ['archived'] : [])];
    const where = [`status IN (${ok.map((x) => `'${x}'`).join(',')})`];
    if (kinds?.length) where.push(`kind IN (${kinds.map((x) => `'${KINDS.includes(x) ? x : 'none'}'`).join(',')})`);
    const total = this.db.prepare(`SELECT COUNT(*) n FROM memories WHERE ${where.join(' AND ')}`).get().n;
    const rows = this.db.prepare(`SELECT * FROM memories WHERE ${where.join(' AND ')} ORDER BY valid_from DESC, seq DESC LIMIT ? OFFSET ?`)
      .all(Math.min(500, limit), offset);
    return { items: rows.map((r) => this.#decode(r)), total };
  }

  /** Versionerne af en hukommelse: de ældre, den afløste, og de nyere, der afløste den. */
  versions(id) {
    const out = [];
    const seen = new Set();
    let r = this.#row(id);
    if (!r) throw new Error(`Unknown memory id: ${id}`);
    // Bagud: hvem blev afløst af denne?
    const older = this.db.prepare('SELECT * FROM memories WHERE superseded_by=?');
    const back = (rid) => { for (const o of older.all(rid)) { if (seen.has(o.id)) continue; seen.add(o.id); back(o.id); out.push(o); } };
    back(id);
    for (let cur = r; cur && !seen.has(cur.id); cur = cur.superseded_by ? this.#row(cur.superseded_by) : null) { seen.add(cur.id); out.push(cur); }
    return out.map((x) => this.#decode(x));
  }

  /** Retter en hukommelse ved at lave en ny version; den gamle lukkes (afløst), så tidslinjen bevares. */
  edit({ id, content, importance, subject, tags, entities, due, recurs, origin = null }) {
    const old = this.get([id])[0];
    if (old.missing) throw new Error(`Unknown memory id: ${id}`);
    if (old.status !== 'active') throw new Error(`${id} is ${old.status}; only the current version can be changed`);
    if (old.kind === 'digest') throw new Error('A digest cannot be edited; edit the originals instead');
    MemoryStore.secretGuard && assertNoSecrets({ content, subject, tags, entities, quote: origin?.quote });
    const r = this.remember({
      content: content ?? old.content, kind: old.kind,
      subject: subject !== undefined ? subject || undefined : old.subject,
      entities: entities ?? old.entities ?? [], tags: tags ?? old.tags ?? [],
      importance: importance ?? old.importance, valid_from: old.valid_from, source: 'edited by the user', origin,
      supersedes: [id], project: old.project ? { key: old.project, name: old.project_name } : null,
      due: due !== undefined ? due : old.due ?? null,
      recurs: recurs !== undefined ? recurs || null : (due === '' || due === null ? null : old.recurs ?? null),
    });
    return r;
  }

  get(ids) {
    return ids.map((id) => {
      const r = this.#row(id);
      if (!r) return { id, missing: true };
      const m = this.#decode(r);
      if (m.kind === 'digest' && m.covers) {
        m.covered = m.covers.map((cid) => { const c = this.#row(cid); return c ? this.#decode(c) : { id: cid, missing: true }; });
      }
      return m;
    });
  }

  /**
   * Hvor en hukommelse kommer fra: program og computer, brugerens egne ord, samtalen (og hvad der ellers blev gemt i den),
   * om den kom fra en anden computer, og hvad der siden er sket med den.
   */
  origin(id) {
    const r = this.#row(id);
    if (!r) throw new Error(`Unknown memory id: ${id}`);
    const m = this.#decode(r);
    const events = this.db.prepare('SELECT * FROM ledger WHERE memory_id=? ORDER BY seq').all(id).map((l) => {
      let d = {};
      if (l.ct) { try { d = this.vault.open(l.iv, l.ct, `ledger|${l.op}|${l.memory_id}|${l.at}`); } catch { /* fx efter nøgleskift */ } }
      return { op: l.op, at: l.at, synced: l.origin !== null, ...(d.by ? { by: d.by } : {}), ...(d.reason ? { reason: d.reason } : {}),
        ...(d.digest ? { digest: d.digest } : {}), ...(d.valid_to ? { valid_to: d.valid_to } : {}) };
    });
    let conversation = null;
    if (m.conv) {
      const rows = this.#idsForToken('c:' + m.conv).map((x) => this.#row(x.id)).filter((x) => x && x.id !== id && x.ct)
        .sort((a, b) => a.recorded_at - b.recorded_at).map((x) => this.#decode(x));
      conversation = { id: m.conv, episode: rows.filter((x) => x.kind === 'episode').pop() ?? null, others: rows.filter((x) => x.kind !== 'episode') };
    }
    // Ældre versioner: hvor den oprindelige tekst kom fra, hvis denne er en rettelse.
    const older = this.versions(id).filter((v) => v.recorded_at < m.recorded_at);
    return { m, events, created_elsewhere: events.find((e) => e.op === 'create')?.synced ?? false, conversation, older };
  }

  // ---------- ugens opsummering ----------

  /**
   * Hvad der skete i hukommelsen i en periode: nyt, ændret, opgaver lukket, ting der holdt op med at gælde,
   * hændelser og samtaler, og hvad der kommer ugen efter. Rettede (forkerte) hukommelser tæller ikke.
   */
  recap({ from, to, project = null } = {}) {
    const inAnyProject = this.#projectIds('*');
    const inThisProject = project ? this.#projectIds(project.key) : new Set();
    const visible = (id) => !inAnyProject.has(id) || inThisProject.has(id);
    const rows = this.db.prepare(`SELECT * FROM memories WHERE status NOT IN ('purged','retracted') AND (
      (recorded_at >= :f AND recorded_at < :t) OR (closed_at >= :f AND closed_at < :t)
      OR (kind IN ('event','episode') AND valid_from >= :f AND valid_from < :t))`).all({ f: from, t: to }).filter((r) => visible(r.id));
    const older = this.db.prepare(`SELECT * FROM memories WHERE superseded_by=? AND status='superseded'`);
    const out = { from, to, new: [], changed: [], tasks: [], done: [], ended: [], happened: [], conversations: [], coming: [] };
    for (const r of rows) {
      const m = this.#decode(r);
      const recordedIn = r.recorded_at >= from && r.recorded_at < to;
      const closedIn = r.closed_at !== null && r.closed_at >= from && r.closed_at < to;
      if (m.kind === 'episode') { if (r.valid_from >= from && r.valid_from < to) out.conversations.push(m); continue; }
      if (m.kind === 'event') { if (r.valid_from >= from && r.valid_from < to) out.happened.push(m); continue; }
      if (m.kind === 'digest') continue;
      if (recordedIn) {
        const was = older.all(r.id).map((o) => this.#decode(o));
        if (was.length) out.changed.push({ m, was: was[0] });
        else if (m.kind === 'task') out.tasks.push(m);
        else out.new.push(m);
      }
      if (closedIn && r.status === 'ended') (m.kind === 'task' ? out.done : out.ended).push(m);
    }
    const byImp = (a, b) => b.importance - a.importance || a.recorded_at - b.recorded_at;
    for (const k of ['new', 'tasks', 'done', 'ended']) out[k].sort(byImp);
    out.changed.sort((a, b) => byImp(a.m, b.m));
    out.happened.sort((a, b) => a.valid_from - b.valid_from);
    out.conversations.sort((a, b) => a.valid_from - b.valid_from);
    // Ugen efter: datoer og årlige mærkedage.
    const dated = new Set(this.#idsForToken('d:*').map((x) => x.id));
    for (const r of this.db.prepare(`SELECT * FROM memories WHERE status='active' AND valid_to IS NULL`).all()) {
      if (!dated.has(r.id) || !visible(r.id)) continue;
      const m = this.#decode(r);
      if (m.due === undefined || m.due === null) continue;
      const at = m.recurs === 'yearly' ? nextYearly(m.due, startOfDay(to)).at : m.due;
      if (at >= to && at < to + 7 * DAY) out.coming.push({ m, at });
    }
    out.coming.sort((a, b) => a.at - b.at);
    out.total = out.new.length + out.changed.length + out.tasks.length + out.done.length + out.ended.length + out.happened.length + out.conversations.length;
    return out;
  }

  /** Kronologisk forløb: oprettelser (valid_from) og lukninger (valid_to) i et vindue. */
  timeline({ from, to, query = '', kinds, include_archived = true, limit = 60, project = null, exclude_projects = false }) {
    const now = this.now();
    const f = parseTime(from, now) ?? 0;
    const tt = parseTime(to, now) ?? now + 3650 * DAY;
    let rows = this.db.prepare(`SELECT * FROM memories WHERE status != 'purged'
      AND ((valid_from BETWEEN ? AND ?) OR (valid_to BETWEEN ? AND ?))`).all(f, tt, f, tt);
    if (!include_archived) rows = rows.filter((r) => r.status !== 'archived');
    if (kinds?.length) rows = rows.filter((r) => kinds.includes(r.kind));
    if (query.trim()) { const s = this.#textScores(query); rows = rows.filter((r) => s.has(r.id)); }
    if (project) { const ids = this.#projectIds(project.key); rows = rows.filter((r) => ids.has(r.id)); }
    else if (exclude_projects) { const ids = this.#projectIds('*'); rows = rows.filter((r) => !ids.has(r.id)); }
    const entries = [];
    for (const r of rows) {
      const m = this.#decode(r);
      if (r.valid_from >= f && r.valid_from <= tt) entries.push({ at: r.valid_from, type: 'start', m });
      if (r.valid_to !== null && r.valid_to >= f && r.valid_to <= tt && r.status !== 'retracted') entries.push({ at: r.valid_to, type: r.status, m });
    }
    entries.sort((a, b) => a.at - b.at || (a.type === 'start' ? 1 : -1));
    const truncated = Math.max(0, entries.length - limit);
    return { entries: entries.slice(truncated), truncated };
  }

  consolidatePlan({ older_than_days = 30, max_items = 60 }) {
    const cutoff = this.now() - older_than_days * DAY;
    const rows = this.db.prepare(`SELECT * FROM memories WHERE status='active' AND kind IN ('event','episode')
      AND valid_from < ? ORDER BY valid_from ASC`).all(cutoff);
    const groups = new Map();
    let taken = 0;
    for (const r of rows) {
      const m = this.#decode(r);
      // Ét digest pr. måned og projekt, så et digest aldrig blander projekter.
      const key = fmtDate(r.valid_from).slice(0, 7) + (m.project_name ? ` · project ${m.project_name}` : '');
      if (!groups.has(key) && taken >= max_items) break;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(m);
      taken++;
    }
    return { total_eligible: rows.length, groups: [...groups].map(([period, items]) => ({ period, items })) };
  }

  consolidateCommit({ covers, summary, importance = 3, entities = [], tags = [] }) {
    summary = String(summary ?? '').trim();
    if (!summary) throw new Error('summary is empty');
    MemoryStore.secretGuard && assertNoSecrets({ summary, entities, tags });
    if (!covers?.length) throw new Error('covers is empty');
    const rows = covers.map((id) => {
      const r = this.#row(id);
      if (!r) throw new Error(`Unknown memory id: ${id}`);
      if (r.status !== 'active' || !CONSOLIDATABLE.has(r.kind)) throw new Error(`${id} (${r.kind}, ${r.status}) cannot be consolidated`);
      return r;
    });
    const items = rows.map((r) => this.#decode(r));
    const periodFrom = Math.min(...rows.map((r) => r.valid_from));
    const periodTo = Math.max(...rows.map((r) => r.valid_from));
    const ents = [...new Set([...entities, ...items.flatMap((m) => m.entities ?? [])])].slice(0, 60);
    const tgs = [...new Set([...tags, ...items.flatMap((m) => m.tags ?? [])])].slice(0, 30);
    const projects = new Set(items.map((m) => m.project ?? ''));
    if (projects.size > 1) throw new Error('covers mixes memories from different projects; make one digest per project (see the plan groups)');
    const first = items[0];
    const project = first.project ? { key: first.project, name: first.project_name } : null;
    const at = this.now();
    const id = this.#tx(() => {
      const did = this.#insert({
        kind: 'digest', content: summary, entities: ents, tags: tgs, importance, validFrom: periodFrom, project,
        extra: { period_from: periodFrom, period_to: periodTo, covers },
      }, at);
      const upd = this.db.prepare("UPDATE memories SET status='archived', digest_id=? WHERE id=?");
      for (const r of rows) { upd.run(did, r.id); this.#ledger('archived', r.id, at, { detail: { digest: did } }); }
      return did;
    });
    const rawBefore = items.reduce((s, m) => s + estTokens(m.content), 0);
    return { id, covered: covers.length, period_from: periodFrom, period_to: periodTo, tokens_before: rawBefore, tokens_after: estTokens(summary) };
  }

  /** Hemmeligheder, der allerede ligger i hukommelsen (også i gamle versioner): [{ id, kind, status, types, masked }]. Indholdet returneres aldrig. */
  secretScan() {
    const out = [];
    for (const r of this.db.prepare("SELECT * FROM memories WHERE ct IS NOT NULL AND status != 'purged'").all()) {
      let m;
      try { m = this.#decode(r); } catch { continue; }
      const f = [m.content, m.subject, ...(m.entities ?? []), ...(m.tags ?? []), m.origin?.quote].flatMap((x) => typeof x === 'string' ? findSecrets(x) : []);
      if (f.length) out.push({ id: m.id, kind: m.kind, status: m.status, types: [...new Set(f.map((x) => x.type))], masked: f.map((x) => x.masked) });
    }
    return out;
  }

  purge({ id }) {
    const r = this.#row(id);
    if (!r) throw new Error(`Unknown memory id: ${id}`);
    const at = this.now();
    this.#tx(() => {
      this.db.prepare("UPDATE memories SET iv=NULL, ct=NULL, status='purged' WHERE id=?").run(id);
      this.db.prepare('DELETE FROM tokens WHERE id=?').run(id);
      this.db.prepare('DELETE FROM vectors WHERE id=?').run(id);
      this.#vecCache?.map.delete(id);
      this.#ledger('purge', id, at, { bodyHash: sha256('purge|' + id) });
    });
    return { id, purged: true };
  }

  verify() {
    const problems = [];
    let prev = GENESIS, n = 0;
    const created = new Map();
    for (const l of this.db.prepare('SELECT * FROM ledger ORDER BY seq').iterate()) {
      n++;
      if (l.prev_hash !== prev) problems.push(`ledger #${l.seq}: broken link`);
      const h = sha256(l.prev_hash, '|', l.op, '|', l.memory_id, '|', String(l.at), '|', l.body_hash);
      if (h !== l.hash) problems.push(`ledger #${l.seq}: hash mismatch`);
      if (l.ct && sha256(l.ct) !== l.body_hash) problems.push(`ledger #${l.seq}: detail tampered`);
      if (l.op === 'create') created.set(l.memory_id, l);
      prev = l.hash;
    }
    let ok = 0;
    for (const r of this.db.prepare('SELECT * FROM memories').iterate()) {
      const c = created.get(r.id);
      if (!c) { problems.push(`${r.id}: no create entry in ledger`); continue; }
      if (c.body_hash !== r.ct_hash || c.at !== r.recorded_at) problems.push(`${r.id}: metadata differs from ledger`);
      if (r.ct) {
        if (sha256(r.ct) !== r.ct_hash) { problems.push(`${r.id}: ciphertext tampered`); continue; }
        try { this.vault.open(r.iv, r.ct, this.#aad(r)); ok++; } catch { problems.push(`${r.id}: decrypt/auth failed`); }
      }
    }
    return { ok: problems.length === 0, ledger_entries: n, decrypted: ok, head: prev.slice(0, 16), problems: problems.slice(0, 50) };
  }

  stats() {
    const s = this.db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(raw_bytes),0) raw, COALESCE(SUM(stored_bytes),0) stored,
      SUM(status='active') active, SUM(status='archived') archived,
      SUM(status IN ('superseded','ended','retracted')) closed,
      SUM(status='active' AND kind IN ('fact','preference','task') AND valid_to IS NULL) state,
      MIN(valid_from) first FROM memories WHERE status!='purged'`).get();
    let fileBytes = 0;
    for (const f of [this.dbPath, this.dbPath + '-wal']) { try { fileBytes += fs.statSync(f).size; } catch { /* none */ } }
    return { ...s, file_bytes: fileBytes, key_source: this.keySource, data_dir: this.dataDir };
  }

  /**
   * Påmindelser til briefet: forfaldne opgaver, datoer inden for `days` dage (due, årlige mærkedage og hændelser med
   * fremtidig dato) og opgaver uden dato, der har stået åbne i over 3 uger. Kun aktive hukommelser.
   */
  reminders({ project = null, days = 14 } = {}) {
    const now = this.now();
    const today = startOfDay(now);
    const inAnyProject = this.#projectIds('*');
    const inThisProject = project ? this.#projectIds(project.key) : new Set();
    const visible = (id) => !inAnyProject.has(id) || inThisProject.has(id);
    const items = [];
    const ids = new Set();
    const dated = new Set(this.#idsForToken('d:*').map((x) => x.id));
    const rows = this.db.prepare(`SELECT * FROM memories WHERE status='active' AND valid_to IS NULL`).all()
      .filter((r) => visible(r.id) && (dated.has(r.id) || r.kind === 'task' || (r.valid_from > now && r.valid_from < today + (days + 1) * DAY)));
    for (const r of rows) {
      const m = this.#decode(r);
      let at = null, years = null;
      if (m.due !== undefined && m.due !== null) {
        if (m.recurs === 'yearly') {
          ({ at, years } = nextYearly(m.due, today));
        } else at = m.due;
      } else if (r.valid_from > now) at = r.valid_from;
      if (at !== null) {
        const d = Math.round((startOfDay(at) - today) / DAY);
        if (d < 0 && m.kind !== 'task') continue; // en fortidig hændelse er ikke en påmindelse
        if (d > days) continue;
        items.push({ m, at, d, years });
        ids.add(m.id);
      } else if (m.kind === 'task' && now - r.valid_from > 21 * DAY) {
        items.push({ m, at: null, d: null, open: now - r.valid_from });
        ids.add(m.id);
      }
    }
    const dueItems = items.filter((x) => x.at !== null).sort((a, b) => a.at - b.at || b.m.importance - a.m.importance);
    const openItems = items.filter((x) => x.at === null).sort((a, b) => b.open - a.open).slice(0, 3);
    const lines = [
      ...dueItems.slice(0, 12).map(({ m, at, d, years }) => `- ${relDay(d, at)}: [${m.id}] ${m.kind}: ${clip(m.content, 200)}` +
        `${years ? ` (${years} year${years === 1 ? '' : 's'})` : ''}${m.recurs === 'yearly' ? ' · every year' : ''}${m.author ? ` (${m.author})` : ''}`),
      ...(dueItems.length > 12 ? [`- (+${dueItems.length - 12} more dates in the next ${days} days)`] : []),
      ...openItems.map(({ m, open }) => `- open for ${openFor(open)}: [${m.id}] task: ${clip(m.content, 200)} (still relevant? If done, memory_invalidate it)`),
    ];
    return { lines, ids, items: [...dueItems, ...openItems] };
  }

  /** Kontekstpakke til samtalestart: nuværende tilstand + nylig tidslinje inden for et tokenbudget. */
  brief({ budget_tokens = 1500, recent_days = 14, label = null, project = null, remind_days = 14 } = {}) {
    const now = this.now();
    const tidied = this.autoTidy();
    this.lastAutoTidy = tidied.length;
    const st = this.stats();
    const lastBrief = Number(this.#meta('last_brief_at')) || null;
    const newSince = lastBrief ? this.db.prepare("SELECT COUNT(*) n FROM memories WHERE recorded_at > ? AND status!='purged'").get(lastBrief).n : null;
    const out = [];
    let used = 0;
    const push = (line) => { used += estTokens(line) + 1; out.push(line); };

    const h = label ? `${label}: ` : '';
    if (label) {
      push(`# ${label} · ${st.n} memories: ${st.state ?? 0} current state, ${st.active ?? 0} active, ${st.archived ?? 0} archived, ${st.closed ?? 0} historical` +
        (newSince ? ` · ${newSince} new since last session` : ''));
    } else {
      push(`yromem · now ${fmtDate(now, true)} (${new Date(now).toLocaleDateString('en-GB', { weekday: 'short' })}) · ` +
        `${st.n} memories: ${st.state ?? 0} current state, ${st.active ?? 0} active, ${st.archived ?? 0} archived in digests, ${st.closed ?? 0} historical`);
      push(lastBrief ? `Last session: ${fmtDate(lastBrief, true)} (${ago(lastBrief, now)})` + (newSince ? ` · ${newSince} recorded since` : '') : 'First session with yromem.');
    }

    // Projekthukommelser vises kun i deres eget projekt; resten af briefet er det generelle.
    const inAnyProject = this.#projectIds('*');
    const inThisProject = project ? this.#projectIds(project.key) : new Set();
    const state = this.db.prepare(`SELECT * FROM memories WHERE status='active' AND kind IN ('fact','preference','task')
      AND valid_to IS NULL ORDER BY importance DESC, hits DESC, valid_from DESC`).all();
    const stateLine = (m) => `- [${m.id}] ${m.kind} ★${m.importance} · since ${fmtDate(m.valid_from)} · ${m.subject ? m.subject + ': ' : ''}${clip(m.content, 240)}${m.author ? ` (${m.author})` : ''}`;
    const since = now - recent_days * DAY;
    const recentOf = (opts) => this.timeline({ from: since, to: now, include_archived: false, limit: 80, ...opts }).entries
      // Tilstande står allerede under "Current state"; her vises hændelser og ændringer (lukninger).
      .filter((e) => e.type !== 'start' || !STATE_KINDS.has(e.m.kind)).reverse();

    // Påmindelser først: forfaldne og kommende datoer, årlige mærkedage og opgaver, der har stået åbne længe.
    // De gentages ikke under "Current state".
    const rem = this.reminders({ project, days: remind_days });
    if (rem.lines.length) {
      // Påmindelser, der allerede stod i et brief tidligere i dag, markeres, så AI'en ikke gentager dem i hver samtale.
      let shown = {};
      try { shown = JSON.parse(this.#meta('reminded') || '{}'); } catch { /* nulstil */ }
      const today = startOfDay(now);
      const lines = rem.lines.map((l) => {
        const id = l.match(/\[([mt]_\w+)\]/)?.[1];
        return id && shown[id] >= today && shown[id] < now ? `${l} · already mentioned in an earlier conversation today` : l;
      });
      push(`## ${h}Reminders (today is ${fmtDay(now)})`);
      for (const l of lines) push(l);
      if (lines.some((l) => l.endsWith('earlier conversation today'))) push('- (Do not bring up reminders marked "already mentioned … today" again unless the user asks or it is due today.)');
      const keep = Object.fromEntries(Object.entries(shown).filter(([, t]) => t >= today));
      for (const id of rem.ids) if (!(keep[id] >= today)) keep[id] = now;
      this.#meta('reminded', JSON.stringify(keep));
    }

    // Første samtale i en ny uge: kort om sidste uge (kun den personlige hukommelse).
    if (!label) {
      const wk = weekRange(now);
      const key = `${wk.year}-${wk.week}`;
      if (this.#meta('recap_week') !== key) {
        const lw = weekRange(now, -1);
        const r = this.recap({ from: lw.from, to: lw.to, project });
        if (r.total >= 3) {
          this.#meta('recap_week', key);
          const parts = [[r.new.length + r.tasks.length, 'new'], [r.changed.length, 'changed'], [r.done.length, 'tasks done'],
            [r.ended.length, 'no longer true'], [r.happened.length, 'happened'], [r.conversations.length, 'conversations']].filter(([n]) => n).map(([n, t]) => `${n} ${t}`);
          push(`## Last week (week ${lw.week}): ${parts.join(', ')}`);
          const hi = [...r.done.map((m) => ['done', m]), ...r.changed.map(({ m }) => ['changed', m]), ...r.happened.map((m) => ['happened', m]),
            ...r.new.filter((m) => m.importance >= 3).map((m) => ['new', m])].slice(0, 5);
          for (const [t, m] of hi) push(`- ${t}: [${m.id}] ${clip(m.content, 140)}`);
          push('- First conversation this week: if the user opens with a greeting or an open question (not a task), end your first reply with one short offer, e.g. "Want a quick look back at last week?". On yes, give 2–3 sentences (memory_recap offset -1). Do not recite this list.');
        }
      }
    }

    if (project) {
      const cap = used + budget_tokens * 0.4;
      const pState = state.filter((r) => inThisProject.has(r.id) && r.valid_from <= now && !rem.ids.has(r.id));
      const pRecent = recentOf({ project });
      push(`## ${h}Project ${project.name}` + (pState.length || pRecent.length ? '' : ' (nothing stored for this project yet)'));
      let shown = 0;
      for (const r of pState) {
        const line = stateLine(this.#decode(r));
        if (used + estTokens(line) > cap) break;
        push(line); shown++;
      }
      if (shown < pState.length) push(`- (+${pState.length - shown} more — use memory_recall with this project)`);
      let shownR = 0;
      for (const e of pRecent) {
        const line = formatTimelineEntry(e, now);
        if (used + estTokens(line) > cap) break;
        push(line); shownR++;
      }
      if (shownR < pRecent.length) push(`- (+${pRecent.length - shownR} older project entries — use memory_timeline with this project)`);
    }

    const general = state.filter((r) => !inAnyProject.has(r.id));
    const current = general.filter((r) => r.valid_from <= now && !rem.ids.has(r.id));
    const upcoming = [...general, ...state.filter((r) => inThisProject.has(r.id))]
      .filter((r) => r.valid_from > now && !rem.ids.has(r.id)).sort((a, b) => a.valid_from - b.valid_from);

    const stateBudget = used + (budget_tokens - used) * 0.55;
    if (current.length) {
      push(`## ${h}Current state (valid now)`);
      let shown = 0;
      for (const r of current) {
        const line = stateLine(this.#decode(r));
        if (used + estTokens(line) > stateBudget) break;
        push(line); shown++;
      }
      if (shown < current.length) push(`- (+${current.length - shown} more — use memory_recall)`);
    }
    if (upcoming.length) {
      push(`## ${h}Upcoming (future valid_from)`);
      for (const r of upcoming.slice(0, 5)) { const m = this.#decode(r); push(`- ${fmtDate(m.valid_from)} [${m.id}] ${m.kind}: ${clip(m.content, 160)}`); }
    }

    const recent = recentOf({ exclude_projects: true });
    if (recent.length) {
      push(`## ${h}Timeline, last ${recent_days} days (newest first)`);
      let shown = 0;
      for (const e of recent) {
        const line = formatTimelineEntry(e, now);
        if (used + estTokens(line) > budget_tokens * 0.92) break;
        push(line); shown++;
      }
      if (shown < recent.length) push(`- (+${recent.length - shown} older — use memory_timeline)`);
    }

    const stale = this.db.prepare(`SELECT COUNT(*) n FROM memories WHERE status='active' AND kind IN ('event','episode') AND valid_from < ?`).get(now - 30 * DAY).n;
    const maint = [];
    if (tidied.length) maint.push(`- Tidied automatically: ${tidied.length} memor${tidied.length === 1 ? 'y' : 'ies'} whose date has passed ${tidied.length === 1 ? 'was' : 'were'} ended (still in the timeline): ` +
      tidied.slice(0, 3).map((m) => `[${m.id}] ${clip(m.content, 60)}`).join('; ') + (tidied.length > 3 ? ' …' : ''));
    if (stale >= 10) maint.push(`- ${stale} events/episodes older than 30 days are not consolidated → run memory_consolidate (action "plan"${label ? ', scope "team"' : ''}).`);
    // Oprydningsforslag højst hver tredje dag, så brugeren ikke bliver spurgt om det samme i hver samtale.
    const lastTidy = Number(this.#meta('tidy_shown_at')) || 0;
    if (now - lastTidy > 3 * DAY) {
      const plan = this.tidyPlan({ project, limit: 4, exclude: rem.ids });
      if (plan.total) {
        this.#meta('tidy_shown_at', String(now));
        maint.push(`- ${plan.total} memor${plan.total === 1 ? 'y looks' : 'ies look'} outdated or no longer relevant. When it suits the conversation (never as an interruption), ` +
          `ask the user in one short line, or decide yourself where it is obvious, then call memory_tidy action "apply"${plan.total > 4 ? ' (action "plan" lists all)' : ''}:`);
        for (const c of plan.items) maint.push(`  - [${c.m.id}] ${c.m.kind}: ${clip(c.m.content, 120)} — ${c.why}`);
      }
    }
    // Hemmeligheder gemt før værnet fandtes: tjekkes højst en gang i døgnet, vises indtil de er slettet.
    let secretIds = [];
    try {
      const last = JSON.parse(this.#meta('secret_scan') || 'null');
      if (last && now - last.at < DAY) secretIds = last.ids.filter((id) => this.#row(id)?.ct);
      else { secretIds = this.secretScan().map((x) => x.id); this.#meta('secret_scan', JSON.stringify({ at: now, ids: secretIds })); }
    } catch { /* et fejlende tjek må aldrig stoppe briefet */ }
    if (secretIds.length) {
      maint.push(`- ${secretIds.length} memor${secretIds.length === 1 ? 'y seems' : 'ies seem'} to contain a password, key, card, CPR or account number: ${secretIds.slice(0, 5).map((id) => `[${id}]`).join(', ')}${secretIds.length > 5 ? ' …' : ''}. ` +
        'Tell the user briefly (without repeating the secret) and ask whether to erase them permanently with memory_purge; erasing cannot be undone. If they want to keep where it is stored, store that first without the secret.');
    }
    // Selve hemmeligheden vises aldrig i briefet, kun at den er der.
    if (secretIds.length) {
      const flagged = new Set(secretIds);
      for (let i = 0; i < out.length; i++) {
        const id = out[i].match(/^-\s.*?\[([mt]_\w+)\]/)?.[1];
        if (id && flagged.has(id)) out[i] = out[i].slice(0, out[i].indexOf(`[${id}]`) + id.length + 2) + ' (hidden: looks like a secret; see Maintenance)';
      }
    }
    if (maint.length) { push(`## ${h}Maintenance`); for (const l of maint) push(l); }

    this.#meta('last_brief_at', String(now));
    return out.join('\n');
  }

  // ---------- synkronisering (se sync.js) ----------

  /**
   * Lokale ændringer efter ledger-position `after`, som operationer en anden computer kan anvende.
   * Ændringer hentet fra andre computere (origin sat) sendes ikke videre.
   */
  syncExport(after, max = 500) {
    const rows = this.db.prepare('SELECT * FROM ledger WHERE seq > ? AND origin IS NULL ORDER BY seq LIMIT ?').all(after, max);
    const last = rows.length ? rows[rows.length - 1].seq
      : (this.db.prepare('SELECT MAX(seq) s FROM ledger').get().s ?? after);
    const b64 = (b) => (b ? Buffer.from(b).toString('base64') : null);
    const ops = [];
    for (const l of rows) {
      const detail = l.ct ? this.vault.open(l.iv, l.ct, `ledger|${l.op}|${l.memory_id}|${l.at}`) : {};
      if (l.op === 'create') {
        const r = this.#row(l.memory_id);
        if (!r) continue;
        ops.push({ t: 'create', id: r.id, kind: r.kind, importance: r.importance, recorded_at: r.recorded_at,
          valid_from: r.valid_from, iv: b64(r.iv), ct: b64(r.ct), ct_hash: r.ct_hash, raw_bytes: r.raw_bytes, stored_bytes: r.stored_bytes });
      } else if (['superseded', 'ended', 'retracted'].includes(l.op)) {
        ops.push({ t: 'close', id: l.memory_id, status: l.op, closed_at: l.at, valid_to: detail.valid_to, by: detail.by ?? null, reason: detail.reason ?? null });
      } else if (l.op === 'archived') {
        ops.push({ t: 'archive', id: l.memory_id, digest_id: detail.digest, at: l.at });
      } else if (l.op === 'purge') {
        ops.push({ t: 'purge', id: l.memory_id, at: l.at });
      }
    }
    return { ops, last, more: rows.length === max };
  }

  /**
   * Anvender operationer fra en anden computer. Idempotent: samme operation to gange gør intet.
   * Konflikter løses deterministisk, så alle computere ender ens:
   *   to forskellige lukninger → den tidligste vinder; sletning (purge) vinder altid.
   * Returnerer operationer, der venter på en hukommelse, som endnu ikke er nået frem.
   */
  syncApply(ops, origin) {
    const res = { applied: 0, skipped: 0, pending: [] };
    this.#tx(() => {
      for (const op of ops) {
        const r = this.#applyOne(op, origin);
        if (r === 'pending') res.pending.push(op); else res[r]++;
      }
    });
    return res;
  }

  #applyOne(op, origin) {
    const row = this.#row(op.id);
    if (op.t === 'create') {
      if (row) return 'skipped';
      const meta = { id: op.id, kind: op.kind, recorded_at: op.recorded_at, valid_from: op.valid_from };
      if (!KINDS.includes(op.kind)) throw new Error(`sync: unknown kind ${op.kind}`);
      const iv = op.iv ? Buffer.from(op.iv, 'base64') : null;
      const ct = op.ct ? Buffer.from(op.ct, 'base64') : null;
      let payload = null;
      if (ct) {
        if (sha256(ct) !== op.ct_hash) throw new Error(`sync: ${op.id} ciphertext does not match its hash`);
        payload = this.vault.open(iv, ct, this.#aad(meta)); // fejler ved forkert nøgle eller manipulation
      }
      this.db.prepare(`INSERT INTO memories(id,kind,status,importance,recorded_at,valid_from,iv,ct,ct_hash,raw_bytes,stored_bytes)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(op.id, op.kind, ct ? 'active' : 'purged', op.importance, op.recorded_at, op.valid_from,
        iv, ct, op.ct_hash, op.raw_bytes, op.stored_bytes);
      if (payload) this.#index(op.id, payload);
      this.#ledger('create', op.id, op.recorded_at, { bodyHash: op.ct_hash, origin });
      return 'applied';
    }
    if (!row) return 'pending';
    if (op.t === 'purge') {
      if (row.status === 'purged') return 'skipped';
      this.db.prepare("UPDATE memories SET iv=NULL, ct=NULL, status='purged' WHERE id=?").run(op.id);
      this.db.prepare('DELETE FROM tokens WHERE id=?').run(op.id);
      this.db.prepare('DELETE FROM vectors WHERE id=?').run(op.id);
      this.#vecCache?.map.delete(op.id);
      this.#ledger('purge', op.id, this.now(), { bodyHash: sha256('purge|' + op.id), origin });
      return 'applied';
    }
    if (op.t === 'archive') {
      if (row.status !== 'active') return 'skipped';
      if (!this.#row(op.digest_id)) return 'pending';
      this.db.prepare("UPDATE memories SET status='archived', digest_id=? WHERE id=?").run(op.digest_id, op.id);
      this.#ledger('archived', op.id, this.now(), { detail: { digest: op.digest_id }, origin });
      return 'applied';
    }
    if (op.t === 'close') {
      if (!['superseded', 'ended', 'retracted'].includes(op.status)) throw new Error(`sync: bad status ${op.status}`);
      const closed = ['superseded', 'ended', 'retracted'].includes(row.status);
      if (row.status !== 'active' && !closed) return 'skipped';
      if (closed) {
        const same = row.status === op.status && row.closed_at === op.closed_at && row.valid_to === op.valid_to;
        const earlier = op.closed_at < row.closed_at || (op.closed_at === row.closed_at && op.status < row.status);
        if (same || !earlier) return 'skipped';
      }
      this.db.prepare('UPDATE memories SET status=?, valid_to=?, closed_at=?, superseded_by=? WHERE id=?')
        .run(op.status, op.valid_to, op.closed_at, op.by ?? null, op.id);
      this.#ledger(op.status, op.id, this.now(), { detail: { valid_to: op.valid_to, by: op.by ?? null, reason: op.reason ?? null }, origin });
      return 'applied';
    }
    throw new Error(`sync: unknown operation ${op.t}`);
  }

  /**
   * Krypterer alt om med en ny master-nøgle (bruges når nogen forlader teamet).
   * Ledgeren bygges op igen med samme rækkefølge og indhold, og alle poster bliver "lokale",
   * så denne computer sender hele historikken til den nye team-mappe. Sync-tilstand nulstilles.
   */
  rekey(newKey) {
    const old = this.vault;
    const nv = new Vault(newKey);
    this.#tx(() => {
      const rows = this.db.prepare('SELECT * FROM memories').all();
      const payloads = new Map(rows.filter((r) => r.ct).map((r) => [r.id, old.open(r.iv, r.ct, this.#aad(r))]));
      this.vault = nv;
      this.db.exec('DELETE FROM tokens');
      this.db.exec('DELETE FROM vectors');
      this.#vecCache = null;
      const upd = this.db.prepare('UPDATE memories SET iv=?, ct=?, ct_hash=?, stored_bytes=? WHERE id=?');
      const newHash = new Map();
      for (const r of rows) {
        const p = payloads.get(r.id);
        if (!p) continue;
        const { iv, ct } = nv.seal(p, this.#aad(r));
        const h = sha256(ct);
        upd.run(iv, ct, h, ct.length + 12, r.id);
        newHash.set(r.id, h);
        this.#index(r.id, p);
      }
      let prev = GENESIS;
      const updL = this.db.prepare('UPDATE ledger SET iv=?, ct=?, body_hash=?, prev_hash=?, hash=?, origin=NULL WHERE seq=?');
      for (const l of this.db.prepare('SELECT * FROM ledger ORDER BY seq').all()) {
        let { iv, ct, body_hash: body } = l;
        if (l.ct) {
          const aad = `ledger|${l.op}|${l.memory_id}|${l.at}`;
          ({ iv, ct } = nv.seal(old.open(l.iv, l.ct, aad), aad));
          body = sha256(ct);
        } else if (l.op === 'create' && newHash.has(l.memory_id)) {
          body = newHash.get(l.memory_id);
        }
        const hash = sha256(prev, '|', l.op, '|', l.memory_id, '|', String(l.at), '|', body);
        updL.run(iv, ct, body, prev, hash, l.seq);
        prev = hash;
      }
      const { iv, ct } = nv.seal({ yromem: 1 }, 'keycheck');
      this.#meta('keycheck', JSON.stringify({ iv: iv.toString('base64'), ct: ct.toString('base64') }));
      this.db.prepare("DELETE FROM meta WHERE k LIKE 'sync_%' AND k != 'sync_device_id'").run();
    });
  }

  /** Kopi af databasen (krypteret med den nuværende nøgle). */
  backup(file) { this.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`); }

  /** Antal hukommelser (bruges til at afgøre, om en nøgle må udskiftes). */
  count() { return this.db.prepare('SELECT COUNT(*) n FROM memories').get().n; }

  exportAll() {
    return {
      exported_at: new Date(this.now()).toISOString(),
      memories: this.db.prepare('SELECT * FROM memories ORDER BY seq').all().map((r) => this.#decode(r)),
    };
  }
}

/** Kun de kendte felter, korte og som tekst, så intet andet kan snige sig ind i en hukommelse. */
function cleanOrigin(o) {
  if (!o || typeof o !== 'object') return {};
  const out = {};
  for (const [k, max] of [['app', 60], ['device', 80], ['conv', 40], ['quote', 400]]) {
    const v = typeof o[k] === 'string' ? o[k].replace(/\s+/g, ' ').trim() : '';
    if (v) out[k] = v.slice(0, max);
  }
  return out;
}

/** "via Claude on MacBook-Pro" */
export function viaText(m) {
  return m.app || m.device ? `via ${m.app ?? 'an app'}${m.device ? ` on ${m.device}` : ''}` : '';
}

export function formatMemory(m, now = Date.now(), { full = false } = {}) {
  const range = STATE_KINDS.has(m.kind)
    ? `valid ${fmtDate(m.valid_from)}→${m.valid_to === null ? 'now' : fmtDate(m.valid_to)}`
    : m.kind === 'digest' ? `period ${fmtDate(m.period_from)}→${fmtDate(m.period_to)} (${m.covers?.length ?? 0} items archived)`
      : `${fmtDate(m.valid_from, true)} (${ago(m.valid_from, now)})`;
  const status = m.status === 'active' ? '' : m.status === 'superseded' ? ` ⟂ superseded by ${m.superseded_by}`
    : m.status === 'archived' ? ` ⟂ archived in ${m.digest_id}` : ` ⟂ ${m.status}`;
  const head = `[${m.id}] ${m.kind} ★${m.importance} · ${range}${status} · recorded ${fmtDate(m.recorded_at)}`;
  const meta = [m.author && `by ${m.author}`, m.project_name && `project: ${m.project_name}`, m.subject && `subject: ${m.subject}`, m.entities?.length && `entities: ${m.entities.join(', ')}`,
    m.tags?.length && `tags: ${m.tags.join(', ')}`, m.source && `source: ${m.source}`, viaText(m),
    m.due !== undefined && m.due !== null && (m.recurs === 'yearly' ? `every year on ${new Date(m.due).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}` : `due ${fmtDate(m.due, true)}`)]
    .filter(Boolean).join(' · ');
  return `${head}\n  ${full ? m.content : clip(m.content, 900)}${meta ? `\n  ${meta}` : ''}${full && m.quote ? `\n  the user said: "${m.quote}"` : ''}`;
}

/** Ugen (mandag 00:00 til næste mandag, lokal tid), der indeholder ms; offset i uger (-1 = sidste uge). */
export function weekRange(ms, offset = 0) {
  const d = new Date(startOfDay(ms));
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7) + 7 * offset);
  const from = d.getTime();
  const e = new Date(d); e.setDate(e.getDate() + 7);
  // ISO-ugenummer: ugen, hvis torsdag ligger i året.
  const th = new Date(d); th.setDate(th.getDate() + 3);
  const jan4 = new Date(th.getFullYear(), 0, 4);
  const week = 1 + Math.round(((th - jan4) / DAY - 3 + ((jan4.getDay() + 6) % 7)) / 7);
  return { from, to: e.getTime(), week, year: th.getFullYear() };
}

/** Opsummeringen som tekst til AI'en. */
export function formatRecap(r, title, { max = 8 } = {}) {
  const day = (ms) => new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const c = (t) => clip(t, 160);
  const sec = (head, items, line) => (items.length ? [`${head} (${items.length}):`, ...items.slice(0, max).map((x) => '- ' + line(x)), ...(items.length > max ? [`- (+${items.length - max} more)`] : [])] : []);
  const lines = [`${title} · ${day(r.from)} – ${day(r.to - 1)}` + (r.total ? '' : ' · nothing new was stored')];
  lines.push(
    ...sec('New', r.new, (m) => `[${m.id}] ${c(m.content)}`),
    ...sec('Changed', r.changed, ({ m, was }) => `[${m.id}] ${c(m.content)} (was: ${clip(was.content, 100)})`),
    ...sec('Tasks done', r.done, (m) => `[${m.id}] ${c(m.content)}`),
    ...sec('New tasks', r.tasks, (m) => `[${m.id}] ${c(m.content)}${m.due ? ` (due ${day(m.due)})` : ''}`),
    ...sec('No longer true', r.ended, (m) => `[${m.id}] ${c(m.content)}`),
    ...sec('Happened', r.happened, (m) => `${day(m.valid_from)} [${m.id}] ${c(m.content)}`),
    ...sec('Conversations', r.conversations, (m) => `${day(m.valid_from)} [${m.id}] ${c(m.content)}`),
    ...sec('Coming up the week after', r.coming, ({ m, at }) => `${day(at)} [${m.id}] ${c(m.content)}${m.recurs === 'yearly' ? ' (every year)' : ''}`),
  );
  return lines.join('\n');
}

export function formatTimelineEntry(e, now = Date.now()) {
  const m = e.m;
  const sym = e.type === 'start' ? (STATE_KINDS.has(m.kind) ? '+' : '•') : '−';
  const verb = e.type === 'start' ? '' : e.type === 'superseded' ? `(superseded by ${m.superseded_by}) ` : `(${e.type}) `;
  const arch = m.status === 'archived' ? ` ⟂ in ${m.digest_id}` : '';
  return `- ${fmtDate(e.at, true)} ${sym} ${m.kind} [${m.id}] ${verb}${m.subject ? m.subject + ': ' : ''}${clip(m.content, 200)}${m.author && e.type === 'start' ? ` (${m.author})` : ''}${m.project_name ? ` ‹${m.project_name}›` : ''}${arch}`;
}

// ---------- datoer til påmindelser (lokal tid) ----------

function startOfDay(ms) { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); }

/** Næste gang en årlig dato indtræffer fra og med i dag; years = antal år siden den oprindelige dato. */
export function nextYearly(due, today) {
  const o = new Date(due);
  const t = new Date(today);
  const on = (y) => {
    // 29. februar falder på 28. februar i år uden skuddag.
    const last = new Date(y, o.getMonth() + 1, 0).getDate();
    return new Date(y, o.getMonth(), Math.min(o.getDate(), last)).getTime();
  };
  let y = t.getFullYear();
  if (on(y) < today) y++;
  const years = y - o.getFullYear();
  return { at: on(y), years: years > 0 ? years : null };
}

function fmtDay(ms) {
  return new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}

function relDay(d, at) {
  const day = fmtDay(at);
  if (d < -1) return `OVERDUE by ${-d} days (was due ${day})`;
  if (d === -1) return `OVERDUE since yesterday (${day})`;
  if (d === 0) return `today (${day})`;
  if (d === 1) return `tomorrow (${day})`;
  return `in ${d} days (${day})`;
}

function openFor(ms) {
  const days = Math.round(ms / DAY);
  return days >= 60 ? `${Math.round(days / 30.4)} months` : `${Math.round(days / 7)} weeks`;
}
