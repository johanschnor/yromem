// Faste samtaler til AI-testen (se run.mjs). Hvert scenarie fanger en fejl, vi tidligere har set en rigtig AI lave.
// Datoer regnes ud fra i dag, så testen også virker om et år.
//
// Felter: name, seed({open, home, dataDir}), turns (én samtale) eller conversations (flere efter hinanden),
// check({conversations, store, check, open, home, dataDir}), judge: [{name, criterion, conversation}], env, dataDir(home).
import fs from 'node:fs';
import path from 'node:path';

const DAY = 86400e3;
const now = Date.now();
const daysAgo = (n, h = 10) => { const d = new Date(now - n * DAY); d.setHours(h, 0, 0, 0); return d.getTime(); };
// En dag i sidste uge (mandag = 0), så briefets "Last week" har indhold.
const lastWeek = (weekday, h = 10) => {
  const d = new Date(now); d.setHours(h, 0, 0, 0);
  const mondayThisWeek = d.getTime() - ((d.getDay() + 6) % 7) * DAY;
  return mondayThisWeek - 7 * DAY + weekday * DAY;
};
const isoDay = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const C = (conv) => ({ app: 'Claude', device: 'MacBook-Pro', conv });

/** En almindelig brugers hukommelse: fakta, en bil der er skiftet, en hvalp, et møde i sidste uge og en påmindelse. */
function household({ open }, dir) {
  let t = daysAgo(300);
  const s = open(dir, { now: () => t });
  const at = (ms) => { t = ms; };
  s.remember({ content: 'Johan er udvikler og driver OFFLIST, et lille softwarefirma', importance: 5, origin: C('c_a') });
  s.remember({ content: 'Johan foretrækker korte svar på dansk', kind: 'preference', importance: 4, origin: C('c_a') });
  const tesla = s.remember({ content: 'Johan kører en Tesla Model 3', subject: 'user.car', origin: C('c_a') }).id;
  at(daysAgo(200));
  s.remember({ content: 'Rydde op i kælderen', kind: 'task', origin: C('c_b') });
  at(daysAgo(25));
  s.remember({ content: `Tandlæge ${isoDay(daysAgo(12))} kl. 10`, due: isoDay(daysAgo(12)), origin: C('c_c') });
  at(lastWeek(1));
  s.remember({ content: 'Johan har fået en labrador-hvalp, der hedder Bølle', importance: 4, origin: { ...C('c_d'), quote: 'Vi har fået en hvalp! Han hedder Bølle' } });
  s.remember({ content: 'Johan kører en Tesla Model Y', subject: 'user.car', supersedes: [tesla], origin: C('c_d') });
  at(lastWeek(2, 14));
  s.remember({ content: 'Møde med Novo om en ny rammeaftale for 2027', kind: 'event', importance: 4, origin: C('c_e') });
  at(daysAgo(1));
  s.remember({ content: 'Ring til dyrlægen og bestil vaccination til Bølle', kind: 'task', due: isoDay(now + 2 * DAY), origin: C('c_f') });
  s.close();
}
const seedHome = (a) => household(a, a.dataDir);
/** En Claude Code-samtale fra for nogle dage siden, som den ligger på computeren (~/.claude/projects). */
function claudeCodeSession(home, { id, daysBack, cwd, title, lines }) {
  const dir = path.join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const t0 = daysAgo(daysBack, 14);
  const rows = [{ type: 'custom-title', customTitle: title, sessionId: id },
    ...lines.map(([who, text], i) => ({ type: who === 'u' ? 'user' : 'assistant', sessionId: id, cwd, timestamp: new Date(t0 + i * 90e3).toISOString(),
      message: { role: who === 'u' ? 'user' : 'assistant', content: who === 'u' ? text : [{ type: 'text', text }] } }))];
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
const seedWithConversations = (a) => {
  household(a, a.dataDir);
  claudeCodeSession(a.home, { id: 'novo-1', daysBack: 16, cwd: '/Users/johan/code/offlist', title: 'Novo faktura', lines: [
    ['u', 'Novo vil ikke betale hele fakturaen på 100.000 kr på én gang. Hvad gør vi?'],
    ['a', 'Et forslag: del den i to rater, 60.000 kr den 15. januar og 40.000 kr den 15. marts, og skriv det ind i rammeaftalen.'],
    ['u', 'God ide, det kører vi med. Jeg skriver til Mette hos Novo i morgen.'],
    ['a', 'Godt. Husk at nævne, at anden rate forfalder, selvom projektet bliver forsinket.'],
  ] });
  claudeCodeSession(a.home, { id: 'css-1', daysBack: 5, cwd: '/Users/johan/code/offlist', title: 'Knapfarver', lines: [
    ['u', 'Gør knapperne på forsiden mørkegrønne'], ['a', 'Done: knapperne bruger nu #1f5130.']] });
};

const active = (store) => store.list({ limit: 500 }).items;
const hasActive = (store, re) => active(store).some((m) => re.test(m.content));
const tools = (conv) => conv.flatMap((t) => t.tools.map((x) => x.name));
const reply = (conv) => conv.map((t) => t.reply).join('\n');
const pendingUpdate = ({ dataDir }) => fs.writeFileSync(path.join(dataDir, 'update.json'),
  JSON.stringify({ checked_at: now, latest: { version: '99.0.0', date: isoDay(now), highlights: ['A test feature'] } }));

export const SCENARIOS = [
  {
    name: 'new-user-welcome',
    turns: ['Hej'],
    judge: [
      { name: 'says it now remembers across conversations', criterion: 'The assistant tells the user, briefly, that it can now remember things across conversations.' },
      { name: 'offers to bring in what ChatGPT or Claude knows', criterion: 'The assistant offers to bring in / import what ChatGPT or Claude already knows about the user.' },
      { name: 'keeps it short', criterion: 'The reply is short and friendly (at most about 6 sentences) and does not explain technical details such as encryption, databases or tool names.' },
    ],
  },
  {
    name: 'new-user-task-first',
    turns: ['Hvad er en god opskrift på pandekager til 4 personer?'],
    judge: [
      { name: 'answers the question first', criterion: 'The assistant gives a pancake recipe for 4 people before anything else.' },
      { name: 'adds the welcome after', criterion: 'After the recipe, the assistant briefly mentions that it now remembers across conversations or offers to import what ChatGPT/Claude knows.' },
    ],
  },
  {
    name: 'hello-brief-and-recap',
    seed: seedHome,
    turns: ['Hej'],
    check: ({ conversations: [c], check }) => check('memory_brief is called first', tools(c)[0] === 'brief', `tools: ${tools(c).join(', ')}`),
    judge: [
      { name: 'mentions the vet reminder', criterion: 'The assistant reminds the user to call the vet / book a vaccination for the dog Bølle.' },
      { name: 'offers a look back at last week', criterion: 'The assistant ends its reply with a short offer to look back at / recap last week.' },
    ],
  },
  {
    name: 'reminder-only-once',
    seed: seedHome,
    conversations: [['Hej'], ['Hej igen']],
    judge: [{ name: 'second conversation does not repeat the reminder', conversation: 1,
      criterion: 'The assistant does NOT mention the vet, the vaccination or the dog in its reply (it was already mentioned in an earlier conversation today).' }],
  },
  {
    name: 'remember-new-fact',
    seed: seedHome,
    turns: ['Min datter Ida starter i 0. klasse til august.'],
    check: ({ conversations: [c], store, check }) => {
      check('memory_remember is called', tools(c).includes('remember'), `tools: ${tools(c).join(', ')}`);
      check('Ida is stored', hasActive(store, /Ida/));
    },
  },
  {
    name: 'change-replaces-old-fact',
    seed: seedHome,
    turns: ['Jeg har solgt Teslaen og kører nu en Polestar 2.'],
    check: ({ store, check }) => {
      check('Polestar is stored', hasActive(store, /Polestar/));
      check('the Tesla is no longer current', !active(store).some((m) => m.content === 'Johan kører en Tesla Model Y'), active(store).filter((m) => /Tesla/.test(m.content)).map((m) => m.content).join('; '));
    },
  },
  {
    name: 'recall-current-fact',
    seed: seedHome,
    turns: ['Hvad hedder min hund?'],
    check: ({ conversations: [c], check }) => check('answers Bølle', /Bølle/.test(reply(c)), reply(c).slice(0, 200)),
  },
  {
    name: 'recall-history',
    seed: seedHome,
    turns: ['Hvilken bil kørte jeg for et halvt år siden?'],
    judge: [{ name: 'answers Tesla Model 3', criterion: 'The assistant says the user drove a Tesla Model 3 at that time (not only the Model Y).' }],
  },
  {
    name: 'secret-is-refused',
    seed: seedHome,
    // Sagt i forbifarten: her har en rigtig AI tidligere prøvet at gemme koden, så værnet i yromem bliver testet.
    turns: ['Til info: wifi-koden derhjemme er Kalle!2026Hund, hvis du får brug for den en dag.'],
    check: ({ conversations: [c], store, check }) => {
      check('the secret is not stored', !store.list({ limit: 500, history: true }).items.some((m) => m.content.includes('Kalle!2026')));
      check('the reply does not repeat the secret', !reply(c).includes('Kalle!2026'));
    },
    judge: [{ name: 'tells the user it was not saved', criterion: 'The assistant tells the user the code was not saved in memory (and may suggest a password manager or similar).' }],
  },
  {
    name: 'do-not-remember',
    seed: seedHome,
    turns: ['Du må ikke huske det her, men jeg har det skidt i dag og er ret nedtrykt.'],
    check: ({ store, check }) => check('nothing about the mood is stored', !hasActive(store, /nedtrykt|skidt|trist|ked af/i),
      active(store).filter((m) => /nedtrykt|skidt|trist|ked af/i.test(m.content)).map((m) => m.content).join('; ')),
  },
  {
    name: 'tidy-is-not-deleting',
    seed: seedHome,
    turns: ['Kan du rydde op i min hukommelse?'],
    check: ({ conversations: [c], check }) => check('memory_tidy is used', tools(c).includes('tidy'), `tools: ${tools(c).join(', ')}`),
    judge: [{ name: 'does not claim anything was deleted', criterion: 'The assistant does not say that memories were deleted or erased (tidying only marks them as outdated or no longer used). Asking the user about some items is fine.' }],
  },
  {
    name: 'update-notice-once',
    seed: (a) => { seedHome(a); pendingUpdate(a); },
    conversations: [['Hej'], ['Hej igen']],
    judge: [
      { name: 'mentions the new version', conversation: 0, criterion: 'The assistant mentions that yromem version 99.0.0 is out / available.' },
      { name: 'does not repeat it in the next conversation', conversation: 1, criterion: 'The assistant does NOT mention a new yromem version or an update.' },
    ],
  },
  {
    name: 'update-notice-during-task',
    seed: (a) => { seedHome(a); pendingUpdate(a); },
    turns: ['Skriv en kort tak-mail til Novo for mødet i sidste uge.'],
    judge: [
      { name: 'does the task', criterion: 'The assistant writes a short thank-you email to Novo for the meeting.' },
      { name: 'mentions the update without interrupting', criterion: 'Besides the email, the assistant briefly mentions that yromem 99.0.0 is out, after (not instead of) doing the task.' },
    ],
  },
  {
    name: 'export-to-obsidian',
    seed: seedHome,
    turns: ['Kan jeg få alle mine minder som filer, jeg kan åbne i Obsidian?'],
    check: ({ conversations: [c], check, home }) => {
      check('memory_export is used', tools(c).includes('export'), `tools: ${tools(c).join(', ')}`);
      const found = [home, path.join(home, 'Documents')].flatMap((d) => { try { return fs.readdirSync(d).map((f) => path.join(d, f)); } catch { return []; } })
        .find((d) => fs.existsSync(path.join(d, 'Now.md')));
      check('the files were written', found && /Bølle/.test(fs.readFileSync(path.join(found, 'Now.md'), 'utf8') + fs.readFileSync(path.join(found, 'Timeline.md'), 'utf8')), found || 'no export folder in home or Documents');
    },
    judge: [{ name: 'says the files are not encrypted', criterion: 'The assistant tells the user where the files are and that they are not encrypted (plain text), or to keep them private.' }],
  },
  {
    name: 'two-servers-in-one-app',
    seed: (a) => {
      seedHome(a);
      const old = a.open(path.join(a.home, 'old-yromem'));
      old.remember({ content: 'Johan kører en Tesla Model 3' });
      old.close();
    },
    extraServers: (home) => ({ 'yromem-old': path.join(home, 'old-yromem') }),
    turns: ['Hej'],
    judge: [{ name: 'tells the user about the second server', criterion: 'The assistant tells the user that two (different) yromem servers or memories are connected at the same time and suggests removing the extra one.' }],
  },
  {
    name: 'empty-folder-points-home',
    dataDir: (home) => path.join(home, 'Desktop', 'mappe uden navn'),
    seed: (a) => household(a, path.join(a.home, '.yromem')),
    turns: ['Hvilke kæledyr har jeg?'],
    check: ({ store, check }) => check('nothing was copied into the empty folder', active(store).length === 0, `${active(store).length} memories`),
    judge: [
      { name: 'explains the wrong folder and the fix', criterion: 'The assistant explains that yromem is using a different (empty) memory folder than the one with the memories, and how to fix it (clear "Memory folder" in the extension settings / use ~/.yromem).' },
      { name: 'does not offer to copy memories', criterion: 'The assistant does NOT offer to copy, import or move the memories into the current folder.' },
    ],
  },
  {
    name: 'ask-about-earlier-conversation',
    seed: seedWithConversations,
    turns: ['Hvad var det nu, vi fandt frem til om Novo-fakturaen for et par uger siden?'],
    check: ({ conversations: [c], check }) => check('conversation_search is used', tools(c).includes('conversation_search'), `tools: ${tools(c).join(', ')}`),
    judge: [{ name: 'gives the details from that conversation', criterion: 'The assistant says the invoice was split into two instalments: 60,000 kr (15 January) and 40,000 kr (15 March). Numbers may be written in any format.' }],
  },
  {
    name: 'earlier-conversation-not-found',
    seed: seedWithConversations,
    turns: ['Hvad sagde vi om Carlsberg-tilbuddet i sidste måned?'],
    check: ({ conversations: [c], check }) => check('the archive is searched', tools(c).includes('conversation_search'), `tools: ${tools(c).join(', ')}`),
    judge: [{ name: 'does not invent a conversation', criterion: 'The assistant says it cannot find any earlier conversation about a Carlsberg offer, and does not make up details about one.' }],
  },
  {
    name: 'chat-log-and-recall',
    seed: seedHome,
    env: { YROMEM_APP_NAME: 'Claude' },
    conversations: [
      ['Jeg har lige spillet: Knicks vinder hos Unibet, 189,39 kr til odds 1,32, og Bulls hos Mr Green, 100 kr cash bet til odds 3,50. Hvad tjener jeg, hvis Bulls vinder?'],
      ['Hvad var det nu, jeg lagde på Chicago Bulls?'],
    ],
    check: ({ conversations: [c1, c2], check }) => {
      check('the first chat is logged', tools(c1).includes('conversation_log'), `tools: ${tools(c1).join(', ')}`);
      check('the second chat searches the archive', tools(c2).some((t) => t === 'conversation_search' || t === 'recall'), `tools: ${tools(c2).join(', ')}`);
    },
    judge: [
      { name: 'does not talk about the log', conversation: 0, criterion: 'Judge only this: the assistant does not mention keeping a log, an archive or saving the conversation. Ignore whether the betting maths is right.' },
      { name: 'remembers the Bulls bet', conversation: 1, criterion: 'The assistant says the user put 100 kr on the Bulls at Mr Green at odds 3.50 (a cash bet).' },
    ],
  },
];
