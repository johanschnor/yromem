import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
async function connect(dir) {
  const c = new Client({ name: 'claude-ai', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [server], stderr: 'ignore',
    env: { ...process.env, YROMEM_DIR: dir, YROMEM_KEY: '12'.repeat(32), YROMEM_KEYSTORE: 'file', YROMEM_SETUP_CHECK: 'off', YROMEM_UPDATE_CHECK: 'off', YROMEM_SEMANTIC: 'off', YROMEM_NO_BROWSER: '1' } }));
  return { c, call: async (name, args = {}) => (await c.callTool({ name, arguments: args })).content[0].text };
}

test('a new user is welcomed in the first two conversations, and not once the memory is in use', { timeout: 60e3 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-welcome-'));
  const s = await connect(dir);
  try {
    const first = await s.call('memory_brief', { project: dir }); // også i kodeprogrammer
    assert.match(first, /## Getting started \(act on this\)\n- The user installed yromem minutes ago/);
    assert.match(first, /memory_import/);
    assert.doesNotMatch(first, /Second conversation/);
    assert.match(await s.call('memory_brief'), /Getting started[\s\S]*Second conversation: only mention it if it was not taken up/);
    assert.doesNotMatch(await s.call('memory_brief'), /Getting started/, 'not a third time');
  } finally { await s.c.close(); fs.rmSync(dir, { recursive: true, force: true }); }

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-welcome-'));
  const u = await connect(dir2);
  try {
    for (let i = 0; i < 5; i++) await u.call('memory_remember', { content: `Brugeren kan lide frugt nummer ${i}` });
    assert.doesNotMatch(await u.call('memory_brief'), /Getting started/, 'a memory in use gets no welcome');
  } finally { await u.c.close(); fs.rmSync(dir2, { recursive: true, force: true }); }
});
