// Samtalearkivet: hele samtaler, krypteret, søgbart; læsning af Claude Code-filer og eksporter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MemoryStore } from '../src/store.js';
import { ConversationArchive, chunkMessages } from '../src/archive.js';
import { parseClaudeCodeFile, syncClaudeCode, chatgptConversations, claudeConversations } from '../src/sources.js';
import { redactSecrets } from '../src/secrets.js';

process.env.YROMEM_KEYSTORE = 'file';
process.env.YROMEM_TEST_KEY_ARCHIVE = crypto.randomBytes(32).toString('hex');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const fresh = () => {
  const dir = tmp('yromem-arch-');
  const store = new MemoryStore({ dataDir: dir, keyEnv: 'YROMEM_TEST_KEY_ARCHIVE' });
  return { dir, store, a: new ConversationArchive(store) };
};
const T0 = Date.parse('2026-11-03T10:00:00Z');
const msgs = (...pairs) => pairs.map(([role, text], i) => ({ role, text, at: T0 + i * 60e3 }));

test('archive: stores whole conversations encrypted and finds them by words', () => {
  const { dir, store, a } = fresh();
  a.put({ source: 'claude-code', ext: 's1', title: 'Pricing', app: 'Claude Code', project: 'cashfloow', messages: msgs(
    ['user', 'Hvad skal Cashfloow koste for små bureauer?'],
    ['assistant', 'Jeg foreslår 499 kr om måneden for op til tre brugere, og 899 kr for resten.'],
  ) });
  a.put({ source: 'claude-code', ext: 's2', title: 'Garden', app: 'Claude Code', messages: msgs(['user', 'Hvornår skal tomaterne plantes ud?'], ['assistant', 'Efter isfrost, midt i maj.']) });
  const hits = a.search({ query: 'cashfloow pris bureauer' });
  assert.equal(hits[0].conv.title, 'Pricing');
  assert.match(hits[0].text, /499 kr/);
  assert.equal(hits[0].conv.project, 'cashfloow');
  // Intet i klartekst på disken.
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const raw = fs.readFileSync(path.join(dir, 'memory.db'));
  for (const w of ['bureauer', 'tomaterne', 'Pricing', 'cashfloow']) assert.equal(raw.includes(Buffer.from(w)), false, w);
  const page = a.get(hits[0].conv.id);
  assert.match(page.text, /^User: Hvad skal Cashfloow koste/);
  assert.match(page.text, /Assistant: Jeg foreslår 499/);
});

test('archive: same conversation again is not duplicated; a longer one replaces it', () => {
  const { a } = fresh();
  const m = msgs(['user', 'Første spørgsmål om Novo'], ['assistant', 'Svar om Novo']);
  assert.equal(a.put({ source: 'claude-code', ext: 'x', messages: m }).status, 'new');
  assert.equal(a.put({ source: 'claude-code', ext: 'x', messages: m }).status, 'same');
  const longer = [...m, { role: 'user', text: 'Og hvad med fakturaen til Novo?', at: T0 + 10 * 60e3 }];
  assert.equal(a.put({ source: 'claude-code', ext: 'x', messages: longer }).status, 'updated');
  assert.equal(a.stats().conversations, 1);
  assert.match(a.search({ query: 'fakturaen' })[0].text, /fakturaen til Novo/);
});

test('archive: secrets are hidden before anything is stored', () => {
  const { a } = fresh();
  a.put({ source: 'claude-code', ext: 'k', messages: msgs(['user', 'Min nøgle er sk-' + 'ant-abcdefghijklmnopqrstuvwxyz0123456789 og wifi-koden er Kalle!2026Hund'], ['assistant', 'Den gemmer jeg ikke.']) });
  const text = a.get(a.recent()[0].id).text;
  assert.doesNotMatch(text, /sk-ant-abc|Kalle!2026Hund/);
  assert.match(text, /\[hidden API key\]/);
  assert.match(text, /\[hidden password\]/);
  assert.equal(redactSecrets('helt almindelig tekst om customerOnboardingFlow2026'), 'helt almindelig tekst om customerOnboardingFlow2026');
});

test('archive: forget removes a conversation and keeps it out on the next read', () => {
  const { a } = fresh();
  const m = msgs(['user', 'Noget privat om lægebesøget'], ['assistant', 'Forstået.']);
  const { id } = a.put({ source: 'claude-code', ext: 'p', messages: m });
  a.forget(id);
  assert.equal(a.stats().conversations, 0);
  assert.equal(a.search({ query: 'lægebesøget' }).length, 0);
  assert.equal(a.put({ source: 'claude-code', ext: 'p', messages: m }).status, 'skipped');
});

test('archive: date filter and paging of long conversations', () => {
  const { a } = fresh();
  const long = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `Besked ${i} om budgettet ` + 'x'.repeat(400), at: T0 + i * 1000 }));
  const { id } = a.put({ source: 'claude-code', ext: 'long', messages: long });
  const p1 = a.get(id);
  assert.ok(p1.pages > 1);
  assert.match(a.get(id, { page: 2 }).text, /Besked \d+/);
  assert.equal(a.search({ query: 'budgettet', from: T0 + 86400e3 }).length, 0);
  assert.ok(a.search({ query: 'budgettet', to: T0 + 86400e3 }).length > 0);
  assert.ok(chunkMessages(long).every((c) => c.text.length <= 900));
});

test('archive: meaning search uses stored vectors', () => {
  const { a } = fresh();
  a.put({ source: 'claude-code', ext: 'v', messages: msgs(['user', 'Vores hund Bølle skal til dyrlægen'], ['assistant', 'Jeg noterer det.']) });
  const todo = a.pendingVectors('test');
  assert.equal(todo.length, 1);
  const v = new Float32Array(8); v[0] = 1;
  a.putVectors('test', [{ id: todo[0].id, vec: v }]);
  assert.equal(a.pendingVectors('test').length, 0);
  // Ingen fælles ord, men samme retning: findes alligevel.
  assert.equal(a.search({ query: 'kæledyr', qvec: v, model: 'test' }).length, 1);
});

// ---------- Claude Code-filer ----------

function writeSession(dir, name, lines) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}
const line = (type, content, extra = {}) => ({ type, sessionId: 'sess-1', cwd: '/Users/x/code/shop', timestamp: new Date(T0 + Math.random() * 1e5).toISOString(),
  message: { role: type, content }, ...extra });

test('Claude Code: keeps only what the user and the AI wrote', () => {
  const home = tmp('yromem-cc-');
  const dir = path.join(home, '.claude', 'projects', '-Users-x-code-shop');
  writeSession(dir, 'sess-1.jsonl', [
    { type: 'custom-title', customTitle: 'Checkout bug' },
    line('user', 'Checkout fejler med Stripe <system-reminder>secret internal note</system-reminder>'),
    line('assistant', [{ type: 'text', text: 'Jeg kigger på checkout.js' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'checkout.js' } }]),
    line('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'FILE CONTENTS SHOULD NOT BE KEPT' }]),
    line('assistant', [{ type: 'text', text: 'Fejlen er en manglende webhook.' }]),
    line('user', 'subagent prompt', { isSidechain: true }),
    line('user', 'meta', { isMeta: true }),
  ]);
  const c = parseClaudeCodeFile(path.join(dir, 'sess-1.jsonl'));
  assert.equal(c.title, 'Checkout bug');
  assert.equal(c.project, 'shop');
  assert.deepEqual(c.messages.map((m) => m.role), ['user', 'assistant']);
  assert.match(c.messages[1].text, /checkout\.js\nFejlen er en manglende webhook/);
  const all = c.messages.map((m) => m.text).join(' ');
  for (const bad of ['secret internal note', 'FILE CONTENTS', 'subagent prompt', 'meta']) assert.doesNotMatch(all, new RegExp(bad));
});

test('Claude Code: reads new and changed files, skips unchanged ones and test runs', () => {
  const home = tmp('yromem-cc-');
  const projects = path.join(home, '.claude', 'projects');
  const p = path.join(projects, 'p1');
  writeSession(p, 'a.jsonl', [line('user', 'Hvordan deployer vi til Render?'), line('assistant', 'Med en manuel deploy.')]);
  writeSession(path.join(projects, 'p2'), 'b.jsonl', [line('user', 'test prompt', { sessionId: 'sess-t', cwd: '/x/build/aitest/2026-12-12T18-02-32/new-user-welcome#1/cwd' })]);
  const { a } = fresh();
  assert.deepEqual(syncClaudeCode(a, { dirs: [projects] }), { added: 1, updated: 0, files: 2, pending: 0 });
  assert.deepEqual(syncClaudeCode(a, { dirs: [projects] }), { added: 0, updated: 0, files: 2, pending: 0 });
  fs.appendFileSync(path.join(p, 'a.jsonl'), JSON.stringify(line('user', 'Og hvad med miljøvariablerne?')) + '\n');
  assert.equal(syncClaudeCode(a, { dirs: [projects] }).updated, 1);
  assert.equal(a.stats().conversations, 1);
  assert.match(a.search({ query: 'miljøvariablerne' })[0].text, /miljøvariablerne/);
});

// ---------- eksporter ----------

test('exports: ChatGPT follows the chosen branch; Claude keeps both sides', () => {
  const gpt = [{ title: 'Ferie', create_time: T0 / 1000, current_node: 'c', conversation_id: 'g1', mapping: {
    r: { id: 'r', parent: null, message: null },
    a: { id: 'a', parent: 'r', message: { author: { role: 'user' }, create_time: T0 / 1000, content: { parts: ['Hvor skal vi hen i sommer?'] } } },
    old: { id: 'old', parent: 'a', message: { author: { role: 'assistant' }, create_time: T0 / 1000 + 1, content: { parts: ['GAMMELT SVAR'] } } },
    c: { id: 'c', parent: 'a', message: { author: { role: 'assistant' }, create_time: T0 / 1000 + 2, content: { parts: ['Hvad med Bornholm?'] } } },
  } }];
  const g = chatgptConversations(gpt)[0];
  assert.deepEqual(g.messages.map((m) => m.text), ['Hvor skal vi hen i sommer?', 'Hvad med Bornholm?']);
  const cl = claudeConversations([{ uuid: 'u1', name: 'Kontrakt', created_at: '2026-10-01T09:00:00Z', chat_messages: [
    { sender: 'human', text: 'Læs kontrakten med Novo', created_at: '2026-10-01T09:00:00Z' },
    { sender: 'assistant', text: 'Betalingsfristen er 30 dage.', created_at: '2026-10-01T09:01:00Z' }] }])[0];
  assert.deepEqual(cl.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(cl.ext, 'u1');
});

// ---------- gennem MCP ----------

test('MCP: conversation_search finds a Claude Code conversation and conversation_read shows it', async () => {
  const home = tmp('yromem-cchome-');
  writeSession(path.join(home, '.claude', 'projects', 'p'), 's.jsonl', [
    line('user', 'Hvad aftalte vi om betalingsfristen med Novo?'),
    line('assistant', 'Vi aftalte netto 30 dage, og fakturaen sendes den 14.'),
  ]);
  const dir = tmp('yromem-arch-e2e-');
  const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server],
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '', YROMEM_DIR: dir, YROMEM_KEY: crypto.randomBytes(32).toString('hex'), YROMEM_ARCHIVE: 'true' },
  });
  const client = new Client({ name: 'e2e', version: '0' });
  await client.connect(transport);
  try {
    const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text;
    const r = await call('conversation_search', { query: 'betalingsfrist Novo' });
    assert.match(r, /netto 30 dage/);
    const id = r.match(/\[(c_[0-9a-f]+)/)[1];
    assert.match(await call('conversation_read', { id }), /User: Hvad aftalte vi om betalingsfristen/);
    assert.match(await call('conversation_search', {}), /Most recent:/);
    assert.match(await call('memory_status'), /Conversation archive: 1 conversations \(1 Claude Code\)/);
    assert.match(await call('conversation_forget', { id, confirm: true }), /Removed/);
    assert.match(await call('conversation_search', { query: 'Novo' }), /archive is empty/);
  } finally {
    await client.close();
  }
});

test('MCP: an empty folder setting from Claude Desktop ("${user_config.data_dir}") means ~/.yromem', async () => {
  const home = tmp('yromem-placeholder-');
  const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server],
    env: { ...process.env, HOME: home, YROMEM_DIR: '${user_config.data_dir}', YROMEM_ARCHIVE: '${user_config.archive_conversations}', YROMEM_KEY: crypto.randomBytes(32).toString('hex') },
  });
  const client = new Client({ name: 'e2e', version: '0' });
  await client.connect(transport);
  try {
    const r = (await client.callTool({ name: 'memory_status', arguments: {} })).content[0].text;
    assert.match(r, new RegExp(`Data: ${path.join(fs.realpathSync(home), '.yromem').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|Data: ${path.join(home, '.yromem').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(r, /Conversation archive: 0 conversations/);
  } finally {
    await client.close();
  }
});

test('archive: a live chat log grows entry by entry and is searchable', () => {
  const { a } = fresh();
  const r1 = a.append({ ext: 'chat-1', title: 'Freebet-arbitrage', text: 'Knicks vinder hos Unibet til odds 1,32 med 189,39 kr. Bulls hos Mr Green til 3,50 med 100 kr cash bet.', at: T0 });
  const r2 = a.append({ ext: 'chat-1', text: 'Bulls vandt; Mr Green udbetalte 250 kr (kun nettogevinst). Overskud 60,61 kr som planlagt.', at: T0 + 60e3 });
  assert.equal(r1.id, r2.id);
  assert.equal(r2.entries, 2);
  assert.equal(a.stats().conversations, 1);
  const hit = a.search({ query: 'Chicago Bulls Mr Green' })[0];
  assert.equal(hit.conv.title, 'Freebet-arbitrage');
  assert.match(a.get(r1.id).text, /Log: Knicks[\s\S]*Log: Bulls vandt/);
  a.forget(r1.id);
  assert.equal(a.append({ ext: 'chat-1', text: 'mere' }).status, 'skipped');
});

test('MCP: ordinary chats get a chat id in the brief and can log; Claude Code does not', async () => {
  const dir = tmp('yromem-log-e2e-');
  const home = tmp('yromem-log-home-');
  const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const start = async (name) => {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server],
      env: { ...process.env, HOME: home, YROMEM_DIR: dir, YROMEM_KEY: key, YROMEM_ARCHIVE: 'true' } });
    const client = new Client({ name, version: '0' });
    await client.connect(transport);
    return { client, call: async (n, args = {}) => (await client.callTool({ name: n, arguments: args })).content[0].text };
  };
  const key = crypto.randomBytes(32).toString('hex');
  const chat = await start('claude-ai');
  try {
    const brief = await chat.call('memory_brief');
    const id = brief.match(/chat id "(c_\w+)"/)[1];
    assert.match(await chat.call('conversation_log', { chat_id: id, title: 'Odds', text: 'Bulls hos Mr Green til odds 3,50 med 100 kr.' }), /Logged \(1 entry/);
    assert.match(await chat.call('conversation_search', { query: 'Bulls odds' }), /Mr Green til odds 3,50/);
  } finally { await chat.client.close(); }
  const code = await start('claude-code');
  try { assert.doesNotMatch(await code.call('memory_brief'), /Conversation log/); } finally { await code.client.close(); }
});
