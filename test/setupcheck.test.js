import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MemoryStore } from '../src/store.js';
import { strayMemory, countMemories } from '../src/setupcheck.js';

const KEY = 'ef'.repeat(32);
process.env.YROMEM_TEST_KEY_SETUP = KEY; // keyEnv er navnet på variablen
process.env.YROMEM_KEYSTORE = 'file';
const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
// Et falsk hjem med en eksisterende hukommelse i ~/.yromem, så testene aldrig rører den rigtige.
function fakeHome(n) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-home-'));
  const s = new MemoryStore({ dataDir: path.join(home, '.yromem'), keyEnv: 'YROMEM_TEST_KEY_SETUP' });
  for (let i = 0; i < n; i++) s.remember({ content: `Gammelt minde nummer ${i} om hund ${i}` });
  s.close();
  return home;
}

test('counts memories in another folder without the key, and spots a near-empty folder next to a full ~/.yromem', () => {
  const home = fakeHome(13);
  try {
    assert.equal(countMemories(path.join(home, '.yromem')).active, 13);
    const other = path.join(home, 'Desktop', 'mappe uden navn');
    assert.equal(strayMemory(other, 0, { home }).active, 13);
    assert.equal(strayMemory(other, 6, { home }), null, 'a folder in real use is left alone');
    assert.equal(strayMemory(path.join(home, '.yromem'), 0, { home }), null, '~/.yromem itself is never stray');
    assert.equal(strayMemory(other, 0, { home: fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-nohome-')) }), null, 'nothing in ~/.yromem: fine');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

async function connect(env, name = 'claude-ai') {
  const e = { ...process.env, ...env };
  delete e.YROMEM_SETUP_CHECK;
  const c = new Client({ name, version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: e, stderr: 'ignore' }));
  return { c, call: async (tool, args = {}) => (await c.callTool({ name: tool, arguments: args })).content[0].text };
}

test('real servers: an empty chosen folder points to ~/.yromem, and a second yromem in the same app is reported', { timeout: 60e3 }, async () => {
  const home = fakeHome(13);
  const base = { HOME: home, YROMEM_KEYSTORE: 'file', YROMEM_KEY: KEY, YROMEM_SEMANTIC: 'off', YROMEM_NO_BROWSER: '1', YROMEM_UPDATE_CHECK: 'off' };
  const a = await connect({ ...base, YROMEM_DIR: path.join(home, 'Desktop', 'mappe uden navn') });
  try {
    const b1 = await a.call('memory_brief');
    assert.match(b1.split('\n')[0], /^yromem · now/, 'the header stays first');
    assert.match(b1, /## Setup check\n- This memory \(folder .*mappe uden navn\) has 0 memories, but there is an existing yromem memory with 13 memories in .*\.yromem/);
    assert.match(b1, /Do NOT offer to copy or import/);
    assert.doesNotMatch(b1, /Getting started/, 'no import offer when the memory is elsewhere');
    assert.doesNotMatch(b1, /different yromem servers/, 'alone: no duplicate warning');
    const b = await connect({ ...base }); // den "gamle" indgang på ~/.yromem i samme app
    try {
      await new Promise((r) => setTimeout(r, 300));
      const b2 = await a.call('memory_brief');
      assert.match(b2, /2 different yromem servers are connected to Claude at the same time/);
      assert.doesNotMatch(await b.call('memory_brief'), /This memory \(folder/, 'the server on ~/.yromem is not told it is empty');
    } finally { await b.c.close(); }
    await new Promise((r) => setTimeout(r, 300));
    assert.doesNotMatch(await a.call('memory_brief'), /different yromem servers/, 'gone when the other stops');
    const codex = await connect({ ...base }, 'codex-mcp-client');
    try {
      await new Promise((r) => setTimeout(r, 300));
      assert.doesNotMatch(await a.call('memory_brief'), /different yromem servers/, 'another app sharing the memory is fine');
    } finally { await codex.c.close(); }
  } finally { await a.c.close(); fs.rmSync(home, { recursive: true, force: true }); }
});
