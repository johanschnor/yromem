import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { compareVersions, checkForUpdate, briefNote, statusLine } from '../src/update.js';

const DAY = 86400e3;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-update-'));
const on = { YROMEM_UPDATE_CHECK: '' };
const fakeFetch = (body, calls = []) => async (url) => { calls.push(url); return { ok: true, json: async () => body }; };

test('versions compare by number, not as text', () => {
  assert.equal(compareVersions('1.12.1', '1.9.0'), 1);
  assert.equal(compareVersions('1.12.1', '1.12.1'), 0);
  assert.equal(compareVersions('1.12.1', '1.13.0'), -1);
});

test('checks at most once a day, keeps the last answer when offline, and ignores junk', async () => {
  const dir = tmp();
  const calls = [];
  let st = await checkForUpdate(dir, { now: 0, env: on, fetchImpl: fakeFetch({ version: '1.13.0', date: '2027-01-05', highlights: ['Faster search', 'x\u0007y'] }, calls) });
  assert.equal(st.latest.version, '1.13.0');
  assert.deepEqual(st.latest.highlights, ['Faster search', 'x y']);
  await checkForUpdate(dir, { now: DAY / 2, env: on, fetchImpl: fakeFetch({ version: '9.9.9' }, calls) });
  assert.equal(calls.length, 1, 'no second request within a day');
  st = await checkForUpdate(dir, { now: 2 * DAY, env: on, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(st.latest.version, '1.13.0', 'offline keeps the known version');
  st = await checkForUpdate(dir, { now: 4 * DAY, env: on, fetchImpl: fakeFetch({ version: '<script>', highlights: 'nope' }) });
  assert.equal(st.latest.version, '1.13.0', 'junk is ignored');
  await checkForUpdate(dir, { now: 6 * DAY, env: { YROMEM_UPDATE_CHECK: 'off' }, fetchImpl: () => assert.fail('must not fetch when off') });
});

test('the brief mentions a new version once, again after a week, and never for an older one', async () => {
  const dir = tmp();
  await checkForUpdate(dir, { now: 0, env: on, fetchImpl: fakeFetch({ version: '1.13.0', highlights: ['Update notices'] }) });
  const first = briefNote(dir, '1.12.1', { now: DAY, env: on });
  assert.match(first, /## Update available\n- yromem 1\.13\.0 is out \(this computer has 1\.12\.1\)\. New: Update notices/);
  assert.match(first, /github\.com\/johanschnor\/yromem\/releases\/latest/);
  assert.equal(briefNote(dir, '1.12.1', { now: 2 * DAY, env: on }), '', 'not again the next day');
  assert.notEqual(briefNote(dir, "1.12.1", { now: 9 * DAY, env: on }), '', 'reminded after a week');
  assert.equal(briefNote(dir, '1.13.0', { now: 40 * DAY, env: on }), '', 'nothing once updated');
  assert.equal(briefNote(dir, '1.14.0', { now: 40 * DAY, env: on }), '', 'nothing when newer than the published one');
  assert.match(statusLine(dir, '1.12.1', on), /1\.13\.0 is available \(this is 1\.12\.1\): Update notices/);
  assert.match(statusLine(dir, '1.13.0', on), /up to date \(1\.13\.0, checked/);
});

test('real server: checks in the background at start, and brief and status show the update', { timeout: 60e3 }, async () => {
  let hits = 0;
  const srv = http.createServer((req, res) => { hits++; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ version: '99.0.0', highlights: ['Something new'] })); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = tmp();
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/server.js', import.meta.url))],
    env: { ...process.env, YROMEM_DIR: dir, YROMEM_KEY: 'cd'.repeat(32), YROMEM_SEMANTIC: 'off', YROMEM_NO_BROWSER: '1', YROMEM_UPDATE_CHECK: '',
      YROMEM_UPDATE_URL: `http://127.0.0.1:${srv.address().port}/latest.json` }, stderr: 'ignore' });
  const c = new Client({ name: 't', version: '1' });
  await c.connect(transport);
  try {
    const call = async (name, args = {}) => (await c.callTool({ name, arguments: args })).content[0].text;
    for (let i = 0; i < 40 && !hits; i++) await new Promise((r) => setTimeout(r, 250));
    assert.equal(hits, 1, 'checked once in the background');
    await new Promise((r) => setTimeout(r, 200));
    const b = await call('memory_brief');
    assert.match(b, /yromem 99\.0\.0 is out \(this computer has \d+\.\d+\.\d+\)\. New: Something new/);
    assert.doesNotMatch(await call('memory_brief'), /Update available/, 'only once');
    assert.match(await call('memory_status'), /Updates: yromem 99\.0\.0 is available/);
    const version = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version;
    assert.equal(c.getServerVersion().version, version);
  } finally { await c.close(); srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
