// Værn mod hemmeligheder: finder ting, der ligner adgangskoder, API-nøgler, kortnumre, CPR-numre og
// kontonumre (IBAN), så yromem kan afvise at gemme dem, selv hvis AI'en prøver.
// Fundene vises aldrig i klar tekst: kun typen og en maskeret prøve ("sk-a…, 51 tegn").

const KEY_PATTERNS = [
  ['private key', /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/],
  ['API key', /(?<![\w-])sk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{20,}/],            // Anthropic, OpenAI
  ['API key', /(?<![\w-])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/],             // Stripe (hemmelige og begrænsede)
  ['webhook secret', /(?<![\w-])whsec_[A-Za-z0-9+/=]{20,}/],
  ['access token', /(?<![\w-])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/],       // GitHub
  ['access token', /(?<![\w-])github_pat_[A-Za-z0-9_]{30,}/],
  ['access token', /(?<![\w-])glpat-[A-Za-z0-9_-]{20,}/],                       // GitLab
  ['access token', /(?<![\w-])xox[abprs]-[A-Za-z0-9-]{10,}/],                   // Slack
  ['access token', /(?<![\w-])npm_[A-Za-z0-9]{36}/],
  ['API key', /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/],            // AWS
  ['API key', /(?<![\w-])AIza[A-Za-z0-9_-]{35}/],                               // Google
  ['access token', /(?<![\w-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/], // JWT
  ['connection string with password', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{3,}@[^\s]+/i],    // postgres://bruger:kode@vært
];

// Ord efter "adgangskoden er …", der beskriver koden i stedet for at være den.
const NOT_A_PASSWORD = new Set(['gemt', 'skiftet', 'ændret', 'nulstillet', 'udløbet', 'forkert', 'ny', 'nyt', 'lang', 'kort', 'sikker', 'svag',
  'stærk', 'i', 'på', 'til', 'den', 'det', 'samme', 'påkrævet', 'glemt', 'delt', 'stored', 'saved', 'changed', 'reset', 'expired', 'wrong', 'new',
  'long', 'short', 'secure', 'weak', 'strong', 'in', 'on', 'the', 'same', 'required', 'forgotten', 'shared', 'set', 'sat', 'not', 'ikke', 'also', 'også',
  'kept', 'managed', 'encrypted', 'krypteret', 'unknown', 'ukendt']);
const PASSWORD_WORD = String.raw`(?:password|passwd|pwd|passcode|passphrase|adgangskode|adgangskoden|kodeord|kodeordet|wifi[- ]?(?:kode|koden|password)|wi-fi[- ]?(?:kode|koden|password)|login-kode|loginkode)`;
const PASSWORD = new RegExp(String.raw`(?<![\p{L}])${PASSWORD_WORD}((?:\s+[^\s:=]{1,40}){0,4}?)\s*(er|is|was|var|:|=|lyder på)\s*["'“”‘’]?([^\s"'“”‘’,;]{4,})`, 'iu');
const PIN = /(?<![\p{L}])(?:pin-koden|pin-kode|pinkoden|pinkode|pin code|pin)(?:\s+(?:til|for|to|på)\s+[^\s:=]{1,40}){0,2}\s*(?:er|is|var|was|:|=)\s*["']?(\d{4,8})(?!\d)/iu;

const CARD_WORD = /(?<![\p{L}])(?:kort|kortnummer|kortnr|betalingskort|kreditkort|dankort|visa|mastercard|maestro|amex|american express|card|credit card|debit card)(?![\p{L}])/iu;

function luhn(digits) {
  let sum = 0, alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = +digits[i];
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d; alt = !alt;
  }
  return sum % 10 === 0;
}

function ibanOk(s) {
  const r = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of r) {
    const v = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + +d) % 97;
  }
  return rem === 1;
}

function validDate(dd, mm) { return dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12; }

/** "sk-a…, 51 characters" – nok til at genkende, aldrig nok til at bruge. */
export function mask(s) {
  const t = String(s);
  return `${t.slice(0, Math.min(4, Math.floor(t.length / 4)))}…, ${t.length} characters`;
}

/** Tegnrigdom pr. tegn: høj for tilfældige nøgler, lav for ord og navne. */
function entropy(s) {
  const n = new Map();
  for (const c of s) n.set(c, (n.get(c) ?? 0) + 1);
  let h = 0;
  for (const k of n.values()) { const p = k / s.length; h -= p * Math.log2(p); }
  return h;
}

/** Hemmeligheder i en tekst: [{ type, masked }]. */
export function findSecrets(text, raw = null) {
  const t = String(text ?? '');
  if (!t) return [];
  const out = [];
  // raw: samler de præcise tekststykker, så redactSecrets kan skjule dem (fx i samtalearkivet).
  const add = (type, s, exact = s) => { raw?.push({ type, value: exact }); if (!out.some((x) => x.type === type)) out.push({ type, masked: mask(s) }); };

  for (const [type, re] of KEY_PATTERNS) for (const m of t.matchAll(new RegExp(re.source, re.flags + 'g'))) add(type, m[0]);

  // Ukendte nøgler: lange, tilfældige strenge med store og små bogstaver og tal (ikke git-hashes, uuid'er eller ord).
  for (const m of t.matchAll(/(?<![\w/.-])[A-Za-z0-9_+/=-]{32,}(?![\w/.-])/g)) {
    const s = m[0];
    if (/^[0-9a-f]+$/i.test(s) || /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s)) continue;
    if (!/[a-z]/.test(s) || !/[A-Z]/.test(s) || !/\d/.test(s)) continue;
    // Navne som customerOnboardingFlow2026 består af lange ord; tilfældige nøgler skifter tegntype hele tiden.
    const runs = s.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+/g) ?? [];
    const avgRun = runs.length ? runs.reduce((n, r) => n + r.length, 0) / runs.length : 0;
    if (entropy(s) >= 4.2 && avgRun < 3.5) add('key or token', s);
  }

  // Kortnumre: 13–19 cifre (med mellemrum eller bindestreger), gyldigt kontrolciffer, kendt første ciffer.
  for (const m of t.matchAll(/(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])/g)) {
    const d = m[0].replace(/\D/g, '');
    if (d.length < 13 || d.length > 19 || !/^[2-6]/.test(d) || /^(\d)\1+$/.test(d)) continue;
    // Ordrenumre og id'er består også kontrolcifret en gang ud af ti: kræv grupper på fire eller et kort-ord i nærheden.
    const grouped = /^\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}$/.test(m[0].trim());
    if (luhn(d) && (grouped || CARD_WORD.test(t))) add('card number', d, m[0].trim());
  }

  // CPR-nummer: DDMMÅÅ-XXXX. Uden bindestreg kun, når ordet CPR står i nærheden.
  for (const m of t.matchAll(/(?<!\d)(\d{2})(\d{2})(\d{2})[- ](\d{4})(?!\d)/g)) {
    if (validDate(+m[1], +m[2])) add('CPR number', m[0]);
  }
  if (/\bcpr/i.test(t)) {
    for (const m of t.matchAll(/(?<!\d)(\d{2})(\d{2})(\d{2})(\d{4})(?!\d)/g)) if (validDate(+m[1], +m[2])) add('CPR number', m[0]);
  }

  // IBAN (fx DK50 0040 0440 1162 43): landekode, kontrolcifre og et gyldigt mod-97-tjek.
  for (const m of t.matchAll(/(?<![A-Z0-9])([A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?)(?![A-Z0-9])/g)) {
    const s = m[1].replace(/ /g, '');
    if (s.length >= 15 && s.length <= 34 && ibanOk(s)) add('bank account number (IBAN)', s, m[1]);
  }

  // Efter "er" skal værdien ligne en kode (tal eller tegn), så "adgangskoden til Netflix er lang" ikke rammes; efter ":" eller "=" er alt en kode.
  const pw = t.match(PASSWORD);
  if (pw) {
    const val = pw[3].replace(/[.!?]+$/, '');
    const strict = pw[2] === ':' || pw[2] === '=';
    const looksLikeCode = /\d/.test(val) || /[^\p{L}\d]/u.test(val) || (/\p{Lu}/u.test(val.slice(1)) && /\p{Ll}/u.test(val));
    if (!NOT_A_PASSWORD.has(val.toLowerCase()) && val.length >= 4 && (strict || looksLikeCode)) add('password', val);
  }
  const pin = t.match(PIN);
  if (pin) add('PIN code', pin[1]);
  return out;
}

/** Skjuler hemmeligheder i en tekst, linje for linje: "[hidden password]" i stedet for selve koden. */
export function redactSecrets(text) {
  return String(text ?? '').split('\n').map((line) => {
    if (line.length < 4) return line;
    const raw = [];
    findSecrets(line, raw);
    for (const { type, value } of raw.sort((a, b) => b.value.length - a.value.length)) if (value) line = line.split(value).join(`[hidden ${type}]`);
    return line;
  }).join('\n');
}

/** Tjekker alle tekstfelter i en hukommelse; kaster en fejl, der kan vises for AI'en uden at gentage hemmeligheden. */
export function assertNoSecrets(fields) {
  const found = [];
  for (const [name, v] of Object.entries(fields)) {
    const vals = Array.isArray(v) ? v : [v];
    for (const x of vals) if (typeof x === 'string') for (const f of findSecrets(x)) found.push({ ...f, field: name });
  }
  if (!found.length) return;
  const what = [...new Set(found.map((f) => f.type))];
  const e = new Error(`Not stored: this looks like ${what.length === 1 ? `a ${what[0]}` : what.map((w) => `a ${w}`).join(' and ')} ` +
    `(${found.map((f) => `${f.field}: ${f.masked}`).join('; ')}). yromem never stores passwords, keys, card numbers, CPR numbers or account numbers. ` +
    'Tell the user it was not saved and suggest a password manager. If it helps, store only where the secret is kept, without the secret itself ' +
    '(e.g. "The Wi-Fi password is in 1Password"). Do not repeat the secret in your reply.');
  e.code = 'SECRET';
  e.secrets = found;
  throw e;
}
