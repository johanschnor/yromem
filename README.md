# yromem — one memory across all your chats

**Free and open source (MIT).** [Download yromem.mcpb](https://github.com/johanschnor/yromem/releases/latest/download/yromem.mcpb) · *Dansk version længere nede.*

[![yromem MCP server](https://mcprush.com/badge/yromem-mcp/card.svg)](https://mcprush.com/to/yromem-mcp?ref=badge)

[![yromem MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/johanschnor/yromem/badges/card.svg)](https://glama.ai/mcp/servers/johanschnor/yromem)

**One memory across all your chats.** yromem remembers what you have talked about with your AI and uses it in every new chat, so you can ask "what did we decide about the Novo invoice?" weeks later, in another chat or another app.

- **Claude Code**: also the Code tab in Claude Desktop: every conversation, in full, automatically.
- **Claude chats in the desktop app**: facts about you, plus a running log of what came up: amounts, decisions, results.
- **Claude on the web and phone, and ChatGPT**: import your data export, and every old chat becomes searchable in full.
- **Codex and Cursor**: share the same memory.

Kept in a local folder on your computer, and if you like synced between your computers through your own cloud storage (iCloud Drive, Dropbox, OneDrive). Always encrypted (AES-256-GCM) and compressed (Brotli): no server, not even ours, can read it.

Nothing is ever overwritten: when something changes, the old version is closed with a date, so your AI knows both what is
true now and what was true before. At the start of every chat it reads a short brief (today's date, what is true now,
what happened recently) and saves what matters as you talk.

## Install (Claude Desktop, 1 minute)

1. Make sure Node.js 22.13 or newer is installed: run `node -v` in a terminal. If not, install the LTS from https://nodejs.org.
2. [Download **`yromem.mcpb`**](https://github.com/johanschnor/yromem/releases/latest/download/yromem.mcpb) and double-click it (or in Claude Desktop: *Settings → Extensions → Install extension…* and pick the file).
3. Leave the memory folder empty to use `~/.yromem`. Click **Install**.
4. Start a new conversation. Ask Claude *"What do you remember about me?"* to check it works.

Turn the extension on or off in Claude's connector menu. When it is off, nothing is read or written.

## Codex, Cursor and other AI apps

yromem is a standard MCP server, so the same memory works in OpenAI Codex and Cursor too. On one computer, every AI app uses the same memory folder (`~/.yromem`) and key, so what you tell Claude, Codex knows, and the other way round. Team memory works across apps: one teammate can use Claude, another Codex.

1. [Download `yromem.mcpb`](https://github.com/johanschnor/yromem/releases/latest/download/yromem.mcpb) (it is a zip file) and unpack it to `~/.yromem/app`:

   ```bash
   mkdir -p ~/.yromem/app && tar -xf ~/Downloads/yromem.mcpb -C ~/.yromem/app
   ```

   Windows (PowerShell): `mkdir $HOME\.yromem\app; tar -xf $HOME\Downloads\yromem.mcpb -C $HOME\.yromem\app`
2. Connect it:

   ```bash
   node ~/.yromem/app/src/cli.js setup codex
   node ~/.yromem/app/src/cli.js setup cursor
   ```

   Options: `--sync <folder>` (your own computers), `--team <folder> --name <your name>` (team memory), `--project <folder>` (Cursor rule for one project), `--remove`, `--dry-run`. `setup status` shows what is connected.
3. Restart the app.

What setup changes, and nothing else (the first time a file is changed, the original is kept as `<file>.before-yromem`):

| App | MCP server | Memory rules |
|---|---|---|
| Codex | a marked `yromem` block in `~/.codex/config.toml` | a marked block in `~/.codex/AGENTS.md` |
| Cursor | `yromem` in `~/.cursor/mcp.json` | Cursor keeps global rules in the app: paste `~/.yromem/cursor-rule.md` into *Settings → Rules → User Rules*, or use `--project` |

The memory rules tell the AI to read the brief at the start and to save what matters, the same way Claude does. Other MCP apps (Claude Code, VS Code, Gemini CLI …) work with a manual entry: command `node`, arguments `~/.yromem/app/src/server.js`, and the environment variables below. For Claude Code:

```bash
claude mcp add --scope user yromem -- node ~/.yromem/app/src/server.js
```

To update, unpack the new version to the same folder. Run setup again after changing your Node.js installation.

## Project memory (coding apps)

In Codex, Cursor and Claude Code, yromem keeps a memory per code project: setup and commands, conventions, architecture decisions and why, known pitfalls, who owns what. When you work in a repository, the brief starts with what is remembered about that project, and the rest of your memory stays as it is. Memories from other projects stay out of the brief.

- **How it finds the project:** the folder the AI passes to `memory_brief`, else the app's workspace folders (MCP roots), else the folder yromem was started in if it is a git repository. Claude Desktop has none of these, so there it works as before.
- **Same project everywhere:** a project is identified by its git remote (`github.com/anna/shop`), so it is the same project on all your computers and for teammates, wherever the folder is. Without a remote, the folder name is used.
- **Storing:** the AI stores codebase facts with `project: "current"`. Facts about you are stored without project.
- **Team:** project memories in team memory are shared with everyone working on the same repository.
- **Search:** `memory_recall` ranks the current project first; `project` limits it to one project. `memory_timeline` takes `project` too.

The project id is stored encrypted like everything else, and searched through the blind index.

## Search that understands meaning

`memory_recall` finds memories by meaning as well as by words: *"which pets do I have"* finds
"Johan has a dog called Bølle", and *"what food should I avoid"* finds an allergy, in Danish, English and
about 50 other languages. Names, numbers and ids are still matched by words, and the two are combined.

- **Local.** A small language model (paraphrase-multilingual-MiniLM-L12-v2, Apache 2.0) runs on your own
  computer. yromem downloads it once from Hugging Face (about 118 MB) the first time it starts, into
  `~/.yromem/models`. No memory or search text is ever sent anywhere; until the download is done, search uses words only.
- **Encrypted.** The meaning vectors are encrypted like the memories (AES-256-GCM), because they reveal what a
  memory is about. They are made again on each computer, so sync and team memory send nothing extra.
- **Every computer.** On Macs with an M-series chip and 64-bit Windows PCs the language model runs on a fast native
  runtime. On Intel Macs, Linux and Windows on ARM (new in 1.12) it runs on a WebAssembly version of the same runtime:
  about 10 ms per search instead of 2, with the same results. The WebAssembly version also takes over if the fast one
  cannot start, for example on a Windows PC without the Visual C++ runtime.
- **Turn it off** with `YROMEM_SEMANTIC=off`. `memory_status` shows whether it is on and how many memories are indexed.

## Your week, summed up

In the first conversation of a new week, the brief carries a short note on last week, and your AI can offer a
2–3 sentence recap: what is new, what changed, tasks done, what happened and what is coming up. Ask any time for
*"what happened this week?"* or *"sum up November"* (`memory_recap`). On the overview page, **Timeline → This week: recap**
shows the same.

## Ask about earlier conversations

yromem keeps an encrypted, compressed copy of your **Claude Code conversations** on this computer (also the Code tab in
Claude Desktop), read automatically, and of the **Claude or ChatGPT chats** in a data export you import. Ask
*"what did we find out about the Novo invoice?"* and your AI searches them by words and meaning (`conversation_search`,
`conversation_read`). Passwords, keys and card numbers are hidden before anything is stored. In ordinary Claude chats (app,
web or phone), which are not saved on your computer, the AI keeps a short log as you go: amounts, decisions, results
(`conversation_log`). Export your Claude data to get those chats in full. Turn it off with **Keep full conversations** in the
extension settings; `conversation_forget` removes a single conversation.

## Secrets are never stored

yromem refuses to store anything that looks like a password, PIN code, API key or token, private key, card number,
CPR number or bank account number (IBAN), even if the AI tries. The AI is told it was not saved, without the secret
being repeated, and can offer to remember *where* it is kept instead (*"the Wi-Fi password is in 1Password"*). An
import skips such lines and says how many.

Memories stored before 1.12 are checked once a day. If one contains a secret, it is hidden in the brief and your AI
asks whether to erase it for good (`memory_purge`). The check looks for patterns (card numbers must pass the checksum,
CPR numbers must be a real date), so it can miss an unusual password; a password manager is still the place for them.

## Take your memories with you

Ask your AI to export your memories, or run `yromem export-md [folder]`. yromem writes plain Markdown files: what is
true now, a timeline by month, the history, and one note per person or thing, linked so the folder opens as an
Obsidian vault. The files are a readable copy and are not encrypted, so keep them private.

## Setup check

If yromem starts with an empty memory folder while your memories are in `~/.yromem` (for example because a folder was
picked in "Memory folder" when installing), your AI tells you and explains how to point yromem back: leave
"Memory folder" empty. It also notices when two different yromem servers run in the same app at once, so you don't see
two separate memories. Only the number of memories in the other folder is read, never their content.

## New versions

Once a day yromem reads a small public file with the newest version number (`latest.json` in the public GitHub repo).
Nothing about you or your memory is sent; GitHub only sees an IP address, as with any download. When a new version is
out, your AI mentions it once in a short line, and again after a week if you have not updated. To update, download
[the newest yromem.mcpb](https://github.com/johanschnor/yromem/releases/latest/download/yromem.mcpb) and double-click it;
Claude Desktop keeps your settings and memories. `memory_status` shows whether you are up to date. Turn the check off
with `YROMEM_UPDATE_CHECK=off`.

## Keep a backup of the key

Your memory is encrypted with a key that lives in the macOS Keychain (or a file). Without it, nobody can read the memory,
including you. Ask your AI to *"back up my memory key to my USB stick"* (`memory_key_backup`) or run
`node ~/.yromem/app/src/cli.js key backup /Volumes/USB`:

- yromem writes `yromem-key-backup.txt` to the folder you choose and keeps it up to date every time it starts.
  The key is never shown in the chat.
- If the key is ever missing (for example after reinstalling macOS and restoring `~/.yromem` from Time Machine), yromem
  restores it from that file by itself. You can also run `node ~/.yromem/app/src/cli.js key restore <file>`.
- It refuses the sync folder and yromem's own folder: the key must not lie next to the encrypted memories.
- If you use several computers with sync, the other computers also hold the key.

## Where a memory comes from

Ask *"how do you know that?"* and get a real answer. For every new memory yromem records:

- **the app and computer**: Claude, Claude Code, Codex or Cursor, and which of your computers;
- **your own words**: a short, exact quote of what you said, when the memory is based on it;
- **the conversation**: what else was stored in the same conversation, and its summary;
- **its history**: earlier versions, whether it came by sync from another computer, and whether it was later
  replaced, ended or summarised.

The AI shows this with `memory_get`. On the overview page, every memory has a **Where from?** button and shows
"via Claude on MacBook-Pro". Edits and imports made on the page are marked as coming from the page. Like everything
else, it is encrypted and stays on your computer. Memories stored before 1.10 only show when they were recorded.

## Memory that tidies itself

Old memories should not crowd out what matters now. yromem keeps the memory current without ever deleting anything:

- **By itself:** an appointment or other fact with a date (not tasks or yearly dates) is ended once its day is over.
  The brief says what was tidied, and it stays in the timeline.
- **Suggestions:** every few days the brief lists a few memories that look outdated or no longer relevant, each with a
  reason: near-duplicates said in other words (found by meaning search), tasks long overdue or open for months with no
  date, statements tied to a time like "currently" or "this week" that were written long ago, dates that have passed,
  and unimportant facts that have never been used. The AI decides the obvious ones and asks you, in one short line, about the rest.
- **Your call:** on the overview page, **Tidy up** lists the same suggestions with *Outdated*, *Merge* and *Still relevant*.
  "Still relevant" means it is not suggested again for six months. The AI uses `memory_tidy`.

Anything marked outdated is ended, not deleted: it is still in the timeline and in "what was true back then".

## Import from ChatGPT, Claude or Notion

Make yromem useful from day one by bringing in what you already have:

- **ChatGPT's saved memories** (or Claude's or Gemini's): open the overview page, go to **Import**, paste the list,
  untick what you do not want, and import. In ChatGPT the list is under Settings → Personalization → Memory → Manage.
- **A full export:** ChatGPT or Claude data export (`.zip` or `conversations.json`), a Notion export
  (Markdown & CSV `.zip`, or the unzipped folder), or any `.txt`, `.md` or `.json` list. Ask your AI:
  *"Import my ChatGPT export from Downloads into yromem"*. It reads the file on your computer portion by portion, uses only
  your own messages from chats, and stores what is worth remembering as clear, standalone memories with dates.
- **Undo:** every import has its own id. Ask the AI to undo it, or click *Undo this import* on the page; the memories
  are marked as wrong but stay in the history.

Imported memories are tagged `imported` and say where they came from. Nothing is uploaded anywhere: the file is read on your own computer.

## Reminders

Tell your AI about a deadline, an appointment or a birthday, and yromem reminds you. The brief at the start of each
conversation begins with a **Reminders** section:

```
## Reminders (today is Fri 11 Dec)
- OVERDUE by 2 days (was due Wed 9 Dec): task: Call the accountant about the annual report
- today (Fri 11 Dec): event: Meeting with the bank at 15:00
- tomorrow (Sat 12 Dec): fact: Ida's birthday (7 years) · every year
- in 3 days (Mon 14 Dec): task: Send invoice 1042 to Novo
- open for 6 weeks: task: Clear out the basement (still relevant?)
```

- **Dates** show from 14 days before; overdue tasks stay until they are done.
- **Every year:** birthdays and anniversaries come back each year, with the number of years.
- **Old tasks** without a date that have been open for more than 3 weeks are brought up, so they get done or closed.
- The AI mentions the relevant ones when it fits, and closes a task when you say it is done. Team memory has its own reminders.
- On the overview page you can set, change or remove a date on any memory.

## See and correct your memory

Ask your AI to *"show me my memory"* (tool `memory_view`), or run `node ~/.yromem/app/src/cli.js view`. A page opens
in your browser, served only by your own computer:

- **Search** by meaning or words, filter by kind, personal or team, and see old versions.
- **Edit** a memory: the change is saved as a new version, and the old text stays in the history.
- **No longer true** or **Was wrong**: the memory leaves the AI's current picture but stays in the timeline.
- **Erase** removes the text for good (for team memories, for the whole team).
- **Timeline** shows what started, changed and ended, month by month.

The page only answers on 127.0.0.1 with a secret address, loads nothing from the internet, and closes 2 hours after its last use.

## Back up your key — important

On first start yromem creates a 256-bit key. On macOS it is stored in your Keychain; on Windows and
Linux in `~/.yromem/master.key`. **If you lose the key, the memory cannot be read. Nobody can recover it.**

macOS:

```bash
security find-generic-password -s yromem -a master-key -w
```

Save the output in your password manager. To move to a new machine, copy `~/.yromem` and set the
same key (as the Keychain item above, or as the environment variable `YROMEM_KEY`).

## Use it on several computers (optional sync)

yromem can keep the same memory on several computers through a folder you already sync
(iCloud Drive, Dropbox, OneDrive, Syncthing). There is no yromem server. Each computer writes only
encrypted files to its own subfolder, so the cloud service sees nothing readable and never makes
conflict copies.

1. On both computers, pick the same synced folder (e.g. `yromem-sync` in iCloud Drive) as
   **Sync folder** in the extension settings.
2. On the computer that has your memory, ask Claude: *"Pair a new computer with yromem."* A local page
   opens with a QR code and a one-time code (valid 10 minutes).
3. On the new computer, ask Claude: *"Join my yromem memory."* A page opens. Scan the QR code with the
   camera, or type the 16-character code. Done.

The code is shown only in your browser and never passes through Claude. The sync folder holds the
key only encrypted with that code, and the file is deleted after use. Without Claude:
`node src/cli.js pair <folder>` on the first computer and `node src/cli.js join <code> <folder>` on the new one.

Changes sync when a conversation starts, after every change, and every 5 minutes. If two computers
change the same memory, both end up with the same result (the earliest close wins; erasing always wins).
`memory_status` shows the sync state.

## Team memory

With a shared Team folder, Claude gets a team memory next to the personal one.

- **Shared and private stay apart.** Client facts, decisions and project status go to the team; your own
  preferences and notes stay personal. Claude asks when it is unsure.
- **Every team memory shows who added it** ("by Maria"), and the timeline shows who changed what and when.
- **No server.** The team shares a folder (Dropbox, OneDrive, iCloud Drive). Only encrypted files go there,
  so neither the cloud service nor OFFLIST can read the team memory.
- **Invite with a QR code.** A teammate asks Claude to *"invite a new teammate"*; the new person asks Claude to
  *"join the team memory"* and scans the code.
- **When someone leaves:** ask Claude to *"rotate the team key"*, remove the person from the shared folder,
  and invite the remaining teammates again. The person who left cannot read anything new.

Settings: **Team folder** and **Your name in the team**. Team ids start with `t_`, personal ids with `m_`.

## How it works

| Layer | Choice |
|---|---|
| Storage | One local SQLite file (`~/.yromem/memory.db`) |
| Compression | Brotli per memory, only when it makes the memory smaller |
| Encryption | AES-256-GCM with a fresh IV per memory; timestamps are authenticated with the ciphertext |
| Search | Blind index: search words are stored only as keyed hashes (HMAC), never as plain text; meaning vectors from a local language model, encrypted |
| Time | Two axes: when it was true (`valid_from/valid_to`) and when it was recorded (`recorded_at/closed_at`) |
| Audit | Hash-chained ledger of every write; `memory_status` detects tampering |
| Capacity | Old events are condensed into digests; originals are archived, not deleted |

Only metadata is unencrypted: ids, type, timestamps, status, importance and sizes.

## Tools Claude gets

`memory_brief`, `memory_remember`, `memory_recall` (also "as of" a past date), `memory_timeline`,
`memory_get`, `memory_invalidate`, `memory_consolidate`, `memory_purge` (only when you ask to
forget something), `memory_pair` (connect another computer), `memory_team` (invite, join, rotate the team key), `memory_view` (open the overview page), `memory_import` (bring in ChatGPT, Claude or Notion exports), `memory_tidy` (clear out outdated memories), `conversation_search`, `conversation_read` and `conversation_forget` (earlier conversations) and `memory_status`.

## Command line

```bash
node src/cli.js setup codex  # connect Codex (or cursor); see above
node src/cli.js view        # open the overview page in the browser
node src/cli.js status      # integrity and size
node src/cli.js brief       # what Claude sees at the start of a conversation
node src/cli.js recall word # search, including history
node src/cli.js timeline 2026-11
node src/cli.js export backup.json   # DECRYPTED export, keep it safe
node src/cli.js sync <folder>        # sync now
node src/cli.js pair <folder>        # show a QR code to connect another computer
node src/cli.js join <code> <folder> # connect this (empty) computer
node src/cli.js key show             # print the master key
node src/cli.js key import <hex>     # use the key from your first computer (only on an empty memory)
```

Environment variables: `YROMEM_DIR` (default `~/.yromem`), `YROMEM_SEMANTIC=off`, `YROMEM_MODEL_DIR`, `YROMEM_KEY` (64 hex chars), `YROMEM_KEYSTORE=file`, `YROMEM_SYNC_DIR`, `YROMEM_TEAM_SYNC_DIR`, `YROMEM_MEMBER_NAME`, `YROMEM_TEAM_KEY`.

## Limitations

- Meaning search works best with a short question or phrase; single words are less reliable, and names and numbers rely on word search. On Windows (since 1.11) and on Intel Macs, Linux and Windows on ARM (since 1.12) it is less tested than on Apple Silicon; if it cannot start at all, word search is used. While you search, the language model runs in a helper process that uses about 700 MB of RAM (about 1.1 GB with the WebAssembly version); it closes after 3 minutes without use and starts again in about a second.
- Sync between your own computers needs the same key on each of them (set up with a QR code).
- Team memory: everyone in the team can read all team memories; there are no per-person permissions inside a team.
- A repository that is renamed or moved to a new remote address counts as a new project.
- Several AI apps on one computer share one memory safely; after joining a sync folder or team in one app, restart the others.
- The conversation archive stays on the computer where the conversations took place; memories sync between computers, the archive does not.
- Secret detection is pattern-based: it catches typical passwords, keys, card, CPR and account numbers, not every possible secret.

---

# yromem — hukommelse med tidslinje til Claude (dansk)

**Én hukommelse på tværs af alle dine chats.** yromem husker, hvad du har talt med din AI om, og bruger den
viden i hver ny chat: Claude Code fuldt ud, almindelige Claude-chats som en løbende log, og ChatGPT eller Claude på
nettet og telefonen via en dataeksport. Alt ligger i en lokal mappe eller synkroniseres gennem din egen sky-mappe
(iCloud Drive, Dropbox, OneDrive), altid **krypteret og komprimeret**. Intet overskrives: ændrer noget sig, lukkes den
gamle version, så tidslinjen holder.

**Installation:** Sørg for Node.js 22.13 eller nyere (`node -v`). Hent [`yromem.mcpb`](https://github.com/johanschnor/yromem/releases/latest/download/yromem.mcpb) (gratis, open source),
dobbeltklik på filen, klik *Installér*, og start en ny samtale. Spørg *"Hvad husker du om mig?"* for at teste.

**Tag backup af nøglen.** Uden den kan hukommelsen ikke læses, og ingen kan gendanne den. På macOS:
`security find-generic-password -s yromem -a master-key -w` — gem værdien i din password manager.

**Codex og Cursor:** Pak `.mcpb`-filen ud til `~/.yromem/app` (`mkdir -p ~/.yromem/app && tar -xf yromem.mcpb -C ~/.yromem/app`)
og kør `node ~/.yromem/app/src/cli.js setup codex` eller `… setup cursor`. Alle AI-programmer på computeren deler samme
hukommelse, og teamhukommelsen virker på tværs: én kan bruge Claude, en anden Codex.
I kodemapper husker yromem pr. projekt (git-repo): kommandoer, konventioner, beslutninger og faldgruber.

**Søgning efter betydning:** *"hvilke kæledyr har jeg"* finder "Johan har en hund der hedder Bølle". En lille sprogmodel
kører lokalt på din Mac (kræver M-chip); den hentes én gang (ca. 118 MB), og ingen tekst sendes nogen steder hen.

**Ugens opsummering:** Den første samtale i en ny uge kan begynde med et kort tilbageblik på sidste uge.

**Backup af nøglen:** Bed din AI om at *"tage backup af nøglen til mit USB-stik"*. Den holdes opdateret og gendannes af sig selv, hvis nøglen mangler.

**Hvor kommer det fra:** Spørg *"hvordan ved du det?"*: yromem viser program og computer, dine egne ord og samtalen,
hvor mindet blev gemt. På oversigtssiden har hvert minde en knap *Where from?*.

**Oprydning:** Aftaler med en dato afsluttes af sig selv, når dagen er gået. Briefet og fanen *Tidy up* på oversigtssiden
foreslår forældede minder (dubletter, gamle opgaver, "lige nu"-udsagn fra længe siden, ubrugte småting). Intet slettes.

**Import:** Hent det, ChatGPT, Claude eller Notion allerede ved. Indsæt ChatGPTs gemte minder under *Import* på oversigtssiden,
eller bed din AI om at *"importere min ChatGPT-eksport fra Overførsler"*. Hvert import kan fortrydes samlet.

**Påmindelser:** Fortæl din AI om en deadline, en aftale eller en fødselsdag, så nævner den det i god tid: "om 3 dage: Novo-fakturaen",
"i morgen: Idas fødselsdag (7 år)". Fødselsdage kommer igen hvert år, og opgaver, der har stået åbne længe, bliver taget op.

**Se og ret din hukommelse:** Bed din AI om at *"vise min hukommelse"*. Så åbner en side i browseren (kun på din egen computer),
hvor du kan søge, rette, markere noget som ikke længere sandt og slette, og se tidslinjen.

Se den engelske del for detaljer om teknik, værktøjer og kommandolinje.

---

Guide and help: https://johanschnor.github.io/yromem/ · Mail: contact.offlist@gmail.com · License: MIT (see `LICENSE.txt`). Contributions welcome.
