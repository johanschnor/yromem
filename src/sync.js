// Krypteret synkronisering mellem computere via en mappe, som brugeren selv synkroniserer
// (iCloud Drive, Dropbox, OneDrive, Syncthing …). Ingen server; mappen ser kun kryptotekst.
//
// <mappe>/vault.json                      nøgletjek (samme master-nøgle på alle computere)
// <mappe>/devices/<enhed>/<seq>.ysync     én fil pr. batch, kun skrevet af den enhed
//
// Hver computer skriver kun i sin egen undermappe, så sky-tjenesten aldrig laver konfliktkopier.
// Batches er AES-256-GCM-krypteret med en nøgle afledt af master-nøglen (HKDF "yromem/v1/sync");
// AAD binder hver fil til enhed og løbenummer, så filer ikke kan byttes om eller genbruges.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withLock } from './lock.js';

const FORMAT = 'yromem-sync-v1';
const MAGIC = Buffer.from('YSY1');
const seqName = (n) => String(n).padStart(10, '0') + '.ysync';

export class SyncError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

/** Passer denne master-nøgle til sync-mappen? (null = mappen er ny og har intet nøgletjek endnu) */
export function keyMatchesFolder(dir, vault) {
  const file = path.join(dir, 'vault.json');
  if (!fs.existsSync(file)) return null;
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    const buf = Buffer.from(v.check, 'base64');
    vault.open(buf.subarray(4, 16), buf.subarray(16), `${FORMAT}|vault`, vault.syncKey);
    return true;
  } catch { return false; }
}

export class Sync {
  constructor(store, dir) {
    this.store = store;
    this.dir = path.resolve(dir);
    this.vault = store.vault;
  }

  get deviceId() {
    let id = this.store.meta('sync_device_id');
    if (!id) { id = crypto.randomBytes(8).toString('hex'); this.store.meta('sync_device_id', id); }
    return id;
  }

  #seal(obj, aad) {
    const { iv, ct } = this.vault.seal(obj, aad, this.vault.syncKey);
    return Buffer.concat([MAGIC, iv, ct]);
  }

  #open(buf, aad) {
    if (buf.length < 4 + 12 + 16 || !buf.subarray(0, 4).equals(MAGIC)) throw new SyncError('not a yromem sync file');
    return this.vault.open(buf.subarray(4, 16), buf.subarray(16), aad, this.vault.syncKey);
  }

  #writeAtomic(file, buf) {
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  /** Sikrer at mappen hører til samme master-nøgle. Første computer opretter vault.json. */
  #checkVault() {
    if (!fs.existsSync(this.dir)) throw new SyncError(`sync folder does not exist: ${this.dir}`);
    const file = path.join(this.dir, 'vault.json');
    if (!fs.existsSync(file) && fs.existsSync(path.join(this.dir, 'devices'))) {
      throw new SyncError('the sync folder has data but no vault.json yet (still downloading?). Try again in a moment.');
    }
    if (!fs.existsSync(file)) {
      const buf = this.#seal({ format: FORMAT, created_at: Date.now() }, `${FORMAT}|vault`);
      try { fs.writeFileSync(file, JSON.stringify({ format: FORMAT, check: buf.toString('base64') }), { flag: 'wx', mode: 0o600 }); }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    let v;
    try { v = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { throw new SyncError('vault.json in the sync folder is unreadable (still downloading?)'); }
    if (v.format !== FORMAT) throw new SyncError(`unsupported sync format ${v.format}`);
    try { this.#open(Buffer.from(v.check, 'base64'), `${FORMAT}|vault`); }
    catch {
      throw new SyncError('this computer is not paired with the sync folder yet (it was created with a different key). ' +
        'On your first computer, ask your AI to "pair a new computer" with yromem; then ask the AI here to "join" and scan the QR code.', 'KEY_MISMATCH');
    }
  }

  #pending() {
    const raw = this.store.meta('sync_pending');
    if (!raw) return [];
    const { iv, ct } = JSON.parse(raw);
    return this.vault.open(Buffer.from(iv, 'base64'), Buffer.from(ct, 'base64'), 'sync_pending');
  }

  #setPending(list) {
    if (!list.length) { this.store.meta('sync_pending', ''); return; }
    const { iv, ct } = this.vault.seal(list, 'sync_pending');
    this.store.meta('sync_pending', JSON.stringify({ iv: iv.toString('base64'), ct: ct.toString('base64') }));
  }

  push() {
    const me = this.deviceId;
    const outDir = path.join(this.dir, 'devices', me);
    fs.mkdirSync(outDir, { recursive: true });
    let pushed = 0, files = 0;
    for (;;) {
      const cursor = Number(this.store.meta('sync_out_ledger') || 0);
      const { ops, last, more } = this.store.syncExport(cursor);
      if (ops.length) {
        const seq = Number(this.store.meta('sync_out_seq') || 0) + 1;
        const aad = `${FORMAT}|${me}|${seq}`;
        this.#writeAtomic(path.join(outDir, seqName(seq)), this.#seal({ device: me, seq, ops }, aad));
        this.store.meta('sync_out_seq', String(seq));
        pushed += ops.length; files++;
      }
      this.store.meta('sync_out_ledger', String(last));
      if (!more) break;
    }
    return { pushed, files };
  }

  pull() {
    const me = this.deviceId;
    const devRoot = path.join(this.dir, 'devices');
    const devices = fs.existsSync(devRoot)
      ? fs.readdirSync(devRoot).filter((d) => d !== me && /^[0-9a-f]{16}$/.test(d)) : [];
    let pulled = 0, files = 0;
    const waiting = [], problems = [];
    let pending = this.#pending();
    for (const dev of devices) {
      let seq = Number(this.store.meta(`sync_in:${dev}`) || 0);
      for (;;) {
        const file = path.join(devRoot, dev, seqName(seq + 1));
        if (!fs.existsSync(file)) {
          // iCloud kan have lagt filen ud som ".navn.icloud"; vent til den er hentet.
          if (fs.existsSync(path.join(devRoot, dev, `.${seqName(seq + 1)}.icloud`))) waiting.push(dev);
          break;
        }
        const aad = `${FORMAT}|${dev}|${seq + 1}`;
        let batch;
        try { batch = this.#open(fs.readFileSync(file), aad); }
        catch {
          // En enkelt ulæselig fil (manipuleret, anden nøgle, ikke hentet endnu) stopper kun den enhed, ikke resten.
          problems.push(`cannot decrypt ${path.relative(this.dir, file)} (tampered, different key, or still downloading)`);
          break;
        }
        const r = this.store.syncApply(batch.ops, dev);
        pending.push(...r.pending.map((op) => ({ op, dev })));
        pulled += r.applied; files++;
        seq++;
        this.store.meta(`sync_in:${dev}`, String(seq));
      }
    }
    // Operationer, der ventede på en hukommelse fra en anden computer, prøves igen.
    for (let progress = true; progress && pending.length;) {
      progress = false;
      const still = [];
      for (const p of pending) {
        const r = this.store.syncApply([p.op], p.dev);
        if (r.pending.length) still.push(p); else { pulled += r.applied; progress = true; }
      }
      pending = still;
    }
    this.#setPending(pending);
    return { pulled, files, devices: devices.length, pending: pending.length, waiting, problems };
  }

  /** Henter først andres ændringer, sender derefter egne. */
  run() {
    this.#checkVault();
    return withLock(path.join(this.store.dataDir, 'sync.lock'), () => {
      const pull = this.pull();
      const push = this.push();
      const at = Date.now();
      this.store.meta('sync_last_at', String(at));
      return { ...pull, ...push, at, device: this.deviceId, dir: this.dir };
    });
  }
}

/** Mappe fra miljøvariabel; tom eller ikke-udfyldt pladsholder (${user_config...}) = slået fra. */
export function syncDirFromEnv(env = process.env) {
  const d = (env.YROMEM_SYNC_DIR ?? '').trim();
  return d && !d.includes('${') ? d : null;
}
