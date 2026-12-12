import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { normalizeRemote, projectFromPath } from '../src/project.js';
import { MemoryStore } from '../src/store.js';
import { Sync } from '../src/sync.js';
import { Team } from '../src/team.js';

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
function repo(name, remote) {
  const root = path.join(tmp('yromem-repo-'), name);
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'config'), '[core]\n\tbare = false\n' +
    (remote ? `[remote "upstream"]\n\turl = https://example.com/other/thing.git\n[remote "origin"]\n\turl = ${remote}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` : ''));
  return root;
}

test('remote addresses normalize to one project id', () => {
  for (const u of ['git@github.com:Anna/Shop.git', 'https://github.com/anna/shop', 'https://anna@github.com/anna/shop.git/',
    'ssh://git@github.com:22/anna/shop.git', 'git+ssh://git@github.com/Anna/Shop']) {
    assert.equal(normalizeRemote(u), 'github.com/anna/shop', u);
  }
  assert.equal(normalizeRemote('/srv/git/shop.git'), null);
  assert.equal(normalizeRemote('file:///srv/git/shop.git'), null);
  assert.equal(normalizeRemote(''), null);
});

test('a folder resolves to its repository: origin remote, subfolders, worktrees and plain folders', () => {
  const root = repo('Shop', 'git@github.com:anna/shop.git');
  const p = projectFromPath(path.join(root, 'src', 'deep'));
  assert.deepEqual(p, { key: 'git:github.com/anna/shop', name: 'Shop', root });
  assert.equal(projectFromPath(pathToFileURL(root).href).key, 'git:github.com/anna/shop');

  // Worktree: .git er en fil, der peger på hovedrepoets worktrees-mappe.
  const wt = path.join(tmp('yromem-wt-'), 'shop-feature');
  fs.mkdirSync(path.join(root, '.git', 'worktrees', 'feature'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'worktrees', 'feature', 'commondir'), '../..');
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(root, '.git', 'worktrees', 'feature')}\n`);
  assert.equal(projectFromPath(wt).key, 'git:github.com/anna/shop');

  const local = repo('Notes', null);
  assert.equal(projectFromPath(local).key, 'dir:notes');
  const plain = tmp('yromem-plain-');
  assert.equal(projectFromPath(plain).key, `dir:${path.basename(plain).toLowerCase()}`);
  assert.equal(projectFromPath(plain, { requireGit: true }), null);
  assert.equal(projectFromPath(os.homedir()), null);
  assert.equal(projectFromPath('/'), null);
  assert.equal(projectFromPath(path.join(plain, 'missing')), null);
});

test('project memories show only in their own project; recall ranks the current project first', () => {
  process.env.YROMEM_KEY = crypto.randomBytes(32).toString('hex');
  try {
    const s = new MemoryStore({ dataDir: tmp('yromem-proj-') });
    const shop = { key: 'git:github.com/anna/shop', name: 'shop' };
    const api = { key: 'git:github.com/anna/api', name: 'api' };
    s.remember({ content: 'Johan foretrækker korte svar', kind: 'preference' });
    s.remember({ content: 'Shop bruger pnpm, ikke npm', subject: 'build.tool', project: shop });
    s.remember({ content: 'API bruger npm og port 8080', subject: 'build.tool', project: api });
    s.remember({ content: 'Shop: migrerede til Postgres', kind: 'event', project: shop });

    const general = s.brief({});
    assert.match(general, /korte svar/);
    assert.ok(!/pnpm|8080|Postgres/.test(general), 'project memories stay out of the general brief');

    const b = s.brief({ project: shop });
    assert.match(b, /## Project shop\n.*pnpm[\s\S]*Postgres/);
    assert.ok(!/8080/.test(b));
    assert.match(b, /## Current state[\s\S]*korte svar/);
    assert.match(s.brief({ project: { key: 'git:x/y', name: 'new' } }), /## Project new \(nothing stored for this project yet\)/);

    const r = s.recall({ query: 'npm', project: api });
    assert.match(r.hits[0].content, /8080/);
    assert.equal(r.hits.length, 2);
    assert.match(s.recall({ query: 'npm', project: shop }).hits[0].content, /pnpm/);
    assert.equal(s.recall({ query: 'npm', project: shop, only_project: true }).hits.length, 1);
    assert.equal(s.recall({ query: 'npm', project: api }).hits[0].project_name, 'api');
    assert.equal(s.timeline({ project: shop }).entries.length, 2);

    // Ingen konflikt-advarsel på tværs af projekter? Samme subject i to projekter er to forskellige ting.
    const c = s.remember({ content: 'Shop bruger stadig pnpm 9', subject: 'build.tool', project: shop });
    assert.ok(c.conflicts.every((m) => m.project === shop.key), 'conflicts only within the same project');
    s.close();
  } finally { delete process.env.YROMEM_KEY; }
});

test('consolidation makes one digest per project and refuses to mix projects', () => {
  process.env.YROMEM_KEY = crypto.randomBytes(32).toString('hex');
  try {
    let t = Date.UTC(2026, 5, 1);
    const s = new MemoryStore({ dataDir: tmp('yromem-cons-'), now: () => t });
    const shop = { key: 'git:github.com/anna/shop', name: 'shop' };
    const a = s.remember({ content: 'Shop deploy fejlede', kind: 'event', project: shop }).id;
    const b = s.remember({ content: 'Shop deploy rettet', kind: 'event', project: shop }).id;
    const c = s.remember({ content: 'Johan holdt ferie', kind: 'event' }).id;
    t += 90 * 86400e3;
    const plan = s.consolidatePlan({});
    assert.deepEqual(plan.groups.map((g) => g.period).sort(), ['2026-06', '2026-06 · project shop']);
    assert.throws(() => s.consolidateCommit({ covers: [a, c], summary: 'blandet' }), /different projects/);
    const d = s.consolidateCommit({ covers: [a, b], summary: 'Shop deploy fejlede og blev rettet i juni' });
    assert.equal(s.get([d.id])[0].project, shop.key);
    assert.match(s.brief({ project: shop }), /## Project shop/);
    s.close();
  } finally { delete process.env.YROMEM_KEY; }
});

test('project memory travels through sync and team memory', () => {
  const key = crypto.randomBytes(32).toString('hex');
  process.env.YROMEM_KEY = key;
  const shop = { key: 'git:github.com/anna/shop', name: 'shop' };
  try {
    const folder = tmp('yromem-psync-');
    const one = new MemoryStore({ dataDir: tmp('yromem-one-') });
    one.remember({ content: 'Shop kører tests med vitest', project: shop });
    new Sync(one, folder).run();
    const two = new MemoryStore({ dataDir: tmp('yromem-two-') });
    new Sync(two, folder).run();
    assert.match(two.brief({ project: { ...shop, name: 'shop-checkout' } }), /## Project shop-checkout\n.*vitest/);
    assert.ok(!/vitest/.test(two.brief({})));
    one.close(); two.close();
  } finally { delete process.env.YROMEM_KEY; }

  process.env.YROMEM_KEYSTORE = 'file';
  try {
    const root = tmp('yromem-pteam-');
    const anna = new Team({ root, dataDir: tmp('yromem-anna-'), author: 'Anna' });
    const bo = new Team({ root, dataDir: tmp('yromem-bo-'), author: 'Bo' });
    bo.join(anna.invite().code);
    anna.store.remember({ content: 'Shop: Anna ejer betalingsmodulet', project: shop });
    anna.sync(); bo.sync();
    assert.match(bo.store.brief({ project: shop, label: 'Team memory' }), /## Team memory: Project shop\n.*betalingsmodulet \(Anna\)/);
    anna.close(); bo.close();
  } finally { delete process.env.YROMEM_KEYSTORE; }
});

const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
async function start({ cwd, roots, dir = tmp('yromem-pe2e-'), key = crypto.randomBytes(32).toString('hex') }) {
  const client = new Client({ name: 'e2e', version: '0' }, roots ? { capabilities: { roots: { listChanged: true } } } : {});
  if (roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: roots.map((r) => ({ uri: pathToFileURL(r).href, name: path.basename(r) })) }));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server], cwd,
    env: { ...process.env, YROMEM_DIR: dir, YROMEM_KEY: key } }));
  return { client, dir, key, call: async (n, a = {}) => (await client.callTool({ name: n, arguments: a })).content[0].text };
}

test('MCP: a coding app started in a repo gets project memory; Claude Desktop does not', async () => {
  const root = repo('shop', 'git@github.com:anna/shop.git');
  const codex = await start({ cwd: path.join(root, 'src') });
  try {
    assert.match(await codex.call('memory_brief'), /## Project shop \(nothing stored[\s\S]*\(Project: shop · github\.com\/anna\/shop\./);
    assert.match(await codex.call('memory_remember', { content: 'Shop bruger pnpm', project: 'current' }), /for project shop/);
    await codex.call('memory_remember', { content: 'Johan foretrækker korte svar', kind: 'preference' });
    assert.match(await codex.call('memory_brief'), /## Project shop\n.*pnpm/);
    assert.match(await codex.call('memory_remember', { content: 'x', project: path.join(root, 'nope') }), /project folder not found/);
  } finally { await codex.client.close(); }

  // Samme hukommelse i en app uden projekt (startet i hjemmemappen).
  const desktop = await start({ cwd: os.homedir(), dir: codex.dir, key: codex.key });
  try {
    const b = await desktop.call('memory_brief');
    assert.ok(!/pnpm|## Project/.test(b), b);
    assert.match(b, /korte svar/);
    assert.match(await desktop.call('memory_remember', { content: 'y', project: 'current' }), /no current project/);
    assert.match(await desktop.call('memory_recall', { query: 'pnpm' }), /pnpm[\s\S]*project: shop/);
    assert.match(await desktop.call('memory_brief', { project: root }), /## Project shop\n.*pnpm/);
    assert.match(await desktop.call('memory_recall', { query: 'pnpm korte', project: root }), /1 result\(s\) .*in project shop/);
  } finally { await desktop.client.close(); }
});

test('MCP: the project comes from the app\'s workspace folders (roots) when it reports them', async () => {
  const root = repo('api', 'https://github.com/anna/api.git');
  const cursor = await start({ cwd: os.homedir(), roots: [root] });
  try {
    assert.match(await cursor.call('memory_brief'), /## Project api[\s\S]*github\.com\/anna\/api/);
    assert.match(await cursor.call('memory_remember', { content: 'API lytter på port 8080', project: 'current' }), /for project api/);
  } finally { await cursor.client.close(); }
});
