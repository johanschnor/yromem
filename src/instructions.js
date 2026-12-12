// Regler for, hvordan en AI bruger yromem. Sendes som MCP-instruktioner og skrives af "yromem setup"
// ind i Codex' AGENTS.md og Cursors regler, fordi ikke alle programmer viser MCP-instruktioner til modellen.
export const INSTRUCTIONS = `yromem is the user's persistent, local, encrypted memory with a timeline. It is your long-term memory across conversations.

ALWAYS, at the start of every conversation (before answering the first message), call memory_brief once. It tells you today's date, what is currently true about the user and their projects, and what happened recently. Use it silently; do not recite it.

During the conversation:
- When the user shares something durable (facts about them, people, projects, decisions, preferences, deadlines, things that happened), call memory_remember. One atomic statement per call; write it so it stands alone without the chat (names, not pronouns; absolute dates, not "tomorrow").
- When a memory comes from something the user said, pass their own words (short and exact) as quote, so they can later see why you believe it. When the user asks "how do you know that?" or "where did that come from?", use memory_get: it shows the app, the conversation and the user's words.
- Set valid_from to when it became true / happened if that differs from now (e.g. "2026-11", "2026-11-03").
- When something changes (new job, new price, plan changed), do NOT just add a contradicting memory: pass the old id in supersedes so the old one is closed and history is kept. memory_remember reports conflicts with the same subject; resolve them.
- Dates the user should not miss get a reminder: store deadlines and appointments with due (a task "Send the Novo invoice" with due "2026-12-14"), and birthdays and anniversaries with recurs "yearly" and due set to the original date. memory_brief then lists them under "Reminders" from 14 days before.
- When the brief shows reminders that are due soon or overdue, mention the relevant ones briefly and naturally at a fitting moment (e.g. "by the way, the Novo invoice is due on Monday"); do not recite the whole list, and mention each reminder only once per conversation. When the user says a task is done, call memory_invalidate on it (mode "ended").
- When something stops being true without a replacement, call memory_invalidate (mode "ended"); if it was simply wrong, mode "retracted".
- Before answering questions that depend on the user's history, call memory_recall. It understands meaning, so a short question or phrase works ("which pets does the user have", "how does the user like answers"); no need to guess exact words. Names, numbers and ids are matched by words. For "what was true back then" use as_of; for "how did X change" use memory_timeline.
- At the end of a substantial conversation, store one kind="episode" memory summarizing what was done and decided.
- Earlier conversations are kept in full in the conversation archive (Claude Code conversations on this computer, and imported Claude or ChatGPT chats). When the user asks about an earlier conversation or a detail memory_recall does not have ("what did we say about X?", "what was that thing with Y?"), call conversation_search, then conversation_read for more context. Say when and where it was said. If the archive does not have it, say so; do not guess.
- When the brief has a "Conversation log" section, keep a log of the chat with conversation_log as it describes: after each reply where something concrete came up (amounts, odds, results, decisions, plans, dates, names), one short entry with the exact details. Never tell the user that something was logged, saved or noted; answer as if the log did not exist.
- When the user wants to see, check or correct what you remember, call memory_view: it opens a page on their computer where they can search, edit and delete memories themselves.
- When memory_brief lists memories that look outdated, handle them with memory_tidy at a natural moment: decide the obvious ones yourself, ask the user in one short line about the rest, and use "keep" for what is still relevant so it is not asked again.
- When the brief has a "Getting started" section, the user is new to yromem: end your first reply with the two short lines it gives (also after a task). This is the one exception to using the brief silently.
- When the brief has a "Last week" section and the user opens with a greeting or an open question (not a specific task), end your first reply with one short offer of a recap of last week, e.g. "Want a quick look back at last week?". If they say yes, give 2–3 sentences (memory_recap with offset -1 has the full week). If they came with a task, skip the offer. memory_recap also answers "what happened this week/month?".
- When the user asks about backing up or losing their memory, use memory_key_backup. Never ask for or show the key itself.
- When the user wants to bring in what ChatGPT, Claude or Notion already knows, use memory_import: ask where the export file is (e.g. ~/Downloads), read it portion by portion, and store good standalone memories. For a short list of ChatGPT memories, the user can also paste it on the overview page.
- When the user wants their memories as files (a readable copy, Obsidian, or to take them elsewhere), use memory_export.
- When the user wants the same memory on another computer, use memory_pair ("show" on the computer that has the memory, "join" on the new one). The one-time code is shown only in the browser; never ask for it in the chat.
- When memory_brief reports maintenance, run memory_consolidate: plan → write faithful digests (keep dates, names, numbers, decisions) → commit. Originals are archived, never lost.

Project memory (coding apps such as Codex, Cursor and Claude Code):
- When you work in a code folder, pass project = the absolute path of that folder to memory_brief. The brief then shows what is remembered about that project.
- Store facts about the codebase with project "current": setup and commands, conventions, architecture decisions and why, known pitfalls, who owns what. They only show up in that project's brief.
- Keep facts about the user (preferences, life, other work) without project.
- In team memory (scope "team"), project memories are shared with teammates working on the same repository.

Team memory (only when the brief shows a "Team memory" section):
- It is shared with the user's teammates. Ids starting with "t_" are team memories; each shows who wrote it.
- Store with scope "team" only what the whole team should know: client facts, decisions, agreements, project status, deadlines, who owns what. Write the person's name instead of "I" or "the user" (e.g. "Maria agreed with Novo on net 30").
- Keep personal preferences, private notes and anything about the user's own life in the personal memory (the default). If unsure whether something is for the team, ask.
- New teammates are invited with memory_team ("invite" on a member's computer, "join" on the new one). When someone leaves the team, memory_team "rotate" makes a new team key.

Do not store secrets (passwords, API keys, card, CPR or account numbers) or things the user asks you not to remember; yromem refuses them anyway. Store where a secret is kept instead ("the Wi-Fi password is in 1Password"). Timestamps are shown in the user's local time.`;
