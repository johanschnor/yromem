import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findSecrets } from '../src/secrets.js';
import { MemoryStore } from '../src/store.js';
process.env.YROMEM_TEST_KEY_SECRETS = 'aa'.repeat(32); // navnet på variablen, ikke nøglen (ellers bruges nøglen i Nøgleringen)
process.env.YROMEM_KEYSTORE = 'file';
import { importInto } from '../src/importer.js';

const types = (t) => findSecrets(t).map((f) => f.type);

test('finds real secrets', () => {
  const cases = {
    ['Min Anthropic-nøgle er sk-' + 'ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789']: 'API key', // delt op, så hemmeligheds-scannere ikke slår alarm
    ['OpenAI: sk-' + 'proj-Q2w3E4r5T6y7U8i9O0pAsDfGhJkL']: 'API key',
    ['Stripe sk_' + 'live_51HqLyjWDarjtT1zdp7dc']: 'API key',
    ['token gh' + 'p_1234567890abcdefghijABCDEFGHIJ123456']: 'access token',
    'AWS AKIAIOSFODNN7EXAMPLE': 'API key',
    'DB: postgres://admin:hemmelig42@db.example.com/prod': 'connection string with password',
    '-----BEGIN OPENSSH PRIVATE KEY-----': 'private key',
    'Mit kort er 4111 1111 1111 1111': 'card number',
    'Visa 4111111111111111 exp 12/28': 'card number',
    'Kortnummer 5555-5555-5555-4444 udløber 12/28': 'card number',
    'Mit CPR-nummer er 010190-1234': 'CPR number',
    'cpr 0101901234': 'CPR number',
    'Konto DK50 0040 0440 1162 43': 'bank account number (IBAN)',
    'Wifi-koden er Kaffe2026!': 'password',
    'Wifi-koden derhjemme er Kaffe2026!': 'password',
    'Wifi-koden derhjemme hos Johan er Kaffe2026!': 'password',
    'Adgangskoden til min Netflix-konto er Sommer#22': 'password',
    'Johans kodeord på arbejdet er BlåHest': 'password',
    'The password for the office wifi is coffee4all': 'password',
    'Adgangskoden til routeren er hunter2x': 'password',
    'password: Tr0ub4dor&3': 'password',
    'PIN-koden til døren er 4821': 'PIN code',
    'nøgle: Zk3pQ9vL2xR8mT4wY7nB1cF6hJ0sD5gA': 'key or token',
  };
  for (const [text, type] of Object.entries(cases)) assert.ok(types(text).includes(type), `${text} → ${type}, got ${types(text)}`);
});

test('ordinary memories are not flagged', () => {
  const ok = [
    'Johan har fået en labrador-hvalp, der hedder Bølle',
    'Faktura 1042 til Novo på 12.500 kr. forfalder 14. december',
    'Telefonnummer til dyrlægen: 70 20 30 40',
    'Adgangskoden er gemt i 1Password',
    'Wifi-koden står på routeren',
    'Johan skiftede sin adgangskode til Netflix i går',
    'Commit 9f8e7d6c5b4a39281706f5e4d3c2b1a098765432 rettede fejlen',
    'Id 550e8400-e29b-41d4-a716-446655440000',
    'Mødet er 01.02.2026 kl 10-12, lokale 1234',
    'Ordrenummer 123456-7890 er sendt',            // 12/34 er ikke en gyldig dato? 12 = dag, 34 = måned → ikke CPR
    'Pinkoden er ny',
    'Adgangskoden til Netflix er lang og sikker',
    'Wifi-koden derhjemme er den samme som før',
    'Johan glemte sin adgangskode til banken, og det var irriterende',
    'Password-manageren er 1Password',
    'Projektet hedder customerOnboardingFlowRedesign2026',
    'Version 1.11.0 er udgivet på https://johanschnor.github.io/yromem/',
    'Tlf +45 12 34 56 78',
    'Kunde-id 4000123412341234',                  // gyldigt kontrolciffer, men ingen grupper og intet kort-ord
    'Ordre 4000123412341235',
  ];
  for (const t of ok) assert.deepEqual(types(t), [], t);
});

test('the error never repeats the secret, and nothing is stored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-secret-'));
  const s = new MemoryStore({ dataDir: dir, keyEnv: 'YROMEM_TEST_KEY_SECRETS' });
  try {
    const secret = 'sk-' + 'ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    assert.throws(() => s.remember({ content: `Min nøgle er ${secret}` }), (e) => {
      assert.equal(e.code, 'SECRET');
      assert.ok(!e.message.includes(secret.slice(6)), 'secret must not be in the message');
      assert.match(e.message, /Not stored: this looks like a API key|Not stored: this looks like an? API key/);
      assert.match(e.message, /password manager/);
      return true;
    });
    assert.throws(() => s.remember({ content: 'Hvalpen hedder Bølle', origin: { quote: 'kort 4111 1111 1111 1111' } }), /card number/);
    assert.equal(s.list().total, 0);
    const id = s.remember({ content: 'Wifi-koden står på routeren' }).id;
    assert.throws(() => s.edit({ id, content: 'Wifi-koden er Kaffe2026!' }), /password/);
    const r = importInto(s, [{ content: 'Bølle er 10 uger' }, { content: 'CPR 010190-1234' }], { source: 'ChatGPT' });
    assert.equal(r.stored, 1); assert.equal(r.secrets, 1);
    assert.ok(!JSON.stringify(r).includes('010190'));
  } finally { s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('brief flags secrets stored before the guard existed, once a day, and purge clears it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-secret-'));
  let t = Date.UTC(2026, 11, 12, 9);
  const s = new MemoryStore({ dataDir: dir, keyEnv: 'YROMEM_TEST_KEY_SECRETS', now: () => t });
  try {
    s.remember({ content: 'Hvalpen hedder Bølle' });
    MemoryStore.secretGuard = false;      // som en ældre version uden værn
    const bad = s.remember({ content: 'Wifi-koden er Kaffe2026!' }).id;
    MemoryStore.secretGuard = true;
    const scan = s.secretScan();
    assert.deepEqual(scan.map((x) => x.id), [bad]);
    assert.deepEqual(scan[0].types, ['password']);
    assert.ok(!JSON.stringify(scan).includes('Kaffe2026'));
    const b = s.brief();
    assert.match(b, new RegExp(`1 memory seems to contain a password.*\\[${bad}\\].*memory_purge`));
    assert.ok(!/Kaffe2026/.test(b), 'the brief never shows the secret');
    assert.match(b, new RegExp(`\\[${bad}\\] \\(hidden: looks like a secret`));
    s.purge({ id: bad });
    assert.ok(!/seems to contain a password/.test(s.brief()), 'purged memories disappear from the warning');
    assert.equal(s.secretScan().length, 0);
  } finally { MemoryStore.secretGuard = true; s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
