// Teamhukommelse: en fælles, krypteret hukommelse ved siden af den personlige.
//
// <team-mappe>/team.json          { current: "e1" } – hvilken "epoke" (nøgle) der gælder nu
// <team-mappe>/e1/…               almindelig sync-mappe (vault.json, devices/, pairing/) for epoke 1
//
// Alle medlemmer har samme team-nøgle (Keychain "yromem"/"team-key"). Nye medlemmer inviteres med QR-kode.
// Når nogen forlader teamet, laver et medlem en ny nøgle ("rotate"): alt krypteres om, lægges i en ny
// epoke-mappe, og de tilbageværende scanner en ny invitation. Den, der er stoppet, har kun den gamle nøgle
// og kan ikke læse noget nyt. (Det, vedkommende allerede havde set, kan ingen kryptografi tage tilbage.)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { MemoryStore } from './store.js';
import { Sync, SyncError, keyMatchesFolder } from './sync.js';
import { Vault, readMasterKeyHex, saveMasterKey } from './crypto.js';
import { createPairing, redeemPairing, cleanupPairings } from './pair.js';

const KEY = { account: 'team-key', envVar: 'YROMEM_TEAM_KEY' };
const TEAM_FORMAT = 'yromem-team-v1';

function readTeamFile(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'team.json'), 'utf8')); } catch { return null; }
}

/** Den gældende epoke-mappe; opretter team.json første gang. */
export function currentEpoch(root) {
  if (!fs.existsSync(root)) throw new SyncError(`team folder does not exist: ${root}`);
  let t = readTeamFile(root);
  if (!t) {
    try { fs.writeFileSync(path.join(root, 'team.json'), JSON.stringify({ format: TEAM_FORMAT, current: 'e1' }), { flag: 'wx' }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    t = readTeamFile(root);
    if (!t) throw new SyncError('team.json in the team folder is unreadable (still downloading?)');
  }
  if (t.format !== TEAM_FORMAT || !/^e\d+$/.test(t.current)) throw new SyncError('team.json has an unknown format');
  const dir = path.join(root, t.current);
  fs.mkdirSync(dir, { recursive: true });
  return { epoch: t.current, dir };
}

export class Team {
  constructor({ root, dataDir, author = null, now }) {
    this.root = path.resolve(root);
    this.dataDir = dataDir;
    this.author = author;
    this.now = now;
    this.#open();
  }

  #open() {
    this.store = new MemoryStore({ dataDir: this.dataDir, now: this.now, keyAccount: KEY.account, keyEnv: KEY.envVar,
      idPrefix: 't_', author: this.author });
  }

  close() { this.store.close(); }

  /** Henter og sender teamets ændringer i den gældende epoke. */
  sync() {
    const { epoch, dir } = currentEpoch(this.root);
    const mine = this.store.meta('team_epoch');
    try {
      const r = new Sync(this.store, dir).run();
      cleanupPairings(dir);
      if (mine !== epoch) this.store.meta('team_epoch', epoch);
      return { ...r, epoch };
    } catch (e) {
      if (e.code !== 'KEY_MISMATCH') throw e;
      if (mine && mine !== epoch) {
        throw new SyncError('the team key was changed (someone left the team). Ask a teammate to invite this computer again, ' +
          'then join with memory_team action "join". Your old team memories stay readable until then.', 'ROTATED');
      }
      throw new SyncError('this computer has not joined the team yet. Ask a teammate to run memory_team action "invite", ' +
        'then run memory_team action "join" here.', 'NOT_JOINED');
    }
  }

  /** Engangskode til et nyt (eller tilbagevendende) medlem. */
  invite() {
    this.sync();
    const { dir, epoch } = currentEpoch(this.root);
    return { ...createPairing(dir, Buffer.from(readMasterKeyHex(this.dataDir, KEY), 'hex')), epoch };
  }

  /** Må denne computer tage en ny team-nøgle? Kun hvis den er tom, eller nøglen er skiftet. */
  canJoin() {
    if (this.store.count() === 0) return { ok: true };
    const { epoch } = currentEpoch(this.root);
    const mine = this.store.meta('team_epoch');
    if (mine && mine !== epoch) return { ok: true, replaces: this.store.count() };
    return { ok: false, reason: `this computer is already in the team (${this.store.count()} team memories).` };
  }

  join(code) {
    const can = this.canJoin();
    if (!can.ok) throw new SyncError(can.reason);
    const { dir, epoch } = currentEpoch(this.root);
    const key = redeemPairing(dir, code);
    if (keyMatchesFolder(dir, new Vault(key)) === false) throw new SyncError('that code belongs to another team folder.');
    this.store.close();
    for (const f of ['memory.db', 'memory.db-wal', 'memory.db-shm', 'master.key']) fs.rmSync(path.join(this.dataDir, f), { force: true });
    saveMasterKey(this.dataDir, key.toString('hex'), KEY);
    this.#open();
    const r = this.sync();
    return { ...r, epoch, replaced: can.replaces ?? 0 };
  }

  /**
   * Ny team-nøgle, når nogen forlader teamet. Synkroniserer først, krypterer alt om, starter en ny
   * epoke og sender hele historikken dertil. Ved fejl lægges den gamle database tilbage.
   */
  rotate() {
    this.sync();
    const { epoch } = currentEpoch(this.root);
    const next = `e${Number(epoch.slice(1)) + 1}`;
    const nextDir = path.join(this.root, next);
    if (fs.existsSync(path.join(nextDir, 'vault.json'))) throw new SyncError(`${next} already exists; someone else rotated the key. Join it instead.`);
    const backup = path.join(this.dataDir, `memory.db.before-${next}`);
    fs.rmSync(backup, { force: true });
    this.store.backup(backup);
    const oldHex = readMasterKeyHex(this.dataDir, KEY);
    const newKey = crypto.randomBytes(32);
    try {
      this.store.rekey(newKey);
      saveMasterKey(this.dataDir, newKey.toString('hex'), KEY);
      fs.mkdirSync(nextDir, { recursive: true });
      const r = new Sync(this.store, nextDir).run();
      fs.writeFileSync(path.join(this.root, 'team.json'), JSON.stringify({ format: TEAM_FORMAT, current: next, previous: epoch }));
      this.store.meta('team_epoch', next);
      fs.rmSync(backup, { force: true });
      return { epoch: next, pushed: r.pushed };
    } catch (e) {
      this.store.close();
      for (const f of ['memory.db-wal', 'memory.db-shm']) fs.rmSync(path.join(this.dataDir, f), { force: true });
      fs.copyFileSync(backup, path.join(this.dataDir, 'memory.db'));
      saveMasterKey(this.dataDir, oldHex, KEY);
      this.#open();
      throw new SyncError(`rotation failed and was undone: ${e.message}`);
    }
  }
}
