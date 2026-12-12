import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { setup, status, SetupError } from '../src/setup.js';
import { MemoryStore } from '../src/store.js';
import { Sync } from '../src/sync.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const ctx = (home) => ({ home, env: {} });

test('codex: writes an MCP block and the memory rules, keeps the rest, and can run again', () => {
  const home = tmp('yromem-home-');
  fs.mkdirSync(path.join(home, '.codex'));
  const cfg = path.join(home, '.codex', 'config.toml');
  fs.writeFileSync(cfg, 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"\n');
  fs.writeFileSync(path.join(home, '.codex', 'AGENTS.md'), '# My rules\nBe brief.\n');

  const r = setup('codex', { name: 'Bo "B" Hansen' }, ctx(home));
  assert.equal(r.changed.length, 2);
  const t = fs.readFileSync(cfg, 'utf8');
  assert.match(t, /^model = "gpt-5"\n\n\[mcp_servers\.other\]\ncommand = "other"\n\n# >>> yromem/);
  assert.match(t, /\[mcp_servers\.yromem\]\ncommand = ".*node.*"\nargs = \[".*server\.js"\]/);
  assert.match(t, /YROMEM_CLIENT = "codex"/);
  assert.match(t, /YROMEM_MEMBER_NAME = "Bo \\"B\\" Hansen"/);
  assert.ok(!/YROMEM_DIR|YROMEM_SYNC_DIR/.test(t), 'unset options are left out');
  const agents = fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8');
  assert.match(agents, /^# My rules\nBe brief\.\n\n<!-- yromem:start[^\n]*-->\n## yromem memory[\s\S]*call memory_brief once[\s\S]*<!-- yromem:end -->\n$/);
  assert.equal(fs.readFileSync(`${cfg}.before-yromem`, 'utf8'), 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"\n');

  // Igen uden flag: ingenting ændres; navnet huskes.
  assert.deepEqual(setup('codex', {}, ctx(home)).changed, []);
  // Navnet slås fra med en tom streng; resten bevares.
  setup('codex', { name: '' }, ctx(home));
  const t2 = fs.readFileSync(cfg, 'utf8');
  assert.ok(!/MEMBER_NAME|LICENSE/.test(t2));
  assert.equal(t2.match(/# >>> yromem/g).length, 1);
  assert.deepEqual(status(ctx(home)).map((s) => [s.client, s.configured, s.problems?.length ?? 0]), [['codex', true, 0], ['cursor', false, 0]]);

  // Fjern: kun vores blokke forsvinder.
  setup('codex', { remove: true }, ctx(home));
  assert.equal(fs.readFileSync(cfg, 'utf8'), 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"\n');
  assert.equal(fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8'), '# My rules\nBe brief.\n');
});

test('codex: refuses a yromem section it did not write, and checks folders', () => {
  const home = tmp('yromem-home-');
  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '[mcp_servers.yromem]\ncommand = "x"\n');
  assert.throws(() => setup('codex', {}, ctx(home)), /did not write/);
  fs.rmSync(path.join(home, '.codex', 'config.toml'));
  assert.throws(() => setup('codex', { sync: path.join(home, 'nope') }, ctx(home)), /does not exist/);
  assert.throws(() => setup('chatgpt', {}, ctx(home)), SetupError);
  setup('codex', { team: home }, ctx(home));
  assert.equal(fs.existsSync(path.join(home, '.codex', 'config.toml')), true);
});

test('cursor: adds yromem next to other servers, writes the rule, and a project rule on request', () => {
  const home = tmp('yromem-home-');
  const project = tmp('yromem-proj-');
  fs.mkdirSync(path.join(home, '.cursor'));
  const cfg = path.join(home, '.cursor', 'mcp.json');
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { github: { command: 'gh-mcp' } } }));
  const sync = tmp('yromem-sync-');
  setup('cursor', { sync, team: sync, project }, ctx(home));
  const j = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  assert.deepEqual(j.mcpServers.github, { command: 'gh-mcp' });
  assert.equal(j.mcpServers.yromem.env.YROMEM_CLIENT, 'cursor');
  assert.equal(j.mcpServers.yromem.env.YROMEM_SYNC_DIR, sync);
  assert.match(j.mcpServers.yromem.args[0], /server\.js$/);
  assert.match(fs.readFileSync(path.join(home, '.yromem', 'cursor-rule.md'), 'utf8'), /memory_brief/);
  assert.match(fs.readFileSync(path.join(project, '.cursor', 'rules', 'yromem.mdc'), 'utf8'), /^---\ndescription: .*\nalwaysApply: true\n---/);
  setup('cursor', { remove: true, project }, ctx(home));
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg, 'utf8')), { mcpServers: { github: { command: 'gh-mcp' } } });
  assert.equal(fs.existsSync(path.join(project, '.cursor', 'rules', 'yromem.mdc')), false);
  fs.writeFileSync(cfg, '{ not json');
  assert.throws(() => setup('cursor', {}, ctx(home)), /not valid JSON/);
});

test('the generated Codex config is valid TOML', { skip: !hasPython() }, () => {
  const home = tmp('yromem-home-');
  setup('codex', { name: 'Æble \\ "quote"', dir: path.join(home, 'mem dir') }, ctx(home));
  const out = spawnSyncPy(path.join(home, '.codex', 'config.toml'));
  const parsed = JSON.parse(out);
  assert.equal(parsed.mcp_servers.yromem.env.YROMEM_MEMBER_NAME, 'Æble \\ "quote"');
  assert.equal(parsed.mcp_servers.yromem.env.YROMEM_DIR, path.join(home, 'mem dir'));
});

function hasPython() {
  try { return spawnSyncPy(null) === 'ok'; } catch { return false; }
}
function spawnSyncPy(file) {
  const code = file
    ? 'import tomllib,json,sys; print(json.dumps(tomllib.load(open(sys.argv[1],"rb"))))'
    : 'import tomllib; print("ok")';
  const r = spawnSync('python3', ['-c', code, ...(file ? [file] : [])], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

test('several AI apps on one computer: concurrent writes and syncs lose nothing', async () => {
  const dir = tmp('yromem-shared-');
  const folder = tmp('yromem-folder-');
  const key = crypto.randomBytes(32).toString('hex');
  const worker = fileURLToPath(new URL('./fixtures/writer.js', import.meta.url));
  const run = (name) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', worker, dir, folder, name, '25'],
      { env: { ...process.env, YROMEM_KEY: key }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(err))));
  });
  await Promise.all([run('claude'), run('codex'), run('cursor')]);

  // En anden computer med samme nøgle henter alt fra mappen.
  process.env.YROMEM_KEY = key;
  try {
    const other = new MemoryStore({ dataDir: tmp('yromem-other-') });
    new Sync(other, folder).run();
    assert.equal(other.count(), 75);
    assert.equal(other.verify().ok, true);
    other.close();
  } finally { delete process.env.YROMEM_KEY; }
  assert.equal(fs.existsSync(path.join(dir, 'sync.lock')), false);
});

test('MCP: a Claude member and a Codex member share one team memory', async () => {
  const teamDir = tmp('yromem-mixed-team-');
  const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const base = (name) => ({ ...process.env, YROMEM_DIR: tmp(`yromem-mixed-${name}-`), YROMEM_KEY: crypto.randomBytes(32).toString('hex'),
    YROMEM_KEYSTORE: 'file', YROMEM_NO_BROWSER: '1' });
  const connect = async (command, args, env) => {
    delete env.YROMEM_TEAM_KEY;
    const client = new Client({ name: 'e2e', version: '0' });
    await client.connect(new StdioClientTransport({ command, args, env }));
    return { client, call: async (n, a = {}) => (await client.callTool({ name: n, arguments: a })).content[0].text };
  };
  // Anna: Claude Desktop (miljø som i manifest.json).
  const anna = await connect(process.execPath, ['--disable-warning=ExperimentalWarning', server],
    { ...base('anna'), YROMEM_TEAM_SYNC_DIR: teamDir, YROMEM_MEMBER_NAME: 'Anna' });
  // Bo: Codex, startet præcis som "yromem setup codex" skriver det.
  const home = tmp('yromem-bo-home-');
  const { server: s } = setup('codex', { team: teamDir, name: 'Bo' }, ctx(home));
  const bo = await connect(s.command, s.args, { ...base('bo'), ...s.env });
  try {
    await anna.call('memory_remember', { content: 'Novo har aftalt net 30 med Anna', subject: 'novo.terms', scope: 'team' });
    const inv = await anna.call('memory_team', { action: 'invite' });
    const code = (await (await fetch(inv.match(/\((http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/)\)/)[1])).text()).match(/class="code">([0-9A-Z-]{19})</)[1];
    const joinUrl = (await bo.call('memory_team', { action: 'join' })).match(/\((http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/)\)/)[1];
    assert.equal((await (await fetch(joinUrl + 'join', { method: 'POST', body: JSON.stringify({ code }) })).json()).ok, true);
    assert.match(await bo.call('memory_brief'), /# Team memory \(you are Bo\)[\s\S]*net 30 .*\(Anna\)/);
    await bo.call('memory_remember', { content: 'Bo sender kontrakten til Novo fredag', kind: 'task', scope: 'team' });
    await new Promise((r) => setTimeout(r, 2100));
    assert.match(await anna.call('memory_recall', { query: 'kontrakten novo' }), /kontrakten.*\n.*by Bo/);
  } finally { await anna.client.close(); await bo.client.close(); }
});

test('three AI apps starting at once on an empty folder end up with one shared key', async () => {
  const dir = tmp('yromem-fresh-');
  const folder = tmp('yromem-fresh-folder-');
  const worker = fileURLToPath(new URL('./fixtures/writer.js', import.meta.url));
  const env = { ...process.env, YROMEM_KEYSTORE: 'file' };
  delete env.YROMEM_KEY;
  await Promise.all(['claude', 'codex', 'cursor'].map((name) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', worker, dir, folder, name, '5'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(err))));
  })));
  const prev = process.env.YROMEM_KEYSTORE;
  process.env.YROMEM_KEYSTORE = 'file';
  try {
    const s = new MemoryStore({ dataDir: dir });
    assert.equal(s.count(), 15);
    assert.equal(s.verify().ok, true);
    s.close();
  } finally { if (prev === undefined) delete process.env.YROMEM_KEYSTORE; else process.env.YROMEM_KEYSTORE = prev; }
});
