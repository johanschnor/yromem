// Betydningssøgning: en lille flersproget sprogmodel (dansk, engelsk og ~50 andre sprog), der laver
// en tekst om til en vektor, så "kæledyr" finder "Johan har en hund". Modellen kører lokalt; den hentes
// én gang fra Hugging Face (ca. 118 MB) og gemmes i ~/.yromem/models. Der sendes aldrig tekst ud.
import fs from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

export const MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
// Fastlåst version, så en ændret model på Hugging Face aldrig hentes uden en ny yromem-udgivelse.
export const REVISION = '2c4055b12046f11709e9df2c122e59ffbdc2f900';
export const MODEL_ID = 'minilm-l12-q8-v1';
const WORKER = fileURLToPath(new URL('./embed-worker.js', import.meta.url));
const RETRY_MS = 10 * 60e3;
// Pakken indeholder den hurtige (native) ONNX Runtime til Mac med Apple Silicon og Windows (x64). Alle andre steder
// (Intel-Mac, Linux, Windows på ARM) bruges WebAssembly-udgaven, og den bruges også, hvis den native ikke kan starte.
export const NATIVE = (process.platform === 'darwin' && process.arch === 'arm64') || (process.platform === 'win32' && process.arch === 'x64');
const BACKEND = ['native', 'wasm'].includes(process.env.YROMEM_EMBED_BACKEND) ? process.env.YROMEM_EMBED_BACKEND : NATIVE ? 'native' : 'wasm';
// Modellen fylder 600-700 MB i RAM (mest ordforrådet på 250.000 ord). Den kører derfor i en hjælpeproces,
// der lukkes, når den ikke er brugt et stykke tid; så får macOS hukommelsen tilbage.
const IDLE_MS = 3 * 60e3;
// I Claude Desktops indbyggede Node (Electron med "run as node" slået fra) kan fork ikke starte Node; der bruges en tråd.
const USE_THREAD = Boolean(process.versions.electron) || process.env.YROMEM_EMBED_THREAD === '1';

/** Starter hjælperen som tråd, med samme lille flade som en child process (send, on, kill, stderr, unref). */
function startThread(cfg) {
  const w = new Worker(WORKER, { workerData: cfg, stderr: true });
  return {
    stderr: w.stderr,
    send: (m) => w.postMessage(m),
    on(ev, fn) { w.on(ev, fn); return this; },
    kill: () => { w.terminate(); },
    unref: () => w.unref(),
    channel: { ref: () => w.ref(), unref: () => w.unref() },
  };
}

export class Embedder {
  constructor({ cacheDir, disabled = process.env.YROMEM_SEMANTIC === 'off', log = () => {}, idleMs = IDLE_MS, supported = true, backend = BACKEND, thread = USE_THREAD } = {}) {
    this.cacheDir = cacheDir;
    this.disabled = disabled;
    this.log = log;
    this.idleMs = idleMs;
    this.id = MODEL_ID;
    this.backend = backend;
    this.thread = thread;
    this.unsupported = !supported && !disabled;
    this.state = disabled || !supported ? 'off' : 'idle'; // idle | loading | ready | failed | off
    this.error = null;
    this.failedAt = 0;
    this.child = null;
    this.loading = null;
    this.idleTimer = null;
    this.waiting = new Map();
    this.seq = 0;
  }

  /** Er modellen allerede hentet til disken? (så starter den på et øjeblik). */
  cached() {
    return fs.existsSync(path.join(this.cacheDir, MODEL, REVISION, 'onnx', 'model_quantized.onnx'));
  }

  /** Starter hjælpeprocessen med modellen (henter modellen første gang). */
  load() {
    if (this.state === 'off') return Promise.resolve(null);
    if (this.child && this.state === 'ready') return Promise.resolve(this.child);
    if (this.state === 'failed' && Date.now() - this.failedAt < RETRY_MS) return Promise.resolve(null);
    if (!this.loading) {
      this.state = 'loading';
      const loading = new Promise((resolve) => {
        let settled = false; // en proces, der dør efter sin fejlbesked, må ikke ramme det næste forsøg
        const fail = (msg) => {
          if (settled) return;
          settled = true;
          // Kan den native runtime ikke starte (fx mangler Visual C++ på Windows), prøves WebAssembly med det samme.
          if (this.backend === 'native' && this.cached()) {
            this.log(`yromem: the fast language model runtime could not start (${msg}); using the WebAssembly version`);
            this.backend = 'wasm';
            this.loading = null;
            this.state = 'idle';
            resolve(this.load());
            return;
          }
          this.state = 'failed';
          this.error = msg;
          this.failedAt = Date.now();
          this.log(`yromem: meaning search unavailable for now: ${msg}`);
          resolve(null);
        };
        let child;
        try {
          fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
          const cfg = { cacheDir: this.cacheDir, model: MODEL, revision: REVISION, backend: this.backend };
          child = this.thread ? startThread(cfg)
            : fork(WORKER, [JSON.stringify(cfg)], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced' });
        } catch (e) { fail(e.message); return; }
        let stderr = '';
        child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
        child.on('message', (m) => {
          if (m.t === 'ready') { settled = true; this.child = child; this.state = 'ready'; this.#touch(); resolve(child); return; }
          if (m.t === 'error') { fail(m.error); return; }
          const w = this.waiting.get(m.id);
          if (!w) return;
          this.waiting.delete(m.id);
          if (m.error) w.reject(new Error(m.error)); else w.resolve(m.vecs.map((v) => Float32Array.from(v)));
        });
        child.on('exit', (code) => {
          for (const w of this.waiting.values()) w.reject(new Error('the language model stopped'));
          this.waiting.clear();
          if (this.child === child) { this.child = null; if (this.state === 'ready') this.state = 'idle'; }
          if (this.state === 'loading') fail(`the language model could not start (exit ${code}) ${stderr.trim().split('\n').pop() ?? ''}`.trim());
        });
        child.on('error', (e) => { if (this.state === 'loading') fail(e.message); });
        child.unref();
        child.channel?.unref();
      }).finally(() => { if (this.loading === loading) this.loading = null; });
      this.loading = loading;
    }
    return this.loading;
  }

  /** Vektorer (normaliserede Float32Array) for en række tekster, eller null hvis modellen ikke er klar. */
  async embed(texts) {
    const child = await this.load();
    if (!child) return null;
    this.#touch();
    const id = ++this.seq;
    const p = new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
    child.channel?.ref();
    child.send({ id, texts: texts.map((s) => s.slice(0, 2000)) });
    try { return await p; } finally { if (!this.waiting.size) child.channel?.unref(); }
  }

  #touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.unload(), this.idleMs);
    this.idleTimer.unref?.();
  }

  /** Lukker hjælpeprocessen, så RAM gives tilbage (den startes igen ved næste søgning, ca. 1 sekund). */
  unload() {
    clearTimeout(this.idleTimer);
    const child = this.child;
    if (!child || this.waiting.size) { if (child) this.#touch(); return; }
    this.child = null;
    if (this.state === 'ready') this.state = 'idle';
    child.kill();
  }

  /** Som embed, men giver op efter waitMs (fx mens modellen hentes første gang). */
  async embedWithin(texts, waitMs) {
    let timer;
    const timeout = new Promise((r) => { timer = setTimeout(() => r(null), waitMs); });
    try { return await Promise.race([this.embed(texts).catch(() => null), timeout]); } finally { clearTimeout(timer); }
  }

  describe() {
    if (this.unsupported) return 'not available on this computer; word search is used';
    if (this.state === 'off') return 'off (YROMEM_SEMANTIC=off)';
    if (this.state === 'ready') return this.backend === 'wasm' ? 'on (WebAssembly version)' : 'on';
    if (this.state === 'failed') return `waiting (${this.error}); word search is used meanwhile`;
    if (this.state === 'loading') return this.cached() ? 'starting' : 'downloading the language model (about 118 MB, once)';
    return this.cached() ? 'on' : 'not downloaded yet (starts at first search)';
  }
}

// ---------- vektorer: int8-kvantisering og lighed ----------

export function quantize(v) {
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round(v[i] * 127)));
  return q;
}

/** Cosinus-lighed mellem forespørgsel (Float32, normaliseret) og et int8-dokument. */
export function similarity(q, d) {
  let dot = 0, nn = 0;
  for (let i = 0; i < d.length; i++) { dot += q[i] * d[i]; nn += d[i] * d[i]; }
  return nn ? dot / Math.sqrt(nn) : 0;
}

/** Cosinus-lighed mellem to gemte int8-vektorer (bruges til at finde næsten-dubletter). */
export function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Teksten der laves vektor af: emne, indhold, navne og tags. */
export function embedText(p) {
  return [p.subject, p.content, p.entities?.length ? p.entities.join(', ') : '', p.tags?.length ? p.tags.join(', ') : '']
    .filter(Boolean).join('. ');
}
