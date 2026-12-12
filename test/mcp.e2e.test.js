// Ende-til-ende: starter serveren som child process og taler MCP over stdio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const server = fileURLToPath(new URL('../src/server.js', import.meta.url));

test('MCP: free, no licence key needed (an old key or an empty field is ignored)', async () => {
  for (const lic of ['', '${user_config.license_key}', 'OFL1.old.key']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-free-'));
    const transport = new StdioClientTransport({
      command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server],
      env: { ...process.env, YROMEM_DIR: dir, YROMEM_KEYSTORE: 'file', YROMEM_LICENSE: lic },
    });
    const client = new Client({ name: 'e2e', version: '0' });
    await client.connect(transport);
    try {
      const r = await client.callTool({ name: 'memory_remember', arguments: { content: 'Gratis virker' } });
      assert.ok(!r.isError, r.content[0].text);
      assert.match(r.content[0].text, /Stored/);
      assert.ok(!/licen[cs]e/i.test((await client.callTool({ name: 'memory_brief', arguments: {} })).content[0].text));
    } finally {
      await client.close();
    }
  }
});

test('MCP roundtrip', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-e2e-'));
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server],
    env: { ...process.env, YROMEM_DIR: dir, YROMEM_KEY: crypto.randomBytes(32).toString('hex') },
  });
  const client = new Client({ name: 'e2e', version: '0' });
  await client.connect(transport);
  try {
    assert.match(client.getInstructions(), /memory_brief/);
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ['conversation_forget', 'conversation_log', 'conversation_read', 'conversation_search', 'memory_brief', 'memory_consolidate', 'memory_export', 'memory_get', 'memory_import',
      'memory_invalidate', 'memory_key_backup', 'memory_pair', 'memory_purge', 'memory_recall', 'memory_recap', 'memory_remember', 'memory_status', 'memory_team', 'memory_tidy', 'memory_timeline', 'memory_view']);
    const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text;

    const r1 = await call('memory_remember', { content: 'Cashfloow-prisen er 499 kr/md', subject: 'cashfloow.price', valid_from: '2026-09' });
    const id1 = r1.match(/\[(m_\w+)\]/)[1];
    await call('memory_remember', { content: 'Cashfloow-prisen er 699 kr/md', subject: 'cashfloow.price', supersedes: [id1] });
    assert.match(await call('memory_recall', { query: 'cashfloow pris' }), /699/);
    assert.match(await call('memory_recall', { query: 'cashfloow pris', as_of: '2026-10-01' }), /499/);
    assert.match(await call('memory_timeline', {}), /superseded/);
    assert.match(await call('memory_brief'), /Current state[\s\S]*699/);
    assert.match(await call('memory_status'), /Integrity: OK/);
  } finally {
    await client.close();
  }
});

test('MCP: two computers share memory through an encrypted sync folder', async () => {
  const key = crypto.randomBytes(32).toString('hex');
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-e2e-sync-'));
  const start = async () => {
    const transport = new StdioClientTransport({
      command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server],
      env: { ...process.env, YROMEM_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-e2e-dev-')), YROMEM_KEY: key, YROMEM_SYNC_DIR: shared },
    });
    const client = new Client({ name: 'e2e', version: '0' });
    await client.connect(transport);
    return { client, call: async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text };
  };
  const a = await start();
  const b = await start();
  try {
    await a.call('memory_remember', { content: 'Johan foretrækker svar på dansk', kind: 'preference', subject: 'user.language' });
    const brief = await b.call('memory_brief');
    assert.match(brief, /foretrækker svar på dansk/);
    assert.match(brief, /Sync: 1 change/);
    assert.match(await b.call('memory_status'), /Sync: on .* 1 other computer/);
    for (const f of fs.readdirSync(shared, { recursive: true })) {
      const p = path.join(shared, f);
      if (fs.statSync(p).isFile()) assert.ok(!/dansk/.test(fs.readFileSync(p, 'latin1')));
    }
  } finally {
    await a.client.close(); await b.client.close();
  }
});

test('MCP: pair a new computer with the one-time code from the local QR page', async () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-e2e-pair-'));
  const start = async (key) => {
    const client = new Client({ name: 'e2e', version: '0' });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server],
      env: { ...process.env, YROMEM_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-e2e-dev-')), YROMEM_KEY: key,
        YROMEM_SYNC_DIR: shared, YROMEM_NO_BROWSER: '1' },
    }));
    return { client, call: async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text };
  };
  const a = await start(crypto.randomBytes(32).toString('hex'));
  const b = await start(crypto.randomBytes(32).toString('hex')); // ny computer med sin egen nøgle
  try {
    await a.call('memory_remember', { content: 'Kunden Novo betaler net 30', subject: 'novo.terms' });
    assert.match(await b.call('memory_brief'), /not connected to the sync folder yet/);

    const shown = await a.call('memory_pair', { action: 'show' });
    const showUrl = shown.match(/\((http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/)\)/)[1];
    assert.ok(!/[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/.test(shown), 'code must not be in the chat');
    const html = await (await fetch(showUrl)).text();
    assert.match(html, /<svg/);
    const code = html.match(/class="code">([0-9A-Z-]{19})</)[1];
    // Uden token: ingen adgang.
    assert.equal((await fetch(showUrl.replace(/\/[0-9a-f]+\/$/, '/x/'))).status, 404);

    const joined = await b.call('memory_pair', { action: 'join' });
    const joinUrl = joined.match(/\((http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/)\)/)[1];
    const post = (c) => fetch(joinUrl + 'join', { method: 'POST', body: JSON.stringify({ code: c }) }).then((r) => r.json());
    assert.equal((await post('AAAA-BBBB-CCCC-DDDD')).ok, false);
    const ok = await post(code.toLowerCase());
    assert.equal(ok.ok, true, ok.error);
    assert.match(ok.message, /1 change/);
    assert.match(await b.call('memory_recall', { query: 'novo' }), /net 30/);
    assert.equal((await (await fetch(showUrl + 'status')).json()).paired, true);
    // Begge veje: b's nye minder når a.
    await b.call('memory_remember', { content: 'Mødet med Novo er flyttet til fredag', kind: 'event' });
    assert.match(await a.call('memory_brief'), /flyttet til fredag/);
  } finally {
    await a.client.close(); await b.client.close();
  }
});

test('MCP: team memory between two teammates; personal memory stays private', async () => {
  const teamDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-e2e-team-'));
  const start = async (name) => {
    const client = new Client({ name: 'e2e', version: '0' });
    const env = { ...process.env, YROMEM_DIR: fs.mkdtempSync(path.join(os.tmpdir(), `yromem-e2e-${name}-`)),
      YROMEM_KEY: crypto.randomBytes(32).toString('hex'), YROMEM_KEYSTORE: 'file',
      YROMEM_TEAM_SYNC_DIR: teamDir, YROMEM_MEMBER_NAME: name, YROMEM_NO_BROWSER: '1' };
    delete env.YROMEM_TEAM_KEY;
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server], env }));
    return { client, call: async (n, args = {}) => (await client.callTool({ name: n, arguments: args })).content[0].text };
  };
  const anna = await start('Anna');
  const bo = await start('Bo');
  try {
    await anna.call('memory_remember', { content: 'Novo har aftalt net 30 med Anna', subject: 'novo.terms', scope: 'team' });
    await anna.call('memory_remember', { content: 'Anna foretrækker korte svar', kind: 'preference' });
    assert.match(await bo.call('memory_brief'), /not joined the team yet/);

    const inv = await anna.call('memory_team', { action: 'invite' });
    const invUrl = inv.match(/\((http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/)\)/)[1];
    const code = (await (await fetch(invUrl)).text()).match(/class="code">([0-9A-Z-]{19})</)[1];
    const joined = await bo.call('memory_team', { action: 'join' });
    const joinUrl = joined.match(/\((http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/)\)/)[1];
    const res = await (await fetch(joinUrl + 'join', { method: 'POST', body: JSON.stringify({ code }) })).json();
    assert.equal(res.ok, true, res.error);

    const brief = await bo.call('memory_brief');
    assert.match(brief, /# Team memory \(you are Bo\)/);
    assert.match(brief, /net 30 .*\(Anna\)/);
    assert.ok(!/korte svar/.test(brief), 'personal memory must not reach teammates');
    await bo.call('memory_remember', { content: 'Bo sender kontrakten til Novo fredag', kind: 'task', scope: 'team' });
    await new Promise((r) => setTimeout(r, 2100));
    const recall = await anna.call('memory_recall', { query: 'kontrakten novo' });
    assert.match(recall, /\[t_\w+\] task.*\n.*kontrakten.*\n.*by Bo/);
    assert.match(await anna.call('memory_team', { action: 'status' }), /key generation e1 · you are "Anna"[\s\S]*1 other computer/);
    assert.match(await anna.call('memory_team', { action: 'rotate' }), /confirm=true/);
  } finally {
    await anna.client.close(); await bo.client.close();
  }
});

test('MCP: team memory needs no licence', async () => {
  const client = new Client({ name: 'e2e', version: '0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--disable-warning=ExperimentalWarning', server],
    env: { ...process.env, YROMEM_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-e2e-lic-')), YROMEM_KEY: crypto.randomBytes(32).toString('hex'),
      YROMEM_TEAM_SYNC_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-e2e-lic-team-')) },
  }));
  try {
    const call = async (n, args = {}) => (await client.callTool({ name: n, arguments: args })).content[0].text;
    assert.match(await call('memory_remember', { content: 'Personligt virker' }), /Stored/);
    assert.match(await call('memory_remember', { content: 'Team virker også', scope: 'team' }), /Stored/);
    assert.ok(!/licen[cs]e/i.test(await call('memory_brief')));
  } finally { await client.close(); }
});
