<img src="icon.png" alt="" width="72" height="72">

# yromem

**One memory across all your chats.** yromem remembers what you have talked about with your AI and uses it in every new chat, so you can ask "what did we decide about the Novo invoice?" weeks later, in another chat or another app.

- **Claude Code**: also the Code tab in Claude Desktop: every conversation, in full, automatically.
- **Claude chats in the desktop app**: facts about you, plus a running log of what came up: amounts, decisions, results.
- **Claude on the web and phone, and ChatGPT**: import your data export, and every old chat becomes searchable in full.
- **Codex and Cursor**: share the same memory.

Kept in a local folder on your computer, and if you like synced between your computers through your own cloud storage (iCloud Drive, Dropbox, OneDrive). Always encrypted (AES-256-GCM) and compressed (Brotli): no server, not even ours, can read it. When something changes, the old version is closed with a date instead of overwritten, so your AI knows both what is true now and what was true before.

**Price: €1, once.** No subscription. **[Buy yromem](https://buy.stripe.com/28E6oG0Cu3lb8AXf3bgjC08)** · [Product page](https://johanschnor.github.io/yromem/) · [Demo](https://johanschnor.github.io/yromem/demo/) · [Why a timeline](https://johanschnor.github.io/yromem/why/)

[![yromem MCP server](https://mcprush.com/badge/yromem-mcp/card.svg)](https://mcprush.com/to/yromem-mcp?ref=badge)

> This repository has no source code. yromem is closed source and sold as a `.mcpb` extension. Right after payment you get the file and a personal licence key, also by email.

## What it does

- **A brief at the start of every chat:** today's date, what is true now, open tasks and the last two weeks, kept to a fixed token budget.
- **Two clocks:** every memory records when it was true and when Claude learned it. Claude can answer "what is true now", "what was true in October" and "what did we believe in October".
- **Close, don't overwrite:** a change closes the old memory and points to the new one. Conflicts on the same topic are flagged.
- **Grows without filling the chat:** old events are condensed into monthly digests. The originals are archived and can be expanded.
- **Local and private:** one SQLite file. Each memory is Brotli-compressed and AES-256-GCM encrypted; the key lives in the macOS Keychain (or a local key file). Search words are stored only as keyed hashes (HMAC).
- **Tamper-evident:** every write goes into a hash-chained ledger.


## yromem Team

A shared, encrypted team memory next to everyone's personal one. Every team memory shows who added it,
new teammates join with a QR code, and the key is replaced when someone leaves. No server: only encrypted
files in a folder your team already shares (Dropbox, OneDrive, iCloud Drive).
**€5 once for the whole team:** https://buy.stripe.com/14AcN4dpg8FvbN95sBgjC09

## Tools

| Tool | What it does |
|---|---|
| `memory_brief` | Start-of-chat brief: date, current state, recent timeline |
| `memory_remember` | Store one memory; supersede outdated ones without losing history |
| `memory_recall` | Search memory, also "as of" a past date |
| `memory_timeline` | Chronological view of what happened and what changed |
| `memory_get` | Fetch full memories by id; expand digests |
| `memory_invalidate` | Mark a memory as ended or retracted |
| `memory_consolidate` | Condense old events into digests; originals stay archived |
| `memory_purge` | Permanently erase one memory on request |
| `memory_status` | Verify integrity, encryption and storage size |

## Requirements

- Claude Desktop, OpenAI Codex or Cursor, on Mac, Windows or Linux (other MCP apps work with a manual entry)
- Node.js 22.13 or newer

## Install

1. [Buy](https://buy.stripe.com/28E6oG0Cu3lb8AXf3bgjC08) and download `yromem-….mcpb`.
2. Double-click the file. Claude Desktop shows the extension.
3. Paste the licence key (starts with `OFL1.`) into **Licence key** and click **Install**.
4. Back up the encryption key once yromem has run. On Mac: `security find-generic-password -s yromem -a master-key -w`

Full guide: https://johanschnor.github.io/yromem/

### Ask about earlier conversations (since 1.16.0)

yromem keeps an encrypted, compressed copy of your Claude Code conversations on your computer, and of the Claude or
ChatGPT chats in a data export you import. Ask *"what did we find out about the Novo invoice?"* and the AI searches them
by words and meaning (`conversation_search`, `conversation_read`). In ordinary Claude chats, which are not saved on your computer,
the AI keeps a short log as you go (`conversation_log`, since 1.17.0). Passwords, keys and card numbers are hidden before
anything is stored. Turn it off with **Keep full conversations** in the extension settings.

### Welcome and Markdown export (since 1.15.0)

- In the first conversations, while the memory is almost empty, the AI says in two short lines that it now remembers across conversations and offers to bring in what ChatGPT or Claude already knows.
- `memory_export` (or `yromem export-md [folder]`) writes all memories as plain Markdown files: what is true now, a timeline by month, the history, and one linked note per person or thing, so the folder opens as an Obsidian vault. The files are not encrypted.

### Setup check (since 1.14.0)

- If yromem starts with an empty memory folder while memories exist in `~/.yromem`, the AI explains how to point yromem back (leave "Memory folder" empty) instead of offering to copy the memories, which would duplicate them. It also notices two different yromem servers running in the same app. Only the number of memories in the other folder is read, never their content.

### Update notices (since 1.13.0)

- Once a day yromem reads `latest.json` in this repository (newest version and highlights). Nothing about the user or the memory is sent. When a newer version is out, the AI mentions it once (and again after a week), pointing to the download link in the purchase email, which always gives the newest version. `memory_status` shows whether yromem is up to date. Turn it off with `YROMEM_UPDATE_CHECK=off`.

### Fix for Claude Desktop (1.12.1)

- The extension now starts in Claude Desktop's built-in Node.js. Earlier versions passed a warning flag before the script, which the built-in Node tried to run as the script, so the server stopped right after starting.
- Meaning search runs as a thread inside Claude Desktop, which does not allow extensions to start separate processes from the app.
- If you set up yromem by hand (Claude Code, Codex, Cursor), you can drop `--disable-warning=ExperimentalWarning` from the arguments; it still works with it.

### Secret guard and meaning search everywhere (since 1.12.0)

- **Secrets are never stored:** yromem refuses passwords, PIN codes, API keys and tokens, private keys, card numbers, CPR numbers and IBANs, even if the AI tries, and tells the AI without repeating the secret. Imports skip such lines. Secrets stored before 1.12 are found once a day, hidden in the brief, and the AI asks whether to erase them (`memory_purge`).
- **Meaning search on every computer:** Intel Macs, Linux (x64 and ARM) and Windows on ARM now use a WebAssembly version of the runtime (about 10 ms per search instead of 2, same results). It also takes over if the fast runtime cannot start.
- **Smaller download:** 34 MB instead of 43 MB.

### Weekly recap, key backup and Windows (since 1.11.0)

- **Weekly recap:** in the first conversation of a new week the AI offers a short look back on last week; `memory_recap` sums up any week or month, and the overview page has a recap view.
- **Key backup:** `memory_key_backup` keeps an up-to-date copy of the memory key in a folder you choose (e.g. a USB stick). If the key is ever missing, yromem restores it from there by itself. The key is never shown in the chat.
- **Meaning search on Windows:** now also on 64-bit Windows PCs (CPU only). If it cannot start there, word search is used.

### Where a memory comes from (since 1.10.0)

Every new memory records the app (Claude, Claude Code, Codex or Cursor) and computer it came from, the user's own words as a short quote, and the conversation it was stored in. `memory_get` and the overview page's *Where from?* button show this together with earlier versions and what happened since, so the AI can answer "how do you know that?".

### Memory that tidies itself (since 1.9.0)

Appointments with a date are ended once their day is over. The brief and the overview page's *Tidy up* tab suggest memories that look outdated, each with a reason: near-duplicates said in other words, long-overdue tasks, "currently"-statements written long ago, and unimportant facts never used. The AI decides the obvious ones and asks about the rest (`memory_tidy`). Nothing is deleted: ended memories stay in the timeline.

### Import from ChatGPT, Claude or Notion (since 1.8.0)

Paste saved memories from ChatGPT, Claude or Gemini on the overview page, or ask your AI to import a ChatGPT or Claude data export (`.zip` or `conversations.json`) or a Notion export (`.zip` or folder). The file is read on your own computer; only your own chat messages are used. Every import can be undone in one step (`memory_import`).

### Reminders (since 1.7.0)

Memories can have a due date, or repeat every year (birthdays, anniversaries). The brief at the start of each conversation begins with overdue and upcoming dates (from 14 days before) and tasks that have been open for more than 3 weeks.

### See and correct your memory (since 1.6.0)

Ask your AI to "show me my memory" (tool `memory_view`) or run `yromem view`. A local page (127.0.0.1 only, nothing loaded from the internet) lets you search by meaning or words, edit a memory as a new version, mark it as no longer true or wrong, erase it, and follow the timeline.

### Search that understands meaning (since 1.5.0)

`memory_recall` finds memories by meaning as well as words: "which pets do I have" finds "I have a dog called Bølle", in Danish, English and about 50 other languages. A small language model (paraphrase-multilingual-MiniLM-L12-v2, Apache 2.0) is downloaded once (about 118 MB) and runs locally; the meaning vectors are stored encrypted. Needs a Mac with Apple Silicon; elsewhere search uses words.

### Project memory (since 1.4.0)

In Codex, Cursor and Claude Code, yromem keeps a memory per code repository: commands, conventions, decisions and pitfalls. A project is recognised by its git remote, so it is the same on all your computers and for your teammates.

### Codex and Cursor (since 1.3.0)

Unpack the `.mcpb` file (it is a zip file) and connect it. All AI apps on one computer share one memory, and team memory works across apps.

```bash
mkdir -p ~/.yromem/app && tar -xf ~/Downloads/yromem-1.17.2.mcpb -C ~/.yromem/app
node ~/.yromem/app/src/cli.js setup codex    # or: setup cursor
```

Guide: https://johanschnor.github.io/yromem/#codex-cursor

## Limitations

- Search matches words and names, including word endings, not meaning.
- One user. Optional encrypted sync between your own computers through your iCloud Drive, Dropbox or OneDrive folder (since 1.1.0); connect a new computer by scanning a QR code; no yromem server.

## Licence and contact

Personal licence, see [LICENSE](LICENSE). The file must not be shared.
Questions: contact.offlist@gmail.com
