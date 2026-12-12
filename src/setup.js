// "yromem setup codex|cursor": kobler den samme hukommelse til andre AI-programmer end Claude Desktop.
//
// Alle programmer på computeren starter hver sin yromem-proces mod samme datamappe (~/.yromem) og samme
// nøgle (Keychain), så de deler hukommelse. Teamhukommelsen deles via team-mappen, uanset hvilket program
// det enkelte medlem bruger.
//
// Vi skriver kun inden for tydeligt markerede blokke og tager en sikkerhedskopi første gang, en fil ændres.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTRUCTIONS } from './instructions.js';

export const CLIENTS = { codex: 'Codex', cursor: 'Cursor' };
const ENV_KEYS = ['YROMEM_DIR', 'YROMEM_SYNC_DIR', 'YROMEM_TEAM_SYNC_DIR', 'YROMEM_MEMBER_NAME'];
const TOML_START = '# >>> yromem (managed by "yromem setup codex"; edit with that command)';
const TOML_END = '# <<< yromem';
const MD_START = '<!-- yromem:start (managed by "yromem setup") -->';
const MD_END = '<!-- yromem:end -->';

export class SetupError extends Error {}

const appRoot = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function paths({ home = os.homedir(), env = process.env } = {}) {
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  return {
    codexConfig: path.join(codexHome, 'config.toml'),
    codexAgents: path.join(codexHome, 'AGENTS.md'),
    cursorConfig: path.join(home, '.cursor', 'mcp.json'),
    cursorRule: path.join(home, '.yromem', 'cursor-rule.md'),
  };
}

const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);

/** Skriver filen; første gang en eksisterende fil ændres, gemmes originalen som <fil>.before-yromem. */
function write(file, text) {
  const old = read(file);
  if (old === text) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const backup = `${file}.before-yromem`;
  if (old !== null && !fs.existsSync(backup)) fs.writeFileSync(backup, old);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  return true;
}

/** Erstatter (eller fjerner, når block er null) en markeret blok; tilføjer den til sidst, hvis den mangler. */
export function replaceBlock(text, start, end, block) {
  const src = text ?? '';
  const a = src.indexOf(start);
  if (a !== -1) {
    const b = src.indexOf(end, a);
    if (b === -1) throw new SetupError(`found "${start}" without "${end}". Fix the file by hand.`);
    let tail = src.slice(b + end.length).replace(/^\r?\n/, '');
    let head = src.slice(0, a);
    if (!block) { head = head.replace(/\n+$/, head ? '\n' : ''); return head + (head && tail ? '\n' : '') + tail; }
    return head + block + '\n' + tail;
  }
  if (!block) return src;
  return src + (src && !src.endsWith('\n') ? '\n' : '') + (src ? '\n' : '') + block + '\n';
}

const tomlStr = (s) => JSON.stringify(String(s));

function codexBlock(server) {
  const lines = [TOML_START, '[mcp_servers.yromem]',
    `command = ${tomlStr(server.command)}`,
    `args = [${server.args.map(tomlStr).join(', ')}]`,
    'startup_timeout_sec = 30', '', '[mcp_servers.yromem.env]'];
  for (const [k, v] of Object.entries(server.env)) lines.push(`${k} = ${tomlStr(v)}`);
  lines.push(TOML_END);
  return lines.join('\n');
}

/** Env fra en tidligere kørsel, så man kan køre setup igen uden at skrive indstillingerne igen. */
function previousEnv(client, p) {
  if (client === 'codex') {
    const t = read(p.codexConfig) ?? '';
    const a = t.indexOf(TOML_START), b = t.indexOf(TOML_END, a);
    if (a === -1 || b === -1) return {};
    const out = {};
    for (const m of t.slice(a, b).matchAll(/^(YROMEM_[A-Z_]+) = (".*")\s*$/gm)) {
      try { out[m[1]] = JSON.parse(m[2]); } catch { /* ignoreres */ }
    }
    return out;
  }
  try { return JSON.parse(read(p.cursorConfig) ?? '{}').mcpServers?.yromem?.env ?? {}; } catch { return {}; }
}

function ruleText() {
  return `## yromem memory\n\nThis computer has yromem, an MCP server with long-term memory. Its tools are named memory_*.\n\n${INSTRUCTIONS}`;
}

/**
 * Kobler yromem til et AI-program. opts: { sync, team, name, dir, project, remove, dryRun }.
 * Tomme strenge slår en indstilling fra; udeladte beholder værdien fra sidst.
 */
export function setup(client, opts = {}, { home = os.homedir(), env = process.env, nodePath = process.execPath } = {}) {
  if (!CLIENTS[client]) throw new SetupError(`unknown program "${client}". Use: ${Object.keys(CLIENTS).join(', ')}`);
  const p = paths({ home, env });
  const changed = [], notes = [];
  const save = (file, text) => { if (opts.dryRun ? read(file) !== text : write(file, text)) changed.push(file); };

  if (opts.remove) {
    if (client === 'codex') {
      if (read(p.codexConfig) !== null) save(p.codexConfig, replaceBlock(read(p.codexConfig), TOML_START, TOML_END, null));
      if (read(p.codexAgents) !== null) save(p.codexAgents, replaceBlock(read(p.codexAgents), MD_START, MD_END, null));
    } else if (read(p.cursorConfig) !== null) {
      const cfg = parseCursor(read(p.cursorConfig), p.cursorConfig);
      if (cfg.mcpServers?.yromem) { delete cfg.mcpServers.yromem; save(p.cursorConfig, JSON.stringify(cfg, null, 2) + '\n'); }
      if (opts.project) removeProjectRule(opts.project, changed, opts.dryRun);
    }
    notes.push(`Your memories in ~/.yromem are untouched. Restart ${CLIENTS[client]}.`);
    return { client, changed, notes };
  }

  // Indstillinger: flag > tidligere kørsel > miljø.
  const prev = previousEnv(client, p);
  const pick = (flag, key) => (flag !== undefined ? String(flag).trim() : prev[key] ?? (env[key] ?? '').trim());
  const vals = {
    YROMEM_DIR: pick(opts.dir, 'YROMEM_DIR'),
    YROMEM_SYNC_DIR: pick(opts.sync, 'YROMEM_SYNC_DIR'),
    YROMEM_TEAM_SYNC_DIR: pick(opts.team, 'YROMEM_TEAM_SYNC_DIR'),
    YROMEM_MEMBER_NAME: pick(opts.name, 'YROMEM_MEMBER_NAME'),
  };
  for (const k of ['YROMEM_DIR', 'YROMEM_SYNC_DIR', 'YROMEM_TEAM_SYNC_DIR']) {
    if (vals[k]) vals[k] = path.resolve(vals[k].replace(/^~(?=$|\/|\\)/, home));
  }
  for (const k of ['YROMEM_SYNC_DIR', 'YROMEM_TEAM_SYNC_DIR']) {
    if (vals[k] && !fs.existsSync(vals[k])) throw new SetupError(`folder does not exist: ${vals[k]}. Create it in your iCloud Drive, Dropbox or OneDrive first.`);
  }

  const server = {
    command: nodePath,
    args: [path.join(appRoot(), 'src', 'server.js')],
    env: { YROMEM_CLIENT: client, ...Object.fromEntries(ENV_KEYS.filter((k) => vals[k]).map((k) => [k, vals[k]])) },
  };

  if (client === 'codex') {
    const cfg = read(p.codexConfig) ?? '';
    const outside = replaceBlock(cfg, TOML_START, TOML_END, null);
    if (/^\s*\[mcp_servers\.yromem(\.env)?\]/m.test(outside)) {
      throw new SetupError(`${p.codexConfig} already has a [mcp_servers.yromem] section that yromem setup did not write. Remove it and run again.`);
    }
    save(p.codexConfig, replaceBlock(cfg, TOML_START, TOML_END, codexBlock(server)));
    save(p.codexAgents, replaceBlock(read(p.codexAgents), MD_START, MD_END, `${MD_START}\n${ruleText()}\n${MD_END}`));
    notes.push('Restart Codex (or start a new session). It reads the memory rules from AGENTS.md and calls memory_brief at the start.');
  } else {
    const cfg = parseCursor(read(p.cursorConfig) ?? '{}', p.cursorConfig);
    cfg.mcpServers = { ...(cfg.mcpServers ?? {}), yromem: { command: server.command, args: server.args, env: server.env } };
    save(p.cursorConfig, JSON.stringify(cfg, null, 2) + '\n');
    save(p.cursorRule, ruleText() + '\n');
    if (opts.project) writeProjectRule(opts.project, save);
    notes.push('Restart Cursor and turn yromem on under Settings → MCP if it is off.');
    notes.push(`Cursor keeps its global rules in the app, not in a file: open Cursor Settings → Rules → User Rules and paste the text from ${p.cursorRule}. ` +
      'Or run setup with --project <folder> to add the rule to one project.');
  }
  if (vals.YROMEM_DIR) notes.push(`Memory folder: ${vals.YROMEM_DIR}. Use the same folder in your other AI apps to share one memory.`);
  return { client, changed, notes, server };
}

function parseCursor(text, file) {
  try { const v = JSON.parse(text); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch { /* nedenfor */ }
  throw new SetupError(`${file} is not valid JSON. Fix or move it, then run again.`);
}

const projectRule = (dir) => path.join(path.resolve(dir), '.cursor', 'rules', 'yromem.mdc');
function writeProjectRule(dir, save) {
  if (!fs.existsSync(dir)) throw new SetupError(`project folder does not exist: ${dir}`);
  save(projectRule(dir), `---\ndescription: yromem long-term memory\nalwaysApply: true\n---\n\n${ruleText()}\n`);
}
function removeProjectRule(dir, changed, dryRun) {
  const f = projectRule(dir);
  if (fs.existsSync(f)) { if (!dryRun) fs.rmSync(f); changed.push(f); }
}

/** Hvilke programmer er koblet til, og virker stierne stadig? */
export function status({ home = os.homedir(), env = process.env } = {}) {
  const p = paths({ home, env });
  const out = [];
  const check = (name, server) => {
    if (!server) { out.push({ client: name, configured: false }); return; }
    const problems = [];
    if (!fs.existsSync(server.command)) problems.push(`Node not found at ${server.command} (run setup again after changing Node)`);
    const entry = server.args?.find((a) => a.endsWith('server.js'));
    if (!entry || !fs.existsSync(entry)) problems.push(`yromem not found at ${entry} (unpack it again or run setup from its new place)`);
    out.push({ client: name, configured: true, problems });
  };
  const toml = read(p.codexConfig) ?? '';
  const a = toml.indexOf(TOML_START);
  if (a === -1) check('codex', null);
  else {
    const block = toml.slice(a, toml.indexOf(TOML_END, a));
    const cmd = block.match(/^command = (".*")$/m);
    const args = block.match(/^args = \[(.*)\]$/m);
    check('codex', { command: cmd ? JSON.parse(cmd[1]) : '', args: args ? JSON.parse(`[${args[1]}]`) : [] });
  }
  let cur = null;
  try { cur = JSON.parse(read(p.cursorConfig) ?? '{}').mcpServers?.yromem ?? null; } catch { /* ugyldig fil */ }
  check('cursor', cur);
  return out;
}
