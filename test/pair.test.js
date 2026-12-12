import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createPairing, redeemPairing, normalizeCode, newCode, PairError, qrSvg, PAIR_TTL_MS } from '../src/pair.js';

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-pair-'));

test('code format and forgiving input', () => {
  const c = newCode();
  assert.match(c, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
  assert.equal(normalizeCode(c.toLowerCase().replace(/-/g, ' ')), c);
  assert.equal(normalizeCode('k7m2 qx9p 4rtw h8dO'), 'K7M2-QX9P-4RTW-H8D0');
  assert.equal(normalizeCode('too short'), null);
});

test('the right code returns the key once; the folder file alone reveals nothing', () => {
  const d = dir(); const key = crypto.randomBytes(32);
  const p = createPairing(d, key);
  const raw = fs.readFileSync(p.file, 'utf8');
  assert.ok(!raw.includes(key.toString('hex')) && !raw.includes(key.toString('base64')));
  assert.ok(!raw.includes(p.code.replace(/-/g, '')));
  assert.throws(() => redeemPairing(d, newCode()), /does not match/);
  assert.deepEqual(redeemPairing(d, p.code), key);
  assert.throws(() => redeemPairing(d, p.code), (e) => e instanceof PairError && /no pairing/.test(e.message));
});

test('expired pairings are refused', () => {
  const d = dir(); const now = Date.now();
  const p = createPairing(d, crypto.randomBytes(32), now);
  assert.throws(() => redeemPairing(d, p.code, now + PAIR_TTL_MS + 1), /expired/);
});

test('QR code renders as SVG', () => {
  assert.match(qrSvg('ABCD-EFGH-JKMN-PQRS'), /^<svg[\s\S]*<\/svg>$/);
});
