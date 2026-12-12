// Parring af en ny computer uden at kopiere 64 hex-tegn.
//
// Computer 1 (har hukommelsen) laver en engangskode på 16 tegn og viser den som QR-kode og tekst
// på en lokal side. Master-nøglen krypteres med en nøgle afledt af koden (scrypt) og lægges i
// sync-mappen som <mappe>/pairing/<id>.ypair, gyldig i 10 minutter.
// Computer 2 (tom) scanner QR-koden med kameraet eller taster koden, finder filen, dekrypterer
// nøglen og kontrollerer den mod vault.json, før den tages i brug.
//
// Koden går aldrig gennem Claude eller sky-mappen; filen i mappen kan ikke åbnes uden koden
// (80 bit + scrypt), og den slettes efter brug eller udløb.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import qrcode from 'qrcode-generator';

export const PAIR_TTL_MS = 10 * 60e3;
const FORMAT = 'yromem-pair-v1';
// Crockford base32 uden I, L, O, U, så koden er let at taste og læse højt.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export class PairError extends Error {}

export function newCode() {
  const bytes = crypto.randomBytes(16);
  let s = '';
  for (let i = 0; i < 16; i++) s += ALPHABET[bytes[i] & 31];
  return s.match(/.{4}/g).join('-');
}

/** Tolerant over for mellemrum, små bogstaver og O/I/L skrevet i stedet for 0/1/1. */
export function normalizeCode(input) {
  const s = String(input ?? '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^0-9A-Z]/g, '');
  if (s.length !== 16 || [...s].some((c) => !ALPHABET.includes(c))) return null;
  return s.match(/.{4}/g).join('-');
}

const derive = (code, salt) => crypto.scryptSync(code, salt, 32, SCRYPT);

const pairDir = (syncDir) => path.join(syncDir, 'pairing');

/** Computer 1: lægger den krypterede nøgle i sync-mappen og returnerer koden. */
export function createPairing(syncDir, masterKey, now = Date.now()) {
  if (!fs.existsSync(syncDir)) throw new PairError(`sync folder does not exist: ${syncDir}`);
  const code = newCode();
  const id = crypto.randomBytes(8).toString('hex');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const expires_at = now + PAIR_TTL_MS;
  const c = crypto.createCipheriv('aes-256-gcm', derive(code, salt), iv);
  c.setAAD(Buffer.from(`${FORMAT}|${id}|${expires_at}`));
  const ct = Buffer.concat([c.update(masterKey), c.final(), c.getAuthTag()]);
  fs.mkdirSync(pairDir(syncDir), { recursive: true });
  const file = path.join(pairDir(syncDir), `${id}.ypair`);
  fs.writeFileSync(file, JSON.stringify({ format: FORMAT, id, expires_at,
    salt: salt.toString('base64'), iv: iv.toString('base64'), ct: ct.toString('base64') }), { mode: 0o600 });
  return { code, id, expires_at, file };
}

/** Computer 2: finder den parringsfil, koden passer til, og returnerer master-nøglen. */
export function redeemPairing(syncDir, input, now = Date.now()) {
  const code = normalizeCode(input);
  if (!code) throw new PairError('the code should be 16 letters and digits, like K7M2-QX9P-4RTW-H8DN');
  const dir = pairDir(syncDir);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.ypair')) : [];
  let expired = 0;
  for (const f of files) {
    let p;
    try { p = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (p.format !== FORMAT) continue;
    if (p.expires_at < now) { expired++; continue; }
    try {
      const buf = Buffer.from(p.ct, 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', derive(code, Buffer.from(p.salt, 'base64')), Buffer.from(p.iv, 'base64'));
      d.setAAD(Buffer.from(`${FORMAT}|${p.id}|${p.expires_at}`));
      d.setAuthTag(buf.subarray(buf.length - 16));
      const key = Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]);
      fs.rmSync(path.join(dir, f), { force: true }); // engangsbrug
      return key;
    } catch { /* forkert kode til denne fil */ }
  }
  if (!files.length) throw new PairError('no pairing found in the sync folder yet. Start pairing on your first computer, and wait until the folder has synced.');
  throw new PairError(expired === files.length ? 'the pairing has expired. Start a new one on your first computer.' : 'the code does not match. Check it and try again.');
}

/** Rydder egne udløbne parringer (kaldes af den computer, der lavede dem). */
export function cleanupPairings(syncDir, now = Date.now()) {
  const dir = pairDir(syncDir);
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.ypair')) continue;
    try { if (JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).expires_at < now) fs.rmSync(path.join(dir, f), { force: true }); }
    catch { /* ignore */ }
  }
}

export function pairingExists(syncDir, id) {
  return fs.existsSync(path.join(pairDir(syncDir), `${id}.ypair`));
}

export function qrSvg(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 8, margin: 4, scalable: true });
}

export function qrAscii(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createASCII(1, 2);
}
