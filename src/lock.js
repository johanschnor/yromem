// Lås mellem processer, der deler samme yromem-datamappe.
import fs from 'node:fs';

const LOCK_STALE_MS = 120e3;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Lås på tværs af processer (en fil oprettet med "wx"). Flere AI-programmer på samme computer (Claude, Codex,
 * Cursor) kører hver sin yromem-proces mod samme hukommelse. Bruges til opstart (skema, opgradering, ny nøgle)
 * og til synkronisering, hvor to processer ellers kunne skrive samme løbenummer.
 */
export function withLock(file, fn, { waitMs = 15e3 } = {}) {
  const until = Date.now() + waitMs;
  for (;;) {
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 }); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS) { fs.rmSync(file, { force: true }); continue; } }
      catch { continue; }
      if (Date.now() > until) throw Object.assign(new Error('another program on this computer is using yromem right now. Try again in a moment.'), { code: 'BUSY' });
      pause(50);
    }
  }
  try { return fn(); } finally { fs.rmSync(file, { force: true }); }
}

