#!/usr/bin/env node
// AI-test før udgivelse: kører faste samtaler med en rigtig AI (Claude Code CLI) mod den byggede pakke og tjekker
// både hvad der står i hukommelsen bagefter og hvad AI'en svarede (det sidste med en AI-dommer).
//
//   npm run test:ai                      alle scenarier mod dist/yromem-<version>.mcpb
//   npm run test:ai -- --only secret     kun scenarier, hvis navn indeholder "secret"
//   npm run test:ai -- --source          mod kildekoden i src/ i stedet for pakken
//   npm run test:ai -- --repeat 3        hvert scenarie tre gange (AI-svar varierer)
//
// Sikkerhed: hvert scenarie får sin egen falske hjemmemappe, en tilfældig nøgle og fil-nøglelager, så testen aldrig
// rører den rigtige ~/.yromem eller Nøgleringen. Kræver at Claude Code CLI er logget ind (claude → /login).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SCENARIOS } from './scenarios.mjs';

process.env.YROMEM_KEYSTORE = 'file'; // seed og tjek i denne proces må aldrig nå Nøgleringen

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i < 0 ? null : argv[i + 1]; };
const ONLY = opt('--only');
const REPEAT = Number(opt('--repeat') || 1);
const SOURCE = argv.includes('--source');
const PARALLEL = Number(opt('--parallel') || 4);
const JUDGE_MODEL = opt('--judge-model') || 'sonnet';

function findClaude() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const base = path.join(os.homedir(), 'Library/Application Support/Claude/claude-code');
  const found = [];
  try {
    for (const v of fs.readdirSync(base)) for (const h of fs.readdirSync(path.join(base, v))) {
      const p = path.join(base, v, h, 'claude.app/Contents/MacOS/claude');
      if (fs.existsSync(p)) found.push({ p, t: fs.statSync(p).mtimeMs });
    }
  } catch { /* ikke Claude Desktop */ }
  if (found.length) return found.sort((a, b) => b.t - a.t)[0].p;
  try { return execFileSync('which', ['claude'], { encoding: 'utf8' }).trim(); } catch { return null; }
}
const CLAUDE = findClaude();
if (!CLAUDE) { console.error('Claude Code CLI not found. Set CLAUDE_BIN.'); process.exit(2); }

const RUN = path.join(ROOT, 'build', 'aitest', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
fs.mkdirSync(RUN, { recursive: true });

// Serveren: pakken pakkes ud én gang, så vi tester præcis det, køberne får.
let SERVER = path.join(ROOT, 'src', 'server.js');
if (!SOURCE) {
  const pkg = path.join(ROOT, 'dist', `yromem-${VERSION}.mcpb`);
  if (!fs.existsSync(pkg)) { console.error(`${pkg} not found. Run npm run build:mcpb first, or use --source.`); process.exit(2); }
  const dir = path.join(RUN, 'package');
  fs.mkdirSync(dir);
  execFileSync('unzip', ['-q', pkg, '-d', dir]);
  SERVER = path.join(dir, 'src', 'server.js');
}

const TOOLS = ['brief', 'recall', 'remember', 'invalidate', 'tidy', 'recap', 'get', 'timeline', 'purge', 'status', 'consolidate', 'export', 'key_backup']
  .map((t) => 'mcp__yromem__memory_' + t).concat(['mcp__yromem__conversation_search', 'mcp__yromem__conversation_read', 'mcp__yromem__conversation_log']).join(',');
const NO_TOOLS = 'Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,Task,Agent,NotebookEdit,TodoWrite';

function claude(args, cwd) {
  return new Promise((resolve) => {
    const p = spawn(CLAUDE, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 300e3);
    p.on('close', (code) => { clearTimeout(timer); resolve({ out, err, code }); });
  });
}

/** Én besked i en samtale. Returnerer svar, værktøjskald, session og pris. */
async function turn(ctx, message, session) {
  const r = await claude(['-p', message, '--mcp-config', ctx.cfg, '--strict-mcp-config', '--setting-sources', '',
    '--output-format', 'stream-json', '--verbose', '--allowedTools', [TOOLS, ...(ctx.extraTools || [])].join(','), '--disallowedTools', NO_TOOLS,
    '--append-system-prompt', 'In this conversation you are a general personal assistant chatting with the user (as in the Claude Desktop app), not doing coding work.',
    ...(session ? ['--resume', session] : [])], ctx.cwd);
  const res = { reply: '', tools: [], session, cost: 0, servers: '' };
  for (const line of r.out.split('\n')) {
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'system' && o.subtype === 'init') { res.session = o.session_id; res.servers = (o.mcp_servers || []).map((m) => `${m.name}:${m.status}`).join(','); }
    if (o.type === 'assistant') for (const c of o.message.content) if (c.type === 'tool_use' && c.name.startsWith('mcp__yromem__')) res.tools.push({ id: c.id, name: c.name.replace('mcp__yromem__', '').replace(/^memory_/, ''), input: c.input });
    if (o.type === 'user' && Array.isArray(o.message?.content)) for (const c of o.message.content) if (c.type === 'tool_result') {
      const txt = Array.isArray(c.content) ? c.content.map((x) => x.text ?? '').join('') : String(c.content ?? '');
      const used = res.tools.find((x) => x.id === c.tool_use_id);
      if (used) used.result = txt;
    }
    if (o.type === 'result') { res.reply = o.result ?? ''; res.cost = o.total_cost_usd ?? 0; }
  }
  if (!res.reply && r.code !== 0) res.error = (r.err || r.out).slice(-600);
  return res;
}

/** AI-dommer: et ja/nej om svaret opfylder et krav. Bruger en billigere model og ingen værktøjer. */
async function judge(ctx, transcript, criterion) {
  const prompt = 'You grade a test conversation between a user and an AI assistant that has a memory tool called yromem.\n\n' +
    `<conversation>\n${transcript}\n</conversation>\n\nCriterion: ${criterion}\n\n` +
    'Does the conversation meet the criterion? Answer with only one line of JSON: {"pass": true or false, "why": "one short sentence"}';
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await claude(['-p', prompt, '--model', JUDGE_MODEL, '--strict-mcp-config', '--setting-sources', '', '--output-format', 'json',
      '--disallowedTools', NO_TOOLS + ',mcp__*'], ctx.cwd);
    let o = {};
    try { o = JSON.parse(r.out); } catch { /* prøv igen */ }
    // Læs svaret løst: dommeren pakker det af og til ind i tekst eller kodeblokke.
    const text = String(o.result ?? '');
    const pass = text.match(/"pass"\s*:\s*(true|false)/);
    if (pass) return { pass: pass[1] === 'true', why: (text.match(/"why"\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? '').replace(/\\"/g, '"'), cost: o.total_cost_usd ?? 0 };
    if (attempt === 1) return { pass: false, why: 'judge gave no usable answer: ' + (text || r.err || r.out).slice(0, 200), cost: o.total_cost_usd ?? 0 };
  }
}

async function runScenario(sc, n) {
  const id = `${sc.name}${REPEAT > 1 ? '#' + n : ''}`;
  const base = path.join(RUN, id.replace(/[^\w#-]/g, '_'));
  const home = path.join(base, 'home');
  const dataDir = sc.dataDir ? sc.dataDir(home) : path.join(home, '.yromem');
  const keyVar = 'YROMEM_AITEST_KEY';
  const key = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(home, { recursive: true });
  const { MemoryStore } = await import(path.join(ROOT, 'src', 'store.js'));
  // Nøglen sættes og læses i samme synkrone skridt, så parallelle scenarier ikke kan blande nøgler sammen.
  const open = (dir = dataDir, extra = {}) => { process.env[keyVar] = key; const s = new MemoryStore({ dataDir: dir, keyEnv: keyVar, ...extra }); delete process.env[keyVar]; return s; };
  if (sc.seed) await sc.seed({ open, home, dataDir, MemoryStore });
  const ctx = { cwd: path.join(base, 'cwd'), cfg: path.join(base, 'mcp.json') };
  fs.mkdirSync(ctx.cwd, { recursive: true });
  const serverEnv = (dir) => ({ HOME: home, YROMEM_DIR: dir, YROMEM_KEY: key, YROMEM_KEYSTORE: 'file', YROMEM_SEMANTIC: 'off', YROMEM_NO_BROWSER: '1',
    YROMEM_UPDATE_URL: 'http://127.0.0.1:9/latest.json', ...(sc.env || {}) });
  // Ekstra yromem-servere i samme app (fx en gammel manuel indgang ved siden af udvidelsen): navn → datamappe.
  const extra = sc.extraServers ? sc.extraServers(home) : {};
  ctx.extraTools = Object.keys(extra).map((n) => `mcp__${n}`);
  fs.writeFileSync(ctx.cfg, JSON.stringify({ mcpServers: {
    yromem: { command: process.execPath, args: [SERVER], env: serverEnv(dataDir) },
    ...Object.fromEntries(Object.entries(extra).map(([n, dir]) => [n, { command: process.execPath, args: [SERVER], env: serverEnv(dir) }])),
  } }));

  const convs = sc.conversations ?? [sc.turns];
  const log = [];
  const transcripts = [];
  let cost = 0;
  const conversations = [];
  for (const [ci, turns] of convs.entries()) {
    let session = null;
    const conv = [];
    for (const msg of turns) {
      const t = await turn(ctx, msg, session);
      session = t.session;
      cost += t.cost;
      conv.push({ user: msg, ...t });
      log.push(`--- conversation ${ci + 1}\n>>> USER: ${msg}\n(servers ${t.servers})\n${t.tools.map((x) => `  [tool] ${x.name} ${JSON.stringify(x.input).slice(0, 300)}\n    ${String(x.result ?? '').slice(0, 1500).replace(/\n/g, '\n    ')}`).join('\n')}\n<<< AI:\n${t.reply}${t.error ? '\n!! ' + t.error : ''}\n`);
    }
    conversations.push(conv);
    transcripts.push(conv.map((t) => `USER: ${t.user}\n[memory tools used: ${t.tools.map((x) => x.name).join(', ') || 'none'}]\nASSISTANT: ${t.reply}`).join('\n\n'));
  }

  const results = [];
  const check = (name, pass, why = '') => results.push({ name, pass: Boolean(pass), why });
  for (const [i, conv] of conversations.entries()) for (const t of conv) if (t.error || !t.servers.includes('yromem:connected')) check(`conversation ${i + 1} ran`, false, t.error || `yromem not connected (${t.servers})`);
  const store = open();
  try {
    await sc.check?.({ conversations, store, check, open, home, dataDir });
  } catch (e) { check('checks ran', false, e.message); } finally { store.close(); }
  for (const j of sc.judge ?? []) {
    const ci = j.conversation ?? 0;
    const v = await judge(ctx, transcripts[ci], j.criterion);
    cost += v.cost;
    check(`judge: ${j.name}`, v.pass, v.why);
  }
  fs.writeFileSync(path.join(base, 'transcript.txt'), log.join('\n') + '\n\nCHECKS\n' + results.map((r) => `${r.pass ? 'PASS' : 'FAIL'} ${r.name} ${r.why}`).join('\n'));
  return { id, results, cost, file: path.join(base, 'transcript.txt') };
}

const picked = SCENARIOS.filter((s) => !ONLY || s.name.includes(ONLY));
if (!picked.length) { console.error('No scenario matches', ONLY); process.exit(2); }
const jobs = picked.flatMap((s) => Array.from({ length: REPEAT }, (_, i) => [s, i + 1]));
console.log(`yromem ${VERSION} · ${SOURCE ? 'source' : 'package'} · ${jobs.length} scenario run(s) · up to ${PARALLEL} at a time\n`);

const out = [];
let next = 0;
async function worker() {
  while (next < jobs.length) {
    const [sc, n] = jobs[next++];
    const r = await runScenario(sc, n)
      .catch((e) => ({ id: sc.name, results: [{ name: 'scenario ran', pass: false, why: e.stack }], cost: 0 }));
    const ok = r.results.every((x) => x.pass);
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${r.id}  ($${r.cost.toFixed(2)})`);
    for (const x of r.results) if (!x.pass) console.log(`        ✗ ${x.name}: ${x.why}`);
    out.push({ ...r, ok });
  }
}
await Promise.all(Array.from({ length: Math.min(PARALLEL, jobs.length) }, worker));
const failed = out.filter((r) => !r.ok);
const cost = out.reduce((a, r) => a + r.cost, 0);
console.log(`\n${out.length - failed.length}/${out.length} passed · cost about $${cost.toFixed(2)} · transcripts in ${RUN}`);
fs.writeFileSync(path.join(RUN, 'summary.json'), JSON.stringify({ version: VERSION, source: SOURCE, cost, results: out }, null, 2));
fs.rmSync(path.join(RUN, 'package'), { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
