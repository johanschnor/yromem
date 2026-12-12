// Nøglehåndtering, kryptering (AES-256-GCM), komprimering (Brotli) og blind index (HMAC).
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const KEYCHAIN_SERVICE = 'yromem';
const KEYCHAIN_ACCOUNT = 'master-key';

function fromHex(hex, where) {
  const key = Buffer.from(String(hex).trim(), 'hex');
  if (key.length !== 32) throw new Error(`yromem: master key from ${where} must be 32 bytes hex (64 chars)`);
  return key;
}

function keychainRead(account = KEYCHAIN_ACCOUNT) {
  try {
    const out = execFileSync('security',
      ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'],
      { stdio: ['ignore', 'pipe', 'ignore'] });
    return fromHex(out.toString(), 'keychain');
  } catch {
    return null;
  }
}

function keychainWrite(key, account = KEYCHAIN_ACCOUNT) {
  execFileSync('security',
    ['add-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account,
      '-l', account === KEYCHAIN_ACCOUNT ? 'yromem memory master key' : `yromem ${account}`, '-w', key.toString('hex'), '-U'],
    { stdio: 'ignore' });
}

/**
 * Finder master-nøglen: YROMEM_KEY (hex) → macOS Keychain → nøglefil (0600).
 * En ny nøgle oprettes KUN hvis databasen endnu ikke har krypteret data
 * (allowCreate), så en midlertidig Keychain-fejl aldrig gør eksisterende data ulæselig.
 */
export function loadMasterKey(dataDir, { allowCreate, account = KEYCHAIN_ACCOUNT, envVar = 'YROMEM_KEY' }) {
  if (process.env[envVar]) return { key: fromHex(process.env[envVar], envVar), source: 'env' };

  const useKeychain = process.platform === 'darwin' && process.env.YROMEM_KEYSTORE !== 'file';
  const keyFile = path.join(dataDir, 'master.key');

  if (useKeychain) {
    const k = keychainRead(account);
    if (k) return { key: k, source: 'keychain' };
  }
  if (fs.existsSync(keyFile)) return { key: fromHex(fs.readFileSync(keyFile, 'utf8'), keyFile), source: 'file' };

  if (!allowCreate) {
    throw new Error('yromem: the database already contains encrypted memories, but no master key was found ' +
      `(Keychain item "yromem"/"${account}", ${envVar} or master.key). Refusing to create a new key.`);
  }
  const key = crypto.randomBytes(32);
  if (useKeychain) {
    try { keychainWrite(key, account); if (keychainRead(account)) return { key, source: 'keychain' }; } catch { /* fall back to file */ }
  }
  fs.writeFileSync(keyFile, key.toString('hex'), { mode: 0o600 });
  return { key, source: 'file' };
}

/**
 * Gemmer en eksisterende master-nøgle (fx kopieret fra den første computer, så to computere
 * kan synkronisere). Keychain på macOS, ellers master.key (0600).
 */
export function saveMasterKey(dataDir, hex, { account = KEYCHAIN_ACCOUNT, envVar = 'YROMEM_KEY' } = {}) {
  const key = fromHex(hex, 'input');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (process.env[envVar]) { process.env[envVar] = key.toString('hex'); return 'env'; }
  const useKeychain = process.platform === 'darwin' && process.env.YROMEM_KEYSTORE !== 'file';
  if (useKeychain) {
    try { keychainWrite(key, account); if (keychainRead(account)?.equals(key)) return 'keychain'; } catch { /* fall back to file */ }
  }
  fs.writeFileSync(path.join(dataDir, 'master.key'), key.toString('hex'), { mode: 0o600 });
  return 'file';
}

/** Læser master-nøglen som hex (til at kopiere til en anden computer). */
export function readMasterKeyHex(dataDir, opts = {}) {
  return loadMasterKey(dataDir, { allowCreate: false, ...opts }).key.toString('hex');
}

export class Vault {
  constructor(masterKey) {
    const derive = (label) => Buffer.from(crypto.hkdfSync('sha256', masterKey, Buffer.alloc(0), Buffer.from(label), 32));
    this.encKey = derive('yromem/v1/encrypt');
    this.idxKey = derive('yromem/v1/blind-index');
    this.syncKey = derive('yromem/v1/sync');
  }

  /** JSON → Brotli → AES-256-GCM. aad binder ciphertext til id + tidsstempler. */
  seal(obj, aad, key = this.encKey) {
    const raw = Buffer.from(JSON.stringify(obj), 'utf8');
    const packed = zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    });
    // 1 byte header: 1 = brotli, 0 = rå (korte tekster bliver ikke mindre af komprimering).
    const body = packed.length < raw.length ? Buffer.concat([Buffer.of(1), packed]) : Buffer.concat([Buffer.of(0), raw]);
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([c.update(body), c.final(), c.getAuthTag()]);
    return { iv, ct, rawBytes: raw.length };
  }

  open(iv, ct, aad, key = this.encKey) {
    const buf = Buffer.from(ct);
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv));
    d.setAAD(Buffer.from(aad, 'utf8'));
    d.setAuthTag(buf.subarray(buf.length - 16));
    const body = Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]);
    const raw = body[0] === 1 ? zlib.brotliDecompressSync(body.subarray(1)) : body.subarray(1);
    return JSON.parse(raw.toString('utf8'));
  }

  /** Blind index: søgeord gemmes kun som HMAC, så databasen ikke afslører klartekst. */
  token(t) {
    return crypto.createHmac('sha256', this.idxKey).update(t).digest().subarray(0, 16);
  }
}

export const sha256 = (...parts) => {
  const h = crypto.createHash('sha256');
  for (const p of parts) h.update(typeof p === 'string' ? p : Buffer.from(p));
  return h.digest('hex');
};
