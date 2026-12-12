// Kilder til samtalearkivet.
//  - Claude Code (også Code-fanen i Claude Desktop) gemmer hver samtale som en .jsonl-fil i ~/.claude/projects.
//    Filerne læses kun; kun brugerens og AI'ens tekst tages med (ikke værktøjskald, filindhold eller systembeskeder).
//  - Claude- og ChatGPT-eksporter (conversations.json) giver hele chathistorikken fra web, telefon og desktop.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_MSG = 20000; // meget lange beskeder (indsat logfil, kode) afkortes i arkivet

/** Fjerner det, Claude Code selv lægger ind i beskeder: systempåmindelser, kommandoer, hook-output. */
export function cleanText(t) {
  return String(t ?? '')
    .replace(/<(system-reminder|local-command-stdout|local-command-stderr|command-message|command-args|user-prompt-submit-hook|pasted_content[^>]*)>[\s\S]*?<\/\1[^>]*>/g, ' ')
    .replace(/<command-name>([\s\S]*?)<\/command-name>/g, '$1')
    .replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_MSG);
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((x) => x?.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n');
}

/** Én Claude Code-samtale (.jsonl) → { ext, title, cwd, messages }. Returnerer null, hvis der ikke er nogen samtale. */
export function parseClaudeCodeFile(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const messages = [];
  let title = null, cwd = null, sessionId = null;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'custom-title' && o.customTitle) title = String(o.customTitle);
    if (o.type !== 'user' && o.type !== 'assistant') continue;
    if (o.isSidechain || o.isMeta || o.isCompactSummary) continue;
    sessionId ??= o.sessionId;
    cwd = o.cwd || cwd;
    const content = o.message?.content;
    // Brugerbeskeder, der kun er værktøjsresultater, er ikke noget, brugeren har skrevet.
    if (o.type === 'user' && Array.isArray(content) && !content.some((x) => x?.type === 'text')) continue;
    const text = cleanText(textOf(content));
    const at = Date.parse(o.timestamp);
    if (!text || !Number.isFinite(at)) continue;
    const role = o.type === 'user' ? 'user' : 'assistant';
    const last = messages[messages.length - 1];
    // Et svar fra AI'en ligger ofte i flere linjer (tekst, værktøj, tekst): saml dem til én besked.
    if (last && last.role === role && role === 'assistant') { last.text += '\n' + text; continue; }
    messages.push({ role, text, at });
  }
  if (!messages.some((m) => m.role === 'user')) return null;
  return { ext: sessionId || path.basename(file, '.jsonl'), title, cwd, project: cwd ? path.basename(cwd) : null, messages };
}

export function claudeCodeDirs(env = process.env, home = os.homedir()) {
  const dirs = new Set();
  if (env.CLAUDE_CONFIG_DIR) dirs.add(path.join(env.CLAUDE_CONFIG_DIR, 'projects'));
  dirs.add(path.join(home, '.claude', 'projects'));
  return [...dirs].filter((d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
}

/** Alle Claude Code-samtalefiler med størrelse og ændringstid. */
export function listClaudeCodeFiles(dirs) {
  const out = [];
  for (const d of dirs) {
    let projects = [];
    try { projects = fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { continue; }
    for (const p of projects) {
      let files = [];
      try { files = fs.readdirSync(path.join(d, p.name)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
      for (const f of files) {
        const full = path.join(d, p.name, f);
        try { const st = fs.statSync(full); out.push({ file: full, size: st.size, mtime: st.mtimeMs }); } catch { /* slettet imens */ }
      }
    }
  }
  return out;
}

// yromems egne AI-test (aitest/run.mjs) kører Claude Code i en midlertidig mappe; dem skal arkivet ikke have.
const isTestRun = (c) => /\/aitest\/(?:.+\/)?cwd$/.test(c.cwd ?? '');

/**
 * Lægger nye og ændrede Claude Code-samtaler i arkivet. Husker filernes størrelse og tid, så uændrede filer ikke
 * læses igen. Returnerer { added, updated, files }.
 */
export function syncClaudeCode(archive, { dirs = claudeCodeDirs(), budgetMs = 20000 } = {}) {
  const start = Date.now();
  let seen = {};
  try { seen = JSON.parse(archive.store.meta('archive_cc_files') || '{}'); } catch { /* */ }
  const files = listClaudeCodeFiles(dirs).sort((a, b) => b.mtime - a.mtime);
  let added = 0, updated = 0, pending = 0;
  const next = {};
  for (const f of files) {
    const sig = `${f.size}:${Math.round(f.mtime)}`;
    if (seen[f.file] === sig) { next[f.file] = sig; continue; }
    if (Date.now() - start > budgetMs) { pending++; if (seen[f.file]) next[f.file] = seen[f.file]; continue; }
    // En samtale, der skrives i lige nu, tages med igen næste gang (filen ændrer størrelse).
    const c = parseClaudeCodeFile(f.file);
    if (c && !isTestRun(c)) {
      const r = archive.put({ source: 'claude-code', ext: c.ext, title: c.title, app: 'Claude Code', project: c.project, cwd: c.cwd, messages: c.messages });
      if (r.status === 'new') added++;
      if (r.status === 'updated') updated++;
    }
    next[f.file] = sig;
  }
  archive.store.meta('archive_cc_files', JSON.stringify(next));
  return { added, updated, files: files.length, pending };
}

// ---------- eksporter (hele samtaler, begge parter) ----------

const ms = (v) => (typeof v === 'number' ? v * 1000 : Date.parse(v));

/** ChatGPT conversations.json → samtaler. Følger den aktive gren (current_node) baglæns, så omskrevne svar ikke kommer med to gange. */
export function chatgptConversations(arr) {
  return arr.map((c) => {
    const map = c.mapping ?? {};
    const chain = [];
    let node = c.current_node && map[c.current_node] ? c.current_node : null;
    if (node) { for (let guard = 0; node && guard < 100000; guard++) { chain.push(map[node]); node = map[node]?.parent; } chain.reverse(); }
    const nodes = chain.length ? chain : Object.values(map).sort((a, b) => (a?.message?.create_time ?? 0) - (b?.message?.create_time ?? 0));
    const base = ms(c.create_time);
    const messages = nodes.map((n) => n?.message).filter((m) => m && (m.author?.role === 'user' || m.author?.role === 'assistant'))
      .filter((m) => m.metadata?.is_visually_hidden_from_conversation !== true)
      .map((m) => ({ role: m.author.role, at: Number.isFinite(ms(m.create_time)) ? ms(m.create_time) : base,
        text: cleanText((m.content?.parts ?? []).filter((x) => typeof x === 'string').join('\n')) }))
      .filter((m) => m.text && Number.isFinite(m.at));
    return { ext: c.conversation_id || c.id || `${c.title}|${c.create_time}`, title: c.title, messages };
  }).filter((c) => c.messages.some((m) => m.role === 'user'));
}

/** Claude conversations.json → samtaler. */
export function claudeConversations(arr) {
  return arr.map((c) => {
    const base = ms(c.created_at);
    const messages = (c.chat_messages ?? []).map((m) => ({
      role: m.sender === 'human' ? 'user' : 'assistant',
      at: Number.isFinite(ms(m.created_at)) ? ms(m.created_at) : base,
      text: cleanText(m.text || (m.content ?? []).filter((x) => x?.type === 'text').map((x) => x.text ?? '').join('\n')),
    })).filter((m) => m.text && Number.isFinite(m.at));
    return { ext: c.uuid || `${c.name}|${c.created_at}`, title: c.name, messages };
  }).filter((c) => c.messages.some((m) => m.role === 'user'));
}

/** Genkender en eksport (allerede parset JSON) og returnerer { source, app, conversations } eller null. */
export function exportConversations(json) {
  if (!Array.isArray(json) || !json.length) return null;
  if (json[0]?.mapping) return { source: 'chatgpt-export', app: 'ChatGPT', conversations: chatgptConversations(json) };
  if (json[0]?.chat_messages) return { source: 'claude-export', app: 'Claude', conversations: claudeConversations(json) };
  return null;
}
