import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { renderMarkdown, writeMarkdownExport, noteName } from '../src/mdexport.js';

const env = { YROMEM_KEY: '56'.repeat(32), YROMEM_KEYSTORE: 'file', YROMEM_SEMANTIC: 'off', YROMEM_NO_BROWSER: '1', YROMEM_UPDATE_CHECK: 'off', YROMEM_SETUP_CHECK: 'off' };

test('renders now, timeline, history and linked people, and never overwrites a folder with other files', () => {
  const t = new Date(2026, 10, 3, 10).getTime();
  const files = renderMarkdown([
    { id: 'm_1', kind: 'fact', status: 'active', content: 'Johan kører en Polestar 2', subject: 'user.car', valid_from: t },
    { id: 'm_0', kind: 'fact', status: 'superseded', content: 'Johan kører en Tesla', subject: 'user.car', valid_from: t - 9e9, valid_to: t },
    { id: 'm_2', kind: 'event', status: 'active', content: 'Møde med Novo', entities: ['Novo', 'Maria/HR'], valid_from: t, origin: { quote: 'vi mødtes med Novo' } },
    { id: 'm_3', kind: 'task', status: 'active', content: 'Ring til dyrlægen', due: '2026-11-20', valid_from: t },
    { id: 'm_4', kind: 'fact', status: 'purged', content: '[purged]', valid_from: t },
  ], { now: t });
  assert.match(files['Now.md'], /## Tasks and dates\n\n- 2026-11-03 · Ring til dyrlægen \(due 2026-11-20\)/);
  assert.match(files['Now.md'], /## Facts: user\n\n- 2026-11-03 · Johan kører en Polestar 2 <!-- m_1 -->/);
  assert.doesNotMatch(files['Now.md'], /Tesla|purged/);
  assert.match(files['History.md'], /Johan kører en Tesla \(replaced\)/);
  assert.match(files['Timeline.md'], /## November 2026\n\n- 2026-11-03 · Møde med Novo \[\[Novo\]\] \[\[Maria HR\]\] <!-- m_2 -->\n  - said: “vi mødtes med Novo”/);
  assert.ok(files['People and things/Maria HR.md'].includes('Møde med Novo'));
  assert.match(files['yromem.md'], /NOT encrypted/);
  assert.equal(noteName('a/b:c'), 'a b c');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-md-'));
  fs.writeFileSync(path.join(dir, 'mine.txt'), 'x');
  assert.throws(() => writeMarkdownExport(dir, [['', files]]), /already contains other files/);
  const dir2 = path.join(dir, 'new');
  assert.equal(writeMarkdownExport(dir2, [['', files]]).files, Object.keys(files).length);
  writeMarkdownExport(dir2, [['', files]]); // en tidligere eksport må gerne skrives over
  fs.rmSync(dir, { recursive: true, force: true });
});

test('memory_export tool and the export-md command write the files', { timeout: 60e3 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yromem-md-'));
  const out = path.join(dir, 'export');
  const c = new Client({ name: 'claude-ai', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/server.js', import.meta.url))], stderr: 'ignore',
    env: { ...process.env, ...env, YROMEM_DIR: path.join(dir, 'data') } }));
  try {
    await c.callTool({ name: 'memory_remember', arguments: { content: 'Ida starter i skole i august', entities: ['Ida'] } });
    const r = (await c.callTool({ name: 'memory_export', arguments: { folder: out } })).content[0].text;
    assert.match(r, /Exported 1 current memories .* Markdown files to .*export.*not encrypted/s);
    assert.match(fs.readFileSync(path.join(out, 'Now.md'), 'utf8'), /Ida starter i skole i august \[\[Ida\]\]/);
    assert.ok(fs.existsSync(path.join(out, 'People and things', 'Ida.md')));
  } finally { await c.close(); }
  const cli = execFileSync(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'export-md', path.join(dir, 'cli')],
    { env: { ...process.env, ...env, YROMEM_DIR: path.join(dir, 'data') }, encoding: 'utf8' });
  assert.match(cli, /Markdown files written to .*cli \(plain text, NOT encrypted\)/);
  assert.ok(fs.readFileSync(path.join(dir, 'cli', 'Now.md'), 'utf8').includes('Ida starter'));
  fs.rmSync(dir, { recursive: true, force: true });
});
