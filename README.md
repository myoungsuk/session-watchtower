# Watchtower: Sessions & Orchestration for Claude Code

**See what every Claude Code session is doing, which files each one changed and when one of them needs you, and let one lead session run worker sessions for you.**

> Unofficial community extension. Not affiliated with or endorsed by Anthropic.
>
> Formerly *Session Watchtower for Claude Code*. The extension ID (`kms-labs.session-watchtower`), your settings and your data stay the same.

<p>
<img src="media/screenshot.png" width="349" alt="The Sessions view above the Changed files view in the VS Code side bar">
<img src="media/readme/demo.gif" width="349" alt="Animation: a session edits a file, another gets its approval, a third finishes">
</p>

*Real screenshots of the extension running in VS Code, with made-up demo sessions.*

If you run several Claude Code sessions at once, you lose track quickly: which one is still working, which one stopped to ask you something, and which one changed that file. Watchtower puts the answers in one side bar and keeps them up to date. It can also let one lead session open, brief, track and close worker sessions, so you can watch one tab instead of many.

## At a glance

- **Sessions view**: every session of this folder with its state, what it is doing right now and how much it changed. Sessions of other folders are grouped below.
- **Changed files view**: the files each session changed, with line counts, a diff on click, and a spinner on the file being edited right now.
- **In the file Explorer too**: the file a session is editing right now gets a turning badge and a green name, also on its editor tab.
- **Notifications**: when a session waits for your approval or answer, when two sessions change the same file, and when a working session goes quiet.
- **Find things**: search what you wrote in any session and what it answered, or ask which sessions changed a file.
- **Groups and a board per group**: put the sessions that work together (for example a watcher, a developer and a deployer) in a group, give each a role, and watch them on one board.
- **Leader orchestration**: the lead of a group opens worker sessions with the model it picks, hands them tasks, and sees which worker is stalled, waiting for you or grown long ([details](#leader-orchestration-wt-orch)). Off by default.
- **New session with a model**: start a conversation with Opus, Sonnet, Haiku or Fable without changing your default model.
- **Housekeeping**: archive, rename, copy a summary of the changes as Markdown.
- **Codex too**: Codex sessions appear next to Claude Code sessions.
- **Plan usage and conversation size in the status bar**: how much of your Claude Code and Codex limits you have used, read from files already on your machine, and how full your open sessions are against their auto-compact point.
- **Phone board**: the group board on your phone through your own Tailscale. Off by default.
- **MCP servers**: the MCP servers Claude Code uses in this folder (yours, this folder's, the project's, plugins' and claude.ai connectors) and Codex's, with a status check and a switch to turn a Claude Code server off for this folder.

It never touches your project files and never reads your Claude login. The extension itself sends nothing anywhere; two features run Claude Code's own commands that do: *Check status* in the MCP Servers view (`claude mcp list`) the plan usage re-check (`claude -p /usage`), and *Hand off* (`claude -p --resume … --fork-session`).

## Contents

- [The Sessions view](#the-sessions-view)
- [The Changed files view](#the-changed-files-view)
- [In the file Explorer](#in-the-file-explorer)
- [Groups and the group board](#groups-and-the-group-board)
- [Leader orchestration (wt-orch)](#leader-orchestration-wt-orch)
- [Review a whole session](#review-a-whole-session)
- [Notifications](#notifications)
- [Open a session from another program](#open-a-session-from-another-program)
- [Find a session by what you wrote](#find-a-session-by-what-you-wrote)
- [Which sessions changed this file?](#which-sessions-changed-this-file)
- [Copy a summary of the changes](#copy-a-summary-of-the-changes)
- [Archive, rename and older work](#archive-rename-and-older-work)
- [Codex](#codex)
- [MCP servers](#mcp-servers)
- [Plan usage](#plan-usage)
- [Phone board](#phone-board)
- [Themes](#themes)
- [Where the data comes from](#where-the-data-comes-from)
- [Privacy and what is written](#privacy-and-what-is-written)
- [Requirements and limitations](#requirements-and-limitations)
- [Settings](#settings)
- [Commands](#commands)
- [Development](#development)
- [한국어 요약](#한국어-요약)

## The Sessions view

One row per session, newest conversation first, in the same colors as Claude Code's own session list. A 3px strip on the left edge of the row shows its state.

| Strip | State | Meaning |
|---|---|---|
| green, pulsing | Working | The session is running a tool or thinking. |
| blue | Waiting | It stopped and needs your approval or your answer. |
| orange | Just finished | Its last conversation ended less than 10 minutes ago. |
| grey | Idle | The session is open but not doing anything. |
| none | Off | No Claude Code process is attached to it. Opening it brings it back. |

Under a working or waiting session a second line shows **what it is doing now** (*Running: npm test*, *Editing README.md*, *2 subagents working*) and **how much it changed** (`+142 −38` with a small green and red bar). A `⚠ 2` tag means two of its files were also changed by another session.

**The conversation-size item in the status bar** (right of plan usage, for example *💬 84%*) shows the fullest open session started in this window's folders (set `contextSizeScope` to `all` to count every folder). Hover it for a table of every open session with a bar, a percent and *used / point* (for example *245k / 300k*), fullest first; click it to pick one and open it. The item turns yellow when an open session has grown 100k past its first reply (or, for a session whose first reply is unknown, such as Codex, passes 80%). Sessions that have ended are left out: a conversation that ended under an older auto-compact setting would otherwise show a false alarm such as 195%. Each value is the tokens sent with the session's last reply (new input + cache write + cache read + output) against the point where Claude Code will auto-compact that session. The point is worked out the way Claude Code's documentation describes, because it differs from person to person:

1. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the `env` block of a settings file.
2. The settings files, highest first: managed settings, the project's `.claude/settings.local.json`, `.claude/settings.json`, then `~/.claude/settings.json`. In each file, a window saved for the session's model with `/autocompact` (`modelSettings.<model>.autoCompactWindow`) comes before the top-level `autoCompactWindow`.
3. With nothing set, the default for the session's model: about 967k for models with a native 1M window (Fable, Sonnet 5 and later, Haiku 5.5, Opus 4.7 and later), 200k for the others, and 200k when `CLAUDE_CODE_DISABLE_1M_CONTEXT=1`.

No value goes past the model's context window. Hover the session row in the Sessions view for the numbers and where the point came from (*Conversation size 236k / 300k (79%) · autoCompactWindow setting · ~/.claude/settings.json*). Watchtower can't see a `--autocompact` launch flag or a variable exported in the shell that started the session. A Codex session is measured against Codex's auto-compact point: `model_auto_compact_token_limit` at the top of `~/.codex/config.toml` when set, otherwise 90% of the model's context window (an estimate: on the author's machine, 156 of 169 Codex compactions happened before 245k, which is 90% of 272k). Right after `/compact` (manual or automatic), until the next reply, the session shows an estimate such as *~105k / 300k (estimated)* instead of the old number: the summary size plus the part sent with every request, measured at the session's previous compaction (on the author's machine within 7.8k in 95% of 308 compactions). At a session's first compaction there is nothing to measure from, so it shows *Compacted · updates at next reply*. From the next reply the real number comes, and it does not drop to the size of the summary: the instructions, tool list and memory files are sent with every request (on the author's machine the first reply after a compaction was about 90k to 130k). Turn it off with the `contextSize` setting.

**Growth since the first reply, *cold*, and *Hand off*.** A new session does not start empty: its first reply already carries the instructions, tool list and memory files (about 40k to 110k on the author's machine). So the colors count how far a conversation has grown past its own first reply: green under +50k, yellow from +50k, red from +100k (the same line as the leader's *Large:* warning). A yellow or red row in the Sessions view gets a third line with a bar and the size and growth, for example *168k · +127k since start*, so the second line keeps its full width for what the session is doing; the bar ends at +150k with marks at +50k and +100k. A row whose last reply is more than an hour old gets a *cold* tag: Claude Code's prompt cache lasts an hour, so the next reply re-sends the whole conversation at the higher cache-write price. A red or cold row gets a *Hand off* button at the end of that bar line, except a leader whose group has orchestration on and a worker a leader opened (the row's tooltip says why). Pressing it runs a copy of that conversation in the background (`claude -p --resume <session> --fork-session --no-session-persistence`, same model, plan mode so it can only read, hooks off) and asks it for a handoff note (goal, the user's decisions word for word, what is done, what is left, what to watch out for, what to read first). The copy is not saved and the old session's log is not touched; with the same model and tools it reuses the old session's prompt cache (measured: a 121k conversation read from cache, 2k written, 10 seconds). The note is saved to `~/.claude/session-watchtower/handoff/<session>.md`, and Watchtower starts a new session with the newest model of the same family (a conversation on Opus 5.5 continues on the version `opus` means in your Claude Code) whose first message carries the note and the old log's path, opens it, and moves the old session's place, role and lead badge in its group to the new one (named *<old name> (2)*, then *(3)* and so on at each hand-off, so the old tab can be told apart and closed; the team board still matches it to the old row). If the copy fails, it offers the old way: copy a request, paste it into the old session and send it; then it waits up to 30 minutes for the file. It refuses a session that is working, runs in a worktree, is a worker a leader opened (the leader hands those off with `wt-orch`), or leads a group with orchestration on, and it asks before handing off a session that is waiting for your approval or answer (if you answer it later, the old session goes on working next to the new one) or that may still have background work running. Writing the note costs one reply at the old session's current size; the saving comes after, on every reply of the new session.

**Tokens used.** Hovering a session row also shows the tokens that session has used since it started, subagents included: new input (cache writes included), input read again from the prompt cache, and output. Each reply is counted once. A group's header shows the total of its sessions in the list plus the workers its lead has closed (hover it for the three parts and the number of closed workers), which helps compare a lead with workers against a few separate sessions. Open sessions and group members are counted; a large log is read in parts in the background, marked *still counting* until done. Codex sessions are not counted.

- **Click a row** to open that conversation in Claude Code. **New session** starts a new one: a Claude Code conversation, or a Codex chat when the setting `newSessionTool` is `codex` (the Codex extension's new agent, or the Codex CLI in a terminal when the extension is not installed). To switch, use *Choose what New session opens* in the view's `…` menu; *Open all Watchtower settings* in the same menu lists every setting.
- **The small arrow next to New session** starts a Claude Code conversation with a model you pick (Opus, Sonnet, Haiku, Fable or any model ID) and a name, without changing your default model. Claude Code's panel always starts new conversations with the default model, and `/model` typed in the panel changes that default too. So Watchtower runs `claude -p --model <model> --session-id <new id>` once in this folder, with a one-line first message and no tools or MCP servers, and then opens that conversation in the panel, which keeps the model it was started with. That first reply counts toward your usage like any other (usually a few cents up to about half a dollar, depending on the model). Claude Code hides conversations started with `claude -p` from its list and cannot open them by ID, so Watchtower changes that one conversation's `"entrypoint":"sdk-cli"` lines to `"cli"` before opening it. The effort level is the one you saved for that model (`/effort`).
- **Open · 5** filters the list to sessions that are open right now (working, waiting or idle). The number counts this folder.
- **The magnifier** filters by title, role, folder and team name (a team name shows the whole team). Press Enter, or click the line under the box, to search inside conversations and answers instead.
- **The ? button** explains every color.
- **Hover a row** for its buttons: rename, review all changes, show changed files, archive.
- **A shaded row with a bar on the left** is the conversation you have in front of you: the Claude Code tab that is showing in this window (one per editor group; tabs behind it are not marked).

Sessions of this folder are listed even when nothing is running, for example right after a restart. Sessions from other folders are grouped under **Other folders**. Claude Code opens a conversation only in a window with its folder open, so clicking one brings up that folder's VS Code window and opens the conversation there; when no window has that folder, Watchtower asks before opening a new one. A session that a program ran (`claude -p` or the Agent SDK) cannot be opened in a Claude Code tab, so it continues in a terminal instead. Sessions that ran in a git worktree made by Claude Code are grouped under their repository with a *worktree* tag.

The status bar shows the same counts for this folder (working, waiting, just finished) and turns to a warning color while a session waits for you.

## The Changed files view

Each session with the files it changed inside the selected time range (24 hours by default; the clock icon in the view title changes it, from 10 minutes to 7 days).

| Mark | Color | Meaning |
|---|---|---|
| `A` | green | Created in this session |
| `M` | yellow | Modified in this session |
| `D` | red | Not on disk anymore (deleted) |
| `?` | grey | A guess: probably changed by this session, but there is no exact record |

- **Line counts and time** are shown next to each file: `+42 −18  2:41 PM`.
- **Click a file** to compare it with how it was before the session first touched it. Expand a file to see each change on its own (pencil = edit tool, terminal = shell command, commit icon = git commit).
- **A green spinner** replaces the file icon while a working session is editing that file: it changed in the last 30 seconds, or an edit has not finished. A blue bell means an edit waits for your approval.
- **`⚠ <session name> too`** in front of a file means that other session changed the same file as well.
- **Files changed by scripts** (python, node, a formatter …) are listed too. Claude Code keeps no record for many of those, so the extension adds uncommitted files of the repository that changed while the session's command ran, as a guess (`?`).

A session with no changes inside the time range is not listed here. In the Sessions view such a row has a button that **loads the files it changed in its last stretch of work**.

## In the file Explorer

<img src="media/readme/explorer.gif" width="609" alt="The file Explorer: package.json has a turning badge and a green name, the test folder has a green dot">

You do not have to keep the Watchtower side bar open. While a session is editing a file, VS Code's own Explorer shows it:

- **A turning badge and a green name** on the file, and on its editor tab.
- **A green dot on the folders above it**, so you also notice edits inside a collapsed folder.
- **A blue `!`** when an edit to that file waits for your approval.
- Hover the file to see which session it is.

"Editing" means the same as in the Changed files view: the file changed in the last 30 seconds while the session is working, or an edit has not finished.

Good to know:

- VS Code does not let an extension change or animate the file icon itself. The badge next to the name is what turns. With VS Code's *Reduce Motion* setting on, it is a still dot.
- The badge sits next to git's own (`◐, M`). While a file is being edited its name is green instead of git's color; a file with errors keeps its error color.
- Turn it off with the `explorerMarks` setting.

## Groups and the group board

<img src="media/readme/groups.png" width="760" alt="A group of four sessions at the top of the Sessions view, and its board: waiting sessions, a table of the sessions with roles, uncommitted files, your messages with times, and the shared memo">

If you run several sessions as a team, each with its own job, put them in a **group**.

- **Make a group and fill it.** Hover a session and press the group button, then pick a group or "New group…". A session belongs to one group at a time. The board's *Add sessions…* adds several at once, also from other folders.
- **Roles.** Pick one or more roles from a list of the ones most projects need (Watch, Plan, Design, Develop, Test, Review, Docs, Deploy, Security, Research), each shown with what it does, or type your own. It shows as a tag next to the name. A tag is only a label: the session does not know its role until you tell it, which is what the role note on the board is for.
- **The lead.** One session per group can be the lead (pick *Lead* as its role). It gets a crown badge, sits at the top of the group, and the board opens with a lead card: talk to the lead, and it takes the reports and gives the instructions. The team board never overrides who the lead is; picking another lead moves the badge.
- **Roles that follow the team board.** Only the lead and the deployer are fixed; the other roles change task by task. When the group's shared memo has a *Sessions and roles* table (the team board template has one), the role tags follow that table: the lead edits it, and the tags change in the Sessions view and on the board, shown with a dashed border. A role set by hand is used only for sessions the table does not list. The board warns when more than one session has the deploy or the lead role, and lists the sessions that are only in the board table or only in the group: add the first kind to the group with one click, or copy a note asking the lead to update the table. Workers the lead opened with `wt-orch` (open or closed) are left out of both lists, because the lead's task list keeps track of them. The group is the list of the team; the extension never edits the board file.
- **When the table goes wrong.** If the shared memo is linked but its *Sessions and roles* table cannot be read (missing, renamed columns, or empty), the board says so, because the tags then quietly show the roles set by hand, and offers a note for the lead with the exact table shape to restore. If the table moves the deploy role to a session that did not have it, the board and a notification ask you to check that the user approved it, until you press *The user approved it*; Watchtower does not undo the change. Roles you set by hand count as approved.
- **The group stays together at the top** of the Sessions view; its sessions no longer repeat further down.
- Groups are stored for this computer, so every VS Code window on it shows the same groups.

The **board** button on a group opens its board, a page for the whole group:

| Part | What it shows |
|---|---|
| Top line | Group name, whether orchestration is on, open workers, sessions waiting for you, files not committed and commits within the board's time range; with orchestration on, the tasks given to workers (doing, blocked, done today). Below it, one chip per session to show only that session, and a search box that filters sessions, tasks and messages |
| Waiting for you | A red box, only when a session waits for your approval or answer, with the command it wants to run. It is not folded away |
| Sessions | One small card per session: name (never cut before the role tag), lead badge, role, state, what it is doing now, model and conversation size, files changed, files **not committed yet** (hover for the list) and commits. The lead's card has a gold border |
| Task list | The group's task list file, a JSON file the lead keeps (for example the file a local task page shows): the current group's items with state, who, note and time; later and done items folded. The board only reads it. When it has not changed for more than 2 hours while sessions of the group worked since, a red line asks you to have the lead update it. Link it with *Link a task list file…*; the file needs a `groups` list (each with `title` and `items`) or an `items` list, items with `title`, `status` (doing, wait, todo, done), `who`, `note`, `since`, `checked` |
| Changes no session log explains | Uncommitted files in the group's repositories that changed within the time range but are in no session log: edited by hand or by another tool. Older uncommitted files, such as backups never added to git, are left out. Check these before you build a release |
| Instructions and results | What you typed to the group's sessions, newest first, with the first line of each session's last answer to it (people who ask their sessions to lead with the conclusion get a one-line result). Messages from other sessions and system notes are left out, and the same message sent to several sessions is shown once. Each session has its own color, also in the Sessions table; click a session name to open it. Long rows show three lines; click a row to read all of it. Rows are split into pages (`boardPageSize`, 20 by default) |
| Shared memo | A Markdown file the sessions also read and write, such as a coordination board with decisions and handoff notes. Link an existing file, or create a new one with sections for decisions waiting, the decision log and handoff: in the project folder (sessions read it without asking; you pick the place) or in the extension's storage (the project stays untouched, but a session may ask before reading a file outside the project). It is shown as rendered Markdown and refreshes when the file changes. A *Decisions waiting* section of the memo (a heading containing "결정 대기" or "decisions waiting") is also shown in a red box above it |

<img src="media/readme/team-roster.png" width="620" alt="The team roster file in a Markdown preview: each session's name, tool, state, message address, role and ID">

**The lead hands out roles on its own.** For every group the extension keeps a team roster file in its private storage: each session's name, tool, state, message address (the name Claude Code sessions use to message each other) and role, plus who joined or left and when. It is rewritten whenever the group changes. The lead's role note points to this file and tells the lead to re-read it with every report, give each new session a role and a first instruction, share out the work of a session that left, write the roles in the board table, and tell sessions about changes directly when they have a message address. If no shared memo is linked, the lead links one itself: it writes the board file's full path into a request file next to the roster, and the extension links it within seconds. The extension itself still never types into a session.

<img src="media/readme/board-fold.png" width="620" alt="A group board with Sessions and Instructions and results folded, so the shared memo comes right after the waiting sessions">

Click a heading (Sessions, Task list, Workers and tasks, Instructions and results, Shared memo) to fold that part away, and again to open it (Enter or Space work too). The board remembers what you folded for each group.

*Copy board as Markdown* puts a snapshot of the board on the clipboard, for example to paste into the shared memo.

**Start a team with a lead session.** Starting from scratch, or not sure how many sessions the work needs? *Start a team with a lead…* (on a board, or in the `…` menu of the Sessions view before any group exists) asks what you will build, how many sessions you can run and, if you use Codex, which tool. It copies a request; paste it into a new session and **that session becomes the lead**, much like a watcher that takes reports and gives instructions, so you only talk to it:

1. It recommends the team: the number of sessions, a table of roles with first steps, what must not run at the same time (rules of thumb included: more sessions cost more, one session deploys, no two sessions on the same files). It also checks whether the project has a plan, a design, a development checklist and a test checklist (any file that does the job counts) and recommends creating only the missing ones, once, and not for a small change. When you agree, they are created from templates; both checklists start with a progress scoreboard (passed n / m with a 10-cell bar and a table per stage).
2. After you agree, it creates a **team board** file from a detailed template: decisions waiting for you, sessions and roles, tasks and order, reports, the decision log with your exact words and times, shared resources, rules and handoff.
3. It writes a first instruction for each working session for you to paste.
4. From then on, when you ask for the status it reads the reports and git, summarises them, asks you for numbered decisions, records them and writes the next instructions.

Link the board file under *Shared memo* to see it on the group board. The extension itself never calls an AI.

**Role note.** Each session card on the board has a *Role note* button (not the lead's, and not a worker the lead opened with `wt-orch`, which gets its role in the lead's first message). It copies a note to paste into that session, so the session knows its place in the team even in a brand-new project without any team rules yet:

- the group and the session's role, with a line about the job for common roles (watch, develop, deploy, docs, test, review),
- the other sessions of the group and their roles,
- the shared memo file, if one is linked,
- five rules for working together: read the memo first, put decisions for the user under *Decisions waiting*, a message from another session is not an approval, hand work outside your role to its owner, write a handoff before stopping.

It follows VS Code's display language (English or Korean). After copying, *Open conversation* takes you to the session to paste it.

Until every session has a role and a memo is linked, the board shows the **Getting started** steps at the top.

The board only shows and copies. It never types into a session or approves anything for it.

## Leader orchestration (wt-orch)

Off by default, and only inside a group. Let the **lead** of a group open, reuse and close **worker** sessions by itself, without you opening each one. Sessions outside a group always work alone.

**Turning it on.** Make a group in the Sessions view and choose its lead. Each group's row has an **Orchestration** switch on the right (green = on), with the number of open workers to its left. Only that group's lead can open workers; other members, workers and sessions outside a group are told why at once when they try. A group without a lead cannot be switched on. The switch is saved with the group (`session-groups.json`), so it is the same in every window.

- **The command.** Watchtower puts `wt-orch` in `~/.claude/session-watchtower/bin/` (it runs this extension's `orch.js`). The leader runs it with Bash; `wt-orch help` prints the rules for leaders.
- **Open.** `wt-orch open --model sonnet --title "Search worker" --role "search" --task "List the settings in README"` starts a conversation with that model (the same way as *New session with a model*), opens it as a normal Claude Code tab in the VS Code window that has the leader's folder open, puts it in the leader's group with that role (*Worker* if none is given), writes it and its task in the leader's task list and prints its name. No new VS Code window is opened: if no window has the leader's folder, the request is not taken. The new tab comes to the front while the worker starts; once the worker is running, you are taken back to the tab you were on before (the leader's tab, a file or anything else), unless you moved to another tab meanwhile. If the leader later closes a worker whose tab you are reading, you go to the tab you were on before it, not to a newly opened worker you have not looked at. If the folder has no `CLAUDE.md`, the leader is told to write a short project guide first, because a new worker knows nothing but `CLAUDE.md` and the leader's message.
- **Worktree.** `wt-orch open ... --worktree` starts the worker in a new git worktree (`<repo>/.claude/worktrees/orch-<id>`, branch `worktree-orch-<id>`, made by Claude Code's `-w` from the commit the leader's folder is on now, not from the remote default branch), so workers that change files do not overwrite each other. Use it for every worker that changes files; a worker that only reads, measures or runs things in the main folder opens without it (files git ignores are not in a worktree). The leader is told the path and branch, is told when the tab did not start in its worktree (then the worker runs `EnterWorktree` first), and is told which workers already share the folder when it opens one without `--worktree`. Merging the branch stays with the leader.
- **Roles.** The lead sets each worker's role and changes it as the work changes (`wt-orch role "<worker>" "<role>"`); the role shows in the group and on the board. A worker can never take a deploy or release role, or be the lead: deploying stays with the lead and the user's approval. Keep a worker for more work on the same files or topic; close it and open a new one when the topic changes, another model fits, or its conversation is long (a session re-reads its whole conversation with every reply, so short conversations are cheaper).
- **Workers, not subagents.** The lead gives work, reviews included, to worker sessions you can see and talk to, not to subagents. With the lead hooks on (see *Lead hooks* below) Claude Code holds it to that, also after its conversation is compacted. While every worker place is taken by a worker that still has work, the lead may use a subagent, and it tells you when it did.
- **First message.** `wt-orch help` gives the leader a short template: role, goal, task, done when, files to read first (the project guide and the previous worker's handoff), what is already decided, what not to do, and how to report. It points to files instead of pasting them. With `wt-orch open ... --message-file <file>` (or `-` for stdin) the lead hands it over as it opens the worker: the text goes into the worker's first question, marked as written by the lead and not by you, with how to report added at the end, and the worker starts when the lead sends "Start."
- **Talk.** The leader gives the work with Claude Code's own `SendMessage` (to the printed name, with `notify_when_idle: true`). The worker reports with `wt-orch report done|failed|blocked "<result>"` and a `SendMessage` back. If the idle notice comes without a report, the worker stopped without reporting. You can read and type into every worker tab yourself.
- **Track.** `wt-orch assign`, `wt-orch list`: one task list per leader (`~/.claude/session-watchtower/orch/ledgers/<leader session>.json`), so a leader finds its workers and tasks again after its conversation is compacted.
- **Handoff.** What a worker learned is lost when its conversation closes, so it writes a short handoff file (what it did and where, what is left, what it decided and why) and reports with `--handoff <file>`. The path is kept in the task list for the next worker on the same topic.
- **Close.** `wt-orch close "<worker>"` closes the worker's tab, marks it closed and takes it out of the group (its tasks keep its result and handoff file on the board). Tasks it left in progress without a `wt-orch report` are marked *check the report*, not failed: the worker may have told the lead its result in a message, and the lead records it with `wt-orch report done|failed|blocked "<result>" --task <n>`. If the worker was never sent a message (opened to try something, or by mistake), its tasks are removed instead. If the worker is still working, the command waits up to 80 seconds for its turn to end. It is refused while the worker is still working or waits for you (unless `--force`) and while it has no handoff file (unless the leader gives one with `--handoff <file>` or says `--no-handoff`). Its files, git worktree and branch are kept. Every tab of the worker is closed (opening it again from the session list makes a second tab), and if a tab is still open afterwards the command says so; running `close` again on a worker that is already closed closes only its leftover tabs. If the lead forgets, Watchtower closes a worker by itself once all its tasks are reported done, the last one with a handoff file, and it has been idle for 10 minutes. It leaves a worker alone while you are looking at its tab, when another running session has the same name, when a task failed or is blocked, and when it got a new task.
- **On the board.** A group with orchestration on gets a *Workers and tasks* part on its board: one lane per open worker, with the worker on the left (role, model, state, tokens, a conversation-size bar like the Sessions view's, handoff file, and a strip in its state color) and the tasks it was given on the right, each with its state (doing, done, failed, blocked, check the report), result and handoff file. Tasks whose worker is closed are listed under the lanes; tasks finished before today fold under *Earlier tasks*. The lanes have no *Hand off* button: the leader replaces a worker that has grown too large. A task still in progress whose worker has been idle for 10 minutes, or is not running, with no report gets a warning, and the leader's next `wt-orch` command prints a *Stalled:* line for it. Each worker also shows its conversation size (what every reply re-reads, against its auto-compact point, as in the status bar). Each worker and each task card also shows the tokens that worker used (subagents included, closed workers too; hover for new input, cache reads and output), so you can see what one task cost. When it has grown 100k past its first reply (a new session already starts at about 70k to 100k), it turns yellow and the leader's commands print a *Large:* line saying to hand the rest to a new worker once the step it is on is done (not in the middle of one). `wt-orch help` also tells the leader to split a big task into steps with one worker each, to ask workers for lines instead of opening their result files, and to put the facts a record-only task needs in its first message. `wt-orch list` shows the leader's own size too. A worker waiting for the user (a permission prompt) gets a *Waiting:* line with its tab name, so a user who watches only the leader's tab still hears about it, and workers tell the leader in one line when the user talks to them directly. Click a handoff file to open it. The leader talks to workers with `SendMessage`, so this work does not show in *Instructions and results*.
- **Lead hooks.** Run **Watchtower: Wake the lead automatically and keep its rules** once in the folder (or answer *Add the hooks*: Watchtower asks when you switch orchestration on, and once per folder when a group with orchestration on has a lead folder without them; the group board also shows a warning with that button until they are there). It adds three hooks to that folder's `.claude/settings.local.json`. *Rules:* a SessionStart hook gives the lead its rules, the path of `wt-orch` and its open workers again right after its conversation is compacted. *No subagents:* a PreToolUse hook stops the lead from giving work to a subagent and tells it to open a worker (agents that only look things up, *Explore*, *web-fetch* and *claude-code-guide*, are allowed, and so is any subagent while every worker place is taken by a worker that still has work). *Wake-up:* a Stop hook; Claude Code then runs `wt-orch hook-stop` in the background each time the leader's turn ends, and that wakes the idle leader as soon as a worker starts waiting for you or a task stalls, so the leader can tell you which tab to open. In sessions that do not lead a group with orchestration on, all three end at once. It needs Claude Code 2.1.327 or later. If git does not ignore that file yet, a line for it goes into the repository's `.git/info/exclude` (never committed); if git tracks the file, the hooks are not added. Run the command again to remove them; your other settings and hooks are kept. Without the hooks the leader runs `wt-orch watch` in the background (Bash `run_in_background`) and starts it again after each wake-up; leader commands print *Watch: not running* while there are open workers and neither is on. Each event wakes the leader once (also not when it already saw it in a command).
- **Limits.** At most 3 open workers per leader (`orchestration.maxWorkers`, 1 to 4). Workers cannot open workers. Plan usage does not stop new workers unless you set `orchestration.usageLimitPercent` (0 = off, the default; e.g. 90 refuses new workers at 90% or more). Permission prompts in a worker are yours to answer (the usual *Waiting* notification tells you which tab); the leader cannot approve them. Leader and workers should use the same permission mode, or Claude Code may hold their messages for your approval. Each worker's first reply (one word, to set the model) counts toward your usage.

## Review a whole session

The *Review all changes* button opens every file a session changed in one multi-file diff.

<img src="media/readme/review.png" width="760" alt="A multi-file diff with all the files one session changed">

For files changed only with edit tools or commits, the right side is the file as the session left it, so later edits by other sessions do not get mixed in. Files that are only guesses are left out, and you are told how many.

## Notifications

<img src="media/readme/notifications.png" width="470" alt="Three notifications: overlapping edit, waiting for approval, possibly stuck">

| When | What you get | Setting |
|---|---|---|
| A session in this folder starts **waiting** for your approval or answer | A notification with *Open conversation* | `notifyWaiting` |
| A session changes a file that **another session also changed** | A warning with *Compare both changes* and *Don't warn for this file* | `notifyOverlap`, `overlapIgnore` |
| A working session writes **nothing new for 10 minutes** | A warning that it may be stuck | `notifyStuckMinutes` |
| A session's **background task was cut** when the session restarted (for example by a window reload) and the session has not answered since | A warning naming the task, and *background task cut* in the session list | `notifyWaiting` (the list mark is always shown) |

About the overlap warning:

- It only uses changes that are certain (edit tools, recorded shell changes, Codex patches), not guesses.
- It stays quiet when the other session is closed and its change is already committed: that is ordinary work in sequence, not a clash.
- Files that several sessions share on purpose can be silenced one by one from the notification, from the **⚠ badge** on the session row (click it to list the files, compare both changes or stop the warning for one or all of them), or with glob patterns in `overlapIgnore`. *Warn about overlapping edits for every file again* turns them back on. Claude Code's memory folder is ignored by default.
- It warns after the fact, a few seconds after the change. It cannot stop an edit.

Each notification is shown once per event and only for sessions of the folder open in this window, so several windows do not repeat each other. They also work while the Watchtower side bar is hidden: as long as a session is working in this folder, its log is read every few seconds in the background.

## Open a session from another program

A desktop notification or a script can bring a session's conversation forward with a link:

```
vscode://kms-labs.session-watchtower/open?title=<session name>&folder=<folder name>
```

| Part | Meaning |
|---|---|
| `key` | First 12 hex characters of the SHA-256 of the session ID. Tried first. |
| `title` | The session name as the list shows it. A name cut short with `…` or `...` matches the start of the name. |
| `folder`, `root` | Optional folder names. They pick between sessions with the same name. |

- VS Code hands the link to the window that was in front last, so bring the session's window to the front first.
- When several sessions still match, you choose one from a list.
- Only sessions already in the list are opened. Nothing in the link is run or typed into the conversation.

## Find a session by what you wrote

<img src="media/readme/search.png" width="600" alt="Search box listing three messages that contain the words token refresh, with the session each one belongs to">

*Search conversations* (the `…` menu of the Sessions view, Enter in the filter box, or the line under the box) searches **everything you typed in any session and the session's final answer to each message** (up to 2,000 characters), not just titles. All words must match; they can be split between your message and the answer. Each session is one row: its name, when, and how many places matched, with the newest match underneath (*Answer:* when it is in an answer; Markdown marks and table lines are left out). When both kinds match, Claude Code sessions and Codex chats are listed in separate *Claude Code* and *Codex* sections, and a Codex chat's name starts with a robot icon and *Codex ·*. Pick a row to open that session (Codex chats open in Codex).

The first search reads all conversation logs once to collect your own messages (a few seconds for a couple of gigabytes); after that only new lines are read.

## Which sessions changed this file?

<img src="media/readme/file.png" width="600" alt="A list of the two sessions that changed api.md">

Right-click a file in the Explorer or an editor tab and choose **Watchtower: Which sessions changed this file?** Pick a session to see its change. It covers the selected time range.

## Copy a summary of the changes

<img src="media/readme/summary.png" width="760" alt="A Markdown summary listing each session with its files and line counts">

*Copy a summary* puts a Markdown list on the clipboard: per session the number of files, lines added and removed, the time span, commits and files. Use it for one session (right-click a session in the Changed files view) or for all sessions of this folder (the `…` menu of that view). It is built from the logs only; no AI is called.

## Archive, rename and older work

- **Archived section.** Sessions that have been quiet for longer than Claude Code's *Archive Inactive Sessions* setting are collected in a collapsed **Archived** section. The clock button on it lets you pick your own time (1 to 30 days, or never). The archive button on a row moves a session there by hand. An archived session comes back by itself when it gets a new message, or with its restore button.
- **Rename.** The pencil button renames a session. The new name also shows in Claude Code's own list, because it is stored the same way Claude Code stores it. If the conversation is running in a tab of this window, Watchtower brings that tab to the front and opens Claude Code's own rename box instead, so the tab name changes too. A Codex session is renamed through Codex itself (Watchtower briefly starts `codex app-server` from the Codex VS Code extension or the `codex` CLI and asks it to rename the chat), so Codex keeps the name too; names given in Codex show in Watchtower. Where no Codex program can be started (for example only the Codex desktop app on Windows), rename the chat in Codex.
- **Older work.** A session outside the time range can be loaded on demand, as described above.
- **Show this conversation to another session.** The link button on a session row writes that session's recent conversation (up to the last 80 messages, at most 300 lines) to a Markdown file in `~/.claude/session-watchtower/shared/` and copies one line pointing to it. Paste that line into another Claude or Codex session and it reads the file. Secrets are masked and tool results are left out; tool calls appear as one line each. The file is readable only by you (mode 600) and is overwritten the next time you share the same session. Only sessions on the same computer can read the path.

## Codex

Codex sessions from `~/.codex/sessions` appear with a *Codex* tag:

- Files edited with `apply_patch`, in the older tool-call form and in the current script form.
- Files its shell commands changed (as guesses) and its commits.
- Review and sub-agent threads are folded into the session that started them.
- Clicking a Codex session continues it in a terminal with the Codex CLI (`codex resume <id>`), started in that session's folder.

## MCP servers

<img src="media/readme/mcp.png" width="349" alt="The MCP Servers view: servers added by you, for this folder, by the project, by plugins and claude.ai connectors, and Codex, each with its state and a switch">

The **MCP Servers** view (collapsed at the bottom of the side bar) lists the MCP servers for the folder open in this window:

| Section | Where it comes from | Switch |
|---|---|---|
| Added by you (every folder) | `mcpServers` in `~/.claude.json` | Turns it off **in this folder only** |
| Added for this folder only | This folder's entry in `~/.claude.json` | Same |
| Project servers (`.mcp.json`) | The project's `.mcp.json`, with its approval state | Same; a rejected server stays locked until you approve it in Claude Code |
| From plugins | Shown after *Check status* | Same |
| claude.ai connectors | Shown after *Check status* (before that, the ones this machine ever connected) | Same; adding and removing them is done in your claude.ai settings |
| Codex (every folder) | `[mcp_servers.*]` in `~/.codex/config.toml` | Sets `enabled = false` (or back to `true`) in that server's table, for **every folder**; a server written on one line (`name = { … }`) is shown only |

- **The switch does what `/mcp disable` and `/mcp enable` do in Claude Code**: it adds or removes the server's name in this folder's `disabledMcpServers` list in `~/.claude.json` (Claude Code keys that list by the repository root). It takes the same lock file Claude Code takes (`~/.claude.json.lock`), re-reads the file, changes only that list and writes the file in one step, so a running session's own writes are not lost. A moment later it reads the file again and warns if something rewrote it.
- **Undo** is on the notification and at the top of the view.
- **New sessions** use the change. A session that is already open may keep the old state until you reconnect the server in that session's `/mcp`.
- **Check status** runs `claude mcp list` in this folder (the Claude Code program from the Claude Code extension, or `claude` on your PATH). It connects to every server once, as a new session does, and briefly starts the local (stdio) ones, so it only runs when you press it. In a test with 47 servers it took about 12 seconds; it stops after 90 seconds.
- **Secrets stay hidden.** Only server names, types (stdio, http, sse) and states are shown. Commands, URLs, headers and environment variables are never displayed; in an error message, a URL is cut down to its host.
- The switches work once Claude Code has been started in this folder (the extension never creates the folder's entry itself).
- **Codex switches** change only the `enabled` line of that server's table in `~/.codex/config.toml` (Codex has no per-folder setting); the first change keeps a copy of the original as `config.toml.watchtower-backup`. New Codex sessions use the change.

## Plan usage

<img src="media/readme/usage.png" width="285" alt="The right side of the status bar: session counts, then Claude 67% · Fable 18%">

The right side of the status bar shows how much of your plan limits you have used, for example `Claude 83% · Fable 21% · Codex 23%`: Claude's overall limit, then a model's own weekly limit when your plan has one (such as Fable, which may use only part of the weekly limit), then Codex. Hover it for each limit, when it resets, how much of the weekly limit a model may use, which products the week's usage came from, and how old the value is. It turns yellow at 90% or when Claude Code itself marks a limit as a warning, and red at 100%.

| | Where the number comes from | How fresh |
|---|---|---|
| Claude | The usage Claude Code saves in `~/.claude.json` when it checks your limits (overall and per model, 5 hours and 7 days when your plan has them) | Claude Code does not re-check on every message (in one test the value stayed the same for 47 minutes while sessions worked). So while you use Claude, the extension has Claude Code re-check every 15 minutes (`usageRefreshMinutes`), and a click on the item re-checks now |
| Codex | The limits recorded in your most recent Codex session log | Updated after every Codex turn; the last value is kept until its limit resets |

A limit whose reset time has passed is hidden, because its number is out of date. Turn the item off with `usageStatusBar`.

**How the re-check works.** The extension runs Claude Code's own local command `claude -p /usage` (without MCP servers and without saving a conversation), and Claude Code fetches and saves the usage itself. The extension never reads your login or talks to Anthropic. It runs only when the saved value is older than `usageRefreshMinutes` and a Claude session worked since, at most once per interval across all windows, and it pauses for an hour when it gets nothing new (for example when Claude Code is not signed in to a subscription). One re-check took about 3 seconds and 3 seconds of CPU on a test machine; it does not call a model, so it does not use your limits. Set `usageRefreshMinutes` to 0 to turn it off.

**Light on CPU.** Some usage extensions re-read every log or ask a server again and again. This one reads no logs for it: on each check (every `pollSeconds`) it only looks at the size and time of two files, and reads them only when they changed. Measured on a real machine: 0.004 ms per check when nothing changed; about 1 ms to read Claude Code's settings file and about 1 ms for the end of a Codex log when they did. The only heavier part is the re-check above, at most every 15 minutes while you work.

The session counts sit right next to the usage, on the right side of the status bar.

## Phone board

The phone board shows the sessions of this computer in your phone's browser: which one is working or waiting for you, what each changed, and the conversation. It is read-only; to answer a session you still use Claude Code (or its Remote Control). Codex sessions get *Open in ChatGPT* instead, a `codex://threads/<id>` link that opens the chat in the ChatGPT app when this computer is connected to Codex remote access there. OpenAI documents this link only for the desktop app; it has been reported to open the right chat on iPhone. The ChatGPT app on Android does not take it yet, so on Android the button hands `https://chatgpt.com/codex` to the ChatGPT app itself, which opens its Codex screen, and copies the chat title; pick the chat there. It is built into Watchtower and **off by default**.

<img src="media/readme/phone-panel.png" width="620" alt="The phone board panel: an example of the board on a phone, the setup steps from installing Tailscale, and the QR code for the phone">

### Set it up (once, about 10 minutes)

You need the free [Tailscale](https://tailscale.com/download) app on the phone and on this computer, signed in with the same account. Tailscale is a private network between your own devices; the board is never put on the internet.

1. **Phone:** install Tailscale ([Google Play](https://play.google.com/store/apps/details?id=com.tailscale.ipn), [App Store](https://apps.apple.com/app/tailscale/id1470499037)), sign in, and allow the VPN when asked.
2. **This computer:** install Tailscale ([Windows](https://tailscale.com/download/windows), [Mac](https://tailscale.com/download/mac), [Linux](https://tailscale.com/download/linux)) and sign in with the same account: on Windows and Mac with the Tailscale icon in the taskbar or menu bar → *Log in*; on Linux with `sudo tailscale up`. No need to restart VS Code afterwards.
3. **Turn the board on:** run *Phone board: turn on or off* (also in the Sessions view's `…` menu) and press *Turn on*. The board opens on this computer only (`127.0.0.1:5290`, setting `phoneBoard.port`) and the phone panel opens. The panel checks each step and marks the one to do next.
4. **Let the phone reach the board:** run the command the panel shows (or press *Run it in a terminal*):
   - Windows (PowerShell): `& "C:\Program Files\Tailscale\tailscale.exe" serve --bg 5290`
   - Mac: `tailscale serve --bg 5290`
   - Linux: `sudo tailscale serve --bg 5290`

   The first time, the command prints a `login.tailscale.com` address. Open it, turn on **HTTPS certificates**, leave **Tailscale Funnel** off (Funnel would put the board on the internet), save, and run the command again.
5. **Connect the phone:** press *Make a new link* in the panel. The link now starts with `https://…ts.net` and a QR code appears. Scan it with the phone camera; it opens in Chrome or Safari. Add it to the home screen to open it like an app. The QR code works once, within 10 minutes.
6. Optional: at the bottom of the board on the phone, *Notifications → Get them on this device*.

To look at the same board on a computer, use the **computer button** next to the phone button in the Sessions view (or *Phone board: open it in this computer's browser*); if it says the device is not connected yet, press **Connect this browser** in the notification.

### When it does not work

| You see | Why | What to do |
|---|---|---|
| The panel says *Not ready yet* and shows no QR code for the phone | Tailscale is not installed, not signed in, or `tailscale serve` does not forward the board's port yet | Do the step the panel marks, then press *Make a new link* |
| The phone opens `http://127.0.0.1:…` and gets a connection error | `127.0.0.1` is the phone itself | Finish step 4; the phone link must start with `https://` |
| Scanning the QR code opens another app (for example a security app) | That app is the phone's default for links | Copy the link into Chrome, Safari or Samsung Internet, or open the board address and type the 10-letter code |
| A browser shows *Connection needed* | That browser was never connected | Phone: make a new link. Computer: press *Connect this browser* |
| The panel says the port shows a board from another computer | VS Code forwards ports from a remote window | Pick another port in `phoneBoard.port` and serve that port instead |

What it protects:

| | |
|---|---|
| Only this computer | The board listens on `127.0.0.1` only; there is no setting to open it wider. Your phone reaches it through your own Tailscale (`tailscale serve`, private to your tailnet). Never use Tailscale Funnel, which would put it on the internet. |
| Connect each device | A phone or browser gets in only with a one-time code (10 minutes, one use, a new code cancels the previous one, at most 20 tries in 10 minutes). It then keeps an HttpOnly cookie for 180 days; only a hash of it is stored. *Phone board: disconnect all phones and browsers* cancels them all. |
| Read-only | Nothing on the board can send a message to a session or change a file. Diffs and commits are served only for files and commits that the session itself recorded. |
| Your data stays here | Codes, connected devices and the notification key live in this computer's extension storage (`globalStorage/board`), never in your settings, the repository or the package. Notifications carry no content, only a signal to look. |
| Pages | Strict Content-Security-Policy (no outside scripts, styles or frames), text inserted as text. The pages are in English or Korean: the browser's language, or the language chosen in the board's settings. |

- **Several VS Code windows:** the port works as a lock. The first window serves the board; the others leave it alone, and when that window closes another takes over within 30 seconds. The setting `phoneBoard.enabled` is per computer, so a remote window turns it on for that server only.
- **A separately installed board (session-board)** keeps working: when one already runs on the port, Watchtower does not start its own and makes links with that board's `cli.js pair` (`phoneBoard.folder`). If the port shows another computer's board (VS Code forwards ports from remote windows) or another program uses it, Watchtower does not start and says to choose another port.
- Notifications: a session that has waited for you for `phoneBoard.pushDelaySeconds` (60) sends a content-free notification to phones that turned notifications on. 0 turns them off.
- The board itself comes from the session-board project, copied unchanged into `board/` (`board/SOURCE.txt` records the version; a test checks the copy). The QR code is drawn by a small vendored encoder (MIT, see `vendor/qrcode/NOTICE.md`).

## Themes

Dark and light themes are both supported; colors come from the active VS Code theme.

<img src="media/readme/side-light.png" width="349" alt="The same side bar in the light theme">

## Where the data comes from

| Source | Accuracy |
|---|---|
| Results of Claude's Edit / Write tools | Exact |
| Claude Code's own records of files changed by shell commands | Exact |
| Git commits made while the session's commit command ran | Exact |
| Codex `apply_patch` calls | Exact (98% of edits found when checked against Codex's own per-file records) |
| Shell command text (`>`, `>>`, `tee`, `sed -i`, `cp`, `mv`, `touch`) and file modification time | Best effort |
| Uncommitted files in the repository that changed while one of the session's commands ran | Best effort |

The conversation-size item comes from the last `usage` record at the end of the session log (only the end of the file is read, and only when the file changed) and the auto-compact values in the settings files above. Watchtower only reads these files.

Session state is read from the files Claude Code writes in `~/.claude/sessions/`. If you use a hook that writes `<first 12 hex of sha256(session id)>.pending` files when an approval prompt appears, point `attentionMarkerDir` at that folder for an extra "waiting for you" signal.

## Privacy and what is written

- **It reads** `~/.claude/projects`, `~/.claude/sessions` and `~/.codex/sessions`, and runs `git` in your repositories (`git log`, `git status`, `git show`). The plan usage item reads Claude Code's saved usage in `~/.claude.json` and the end of the latest Codex log. The MCP Servers view also reads `~/.claude.json`, the project's `.mcp.json` and `.claude/settings*.json`, and `~/.codex/config.toml`, keeping only server names, types and on/off settings.
- **It keeps** its own files in VS Code's private storage for this extension: a read cache, the list of archived sessions, the files you silenced for overlap warnings, and an index of the messages you typed (for the conversation search).
- **Groups** (names, members, roles, the linked memo file and the linked task list file) are kept in the same private storage. A memo file you create from a board goes either there or, only if you choose it, to the place you pick in your project; a memo file or task list file you link is only read.
- **It writes outside that storage only when you ask it to**: renaming a session appends one title line to that session's log, a session started with the model arrow next to New session gets its `entrypoint` lines changed from `sdk-cli` to `cli` and one title line (only that new session's log), *Hand off* makes `~/.claude/session-watchtower/handoff/` (only you can open it) for the note the old session writes, with a group's orchestration switch on, `~/.claude/session-watchtower/bin/wt-orch` the requests, task lists and the list of group leads under `~/.claude/session-watchtower/orch/` are written and each worker the leader opens is made like a session with a picked model, the lead hooks go into the folder's `.claude/settings.local.json` when you add them, an MCP switch changes this folder's `disabledMcpServers` list in `~/.claude.json` as Claude Code does it, and a Codex MCP switch changes the server's `enabled` line in `~/.codex/config.toml`. Your project files are never changed.
- **Network.** The extension makes no network requests to other computers and collects no telemetry. With a phone board, it asks `127.0.0.1` whether the board is running, and runs the board's own `cli.js pair` when you ask for a link. Three features run Claude Code's own commands, which do connect: *Check status* in the MCP Servers view (`claude mcp list`, connects to your MCP servers), the usage re-check (`claude -p /usage`, asks Anthropic for your usage) and a new session with a picked model or a worker opened by a leader (`claude -p --model …`, sends one short message to that model; for *Hand off*, that message also carries the handoff note). *Hand off* first runs `claude -p --resume <session> --fork-session --no-session-persistence`, which sends the old conversation once more to its model to get the note (no new session is saved). The extension never reads your Claude login.

## Requirements and limitations

- Claude Code must run on the same machine as the extension. Over Remote-SSH the extension runs on the remote host automatically.
- It relies on Claude Code's internal, undocumented file formats. A Claude Code update may break parts of it. Opening a conversation uses an internal Claude Code command (tested with Claude Code 2.1.322).
- **Guesses (`?`).** Files changed by scripts are found by their modification time: only inside a git repository, only while they are uncommitted and not git-ignored, and only the last change of each file. Another session, or you, may have saved the file while the command ran, so they stay marked as guesses.
- **"Being edited right now."** Edit tools finish in well under a second, so the spinner is shown for 30 seconds after a change while the session keeps working.
- **"May be stuck."** A command that runs for a long time without output looks the same as a stuck session.
- **"Background task cut."** When a window reloads, the Claude sessions in it restart and their background commands, monitors and agents stop. Claude Code then adds a note to the session, but a session that was idle does not start a new turn for it and stays stopped until someone writes to it. The mark goes away when the session answers again. A task stopped on purpose is not marked.
- **Explorer marks.** They appear a few seconds after the edit starts (the logs are checked every `pollSeconds`) and stay for 30 seconds after the last change. Only files inside the folder open in this window are marked. A Codex session is noticed within a minute when no Claude Code session is working in this folder and the side bar is hidden.
- **Groups.** Roles and members are matched by session ID. After `/clear` the new conversation takes over the old one's place, role, lead badge and name (Claude Code's own note in the new conversation saying which conversation it was cleared from, even when the old one has been opened again in another tab; for older Claude Code versions, the same Claude Code process switching to a conversation that starts with `/clear`, or, if no window saw the switch, a `/clear` conversation in the same folder that starts within seconds of the old one ending); the old one goes to Archived. Outside groups the new conversation is also listed under the old one's name (or its AI title) until you rename it; after `/clear <name>`, which Claude Code gives to the old conversation, the new one keeps the name from before. `/resume` into another conversation does not take over, and a conversation started with *New session* has to be added again. A session from another folder is listed on the board; clicking it opens the conversation in that folder's window. "Changes no session log explains" only looks at files changed within the time range, and it can miss a deleted file.
- **Shown in a tab.** Claude Code's tabs carry only the session name (cut to 24 characters and `…` when longer), so tabs are matched to sessions by name. When several sessions in this folder have the name, the running ones are marked, otherwise the most recent one. A conversation open in the Claude Code side bar instead of a tab is not marked.
- **Archive.** Sessions you archived or restored by hand inside Claude Code cannot be detected (Claude Code keeps that list private), and neither can its "unread" mark. If you archive by hand in Claude Code, set the archive time to something short such as 1 day so finished sessions leave the list here too. Sessions started by scripts through the SDK are left out of the list, as in Claude Code.
- **Search.** Your own messages (up to 2,000 characters each) and the session's final answer to each (up to 2,000 characters; answers in between are left out) are indexed, from Claude Code and Codex sessions (Codex review and sub-agent threads are left out). The index file is rewritten at most every 2 minutes; on about 4 GB of logs it is about 8 MB.
- **Which sessions changed this file** and the summaries only cover the selected time range.
- **Codex.** There is no list of running Codex sessions, so a Codex session counts as working only while its log changed in the last 90 seconds, and Codex sessions are shown only while their log changed inside the time range. A patch that the script builds at run time, or a script that failed after its patch was applied, is missed. Opening needs the `codex` command, and the Codex extension itself has no command to open a conversation by ID.
- **MCP servers.** The switches follow Claude Code's own `/mcp disable` storage as of Claude Code 2.1.323; a later Claude Code may store it differently. Plugin servers and claude.ai connectors appear only after a status check, because Claude Code fetches them when it starts. If `CLAUDE_CONFIG_DIR` is set for the extension, its `.claude.json` is used. Not tested on Windows.
- If the Sessions view says *There is no data provider registered* right after updating from 0.6.0, run **Developer: Reload Window** once.
- The interface is in English and switches to Korean automatically when VS Code's display language is Korean.

## Settings

All settings start with `claudeSessionChanges.`

| Setting | Default | Meaning |
|---|---|---|
| `lookbackHours` | 24 | How many hours of changes the Changed files view shows. Decimals work (0.5 = 30 minutes); the clock button also offers 10 to 50 minutes. |
| `showShellGuesses` | true | Show files that are only guesses (`?`). |
| `hideScratchpadFiles` | true | Hide Claude's throwaway scratchpad files (git worktrees inside it stay visible). |
| `includeSubagents` | true | Include files changed by subagents under their parent session. |
| `pollSeconds` | 5 | How often to check for new log lines. |
| `statusBar` | true | Show the status bar summary. |
| `usageStatusBar` | true | Show Claude Code and Codex plan usage in the status bar. |
| `phoneBoard.enabled` | false | Run the phone board inside Watchtower on this computer (127.0.0.1). Per computer. |
| `phoneBoard.port` | 5290 | Port of the built-in phone board. |
| `phoneBoard.label` | (computer name) | Name at the top of the phone board. |
| `phoneBoard.pushDelaySeconds` | 60 | How long a session waits for you before the phone gets a content-free notification. 0 = off. |
| `phoneBoard.ports` | 5290, 5291 | Ports where a separately installed, already running phone board is looked for. |
| `phoneBoard.folder` | (empty) | Folder of a separately installed session-board. Empty = `~/tools/session-board` when it exists. |
| `usageRefreshMinutes` | 15 | While you use Claude, have Claude Code re-check the usage this often (0 = never). |
| `notifyWaiting` | true | Notify when a session in this folder starts waiting for you. |
| `notifyOverlap` | true | Notify when a session changes a file that another session also changed. |
| `overlapIgnore` | Claude's memory folder | Glob patterns of files that never get an overlap warning. |
| `newSessionTool` | claude | What **New session** opens: `claude` (Claude Code) or `codex` (Codex). |
| `notifyStuckMinutes` | 10 | Notify when a working session has written nothing new for this many minutes (0 = off). |
| `explorerMarks` | true | Mark the file a session is editing right now in the Explorer and on editor tabs. |
| `boardPageSize` | 20 | Rows per page in Instructions and results on group boards. |
| `sessionDetails` | true | Show the second line under each session. Turn off for a compact list. |
| `contextSize` | true | Show the conversation-size item in the status bar (and the size in each session row's tooltip). |
| `contextSizeScope` | workspace | Which open sessions the conversation-size item counts: `workspace` (only sessions started in this window's folders) or `all`. |
| `archiveAfter` | Same as Claude Code | When a quiet session moves to Archived: same as Claude Code, 1 to 30 days, or never. |
| `sessionListDays` | 90 | List this folder's sessions from the last N days even when they are not running (0 = only running sessions and sessions with changes in the time range). |
| `hideProgramSessions` | false | Hide sessions that a program ran (`claude -p` or the Agent SDK) from the Sessions view, as Claude Code's own list does. Sessions in a group or open in a terminal stay visible. |
| `includeCodex` | true | Also show Codex sessions. |
| `attentionMarkerDir` | `~/.cache/claude-attention` | Folder of approval-hook marker files (empty = off). |

## Commands

Available from the Command Palette under **Watchtower**, and from the menus mentioned above.

| Command | What it does |
|---|---|
| Phone board: make a link for my phone | QR code, link and code for opening your phone board (also the phone button in the Sessions view). |
| Phone board: open it in this computer's browser | Opens the same board in this computer's browser and connects the browser if needed (also the computer button in the Sessions view). |
| Phone board: turn on or off | Turns the built-in phone board on (it asks first) or off. |
| Phone board: disconnect all phones and browsers | Cancels every connected phone and browser of the built-in board (asks first). |
| New Claude Code session with a model you pick | Pick a model and a name, start the conversation with that model and open it (also the arrow next to **New session** and the view's `…` menu). |
| Re-check Claude plan usage now | Have Claude Code fetch your current usage (also a click on the usage item). |
| Check MCP server status | Open the MCP Servers view and check every server of this folder. |
| Start a team with a lead session | Copy a request that makes a session the lead: it recommends the team, creates the team board and then takes reports and gives instructions. |
| New group / Open a group board / Rename a group / Delete a group | Work with groups (deleting a group leaves its sessions as they are). |
| Search conversations | Find a session by what you wrote in it or what it answered. |
| Which sessions changed this file? | List the sessions that changed the current or selected file. |
| Copy a summary of all sessions' changes in this folder | Markdown summary on the clipboard. |
| Choose when sessions move to Archived | Pick the archive time. |
| Warn about overlapping edits for every file again | Forget the files you silenced. |
| Change time range | How far back the Changed files view looks. |
| Show open sessions only / Show all sessions | Filter the Changed files view. |
| Refresh | Read the logs again now. |

## Development

No build step and no dependencies. Run the tests with `npm test` (Node 20 or newer). They use a fake home folder with made-up session logs and a stub of the VS Code API, so they never read your real `~/.claude`.

`npm run shot` (Linux) takes the real screenshots used in this page: it starts desktop VS Code on a virtual display (Xvfb) with the extension and made-up demo sessions, and writes pictures to `.shots/`. Scenes: `side`, `toasts`, `search`, `file`, `review`, `summary`, `explorer`, `tabs`, `groups`, `roles`, `fold`, `roster`, `mcp` and `gif`, for example `npm run shot -- side light`. It needs desktop VS Code, `xvfb-run`, ImageMagick and Python 3 with Pillow.

## Feedback and contact

Questions, bug reports and ideas are welcome: **k4858678@gmail.com**, or open an issue on GitHub.

## 한국어 요약

Claude Code 세션을 여러 개 돌릴 때 **어느 세션이 일하는 중이고, 어느 세션이 멈춰서 나를 기다리고, 어느 세션이 어떤 파일을 바꿨는지**를 옆 창 하나에서 봅니다. 대장 세션 하나가 일꾼 세션을 열고, 일을 맡기고, 닫게 해서 대장 창 하나만 보고 일할 수도 있습니다.

이름은 0.55.1부터 **Watchtower: Sessions & Orchestration for Claude Code**입니다(전 Session Watchtower for Claude Code). 확장 ID(`kms-labs.session-watchtower`)·설정·저장된 데이터는 그대로입니다.

- **세션 상태 창**: 지금 탭에 띄워 둔 대화(탭 묶음마다 앞에 보이는 탭)는 바탕색과 왼쪽 막대로 따로 보입니다. 이 폴더의 세션마다 상태(작업 중·기다림·방금 끝남·쉼·꺼짐), 지금 하는 일, 변경 규모가 나옵니다. 실행 중이 아니어도 나오고, 다른 폴더 세션은 아래에 묶여 나오고, 누르면 그 폴더의 VS Code 창이 앞으로 나와 그 창에서 대화가 열립니다(그 폴더 창이 없으면 새 창을 열지 먼저 묻습니다).
- **변경 파일 창**: 세션이 바꾼 파일과 줄 수가 나오고, 누르면 비교 화면이 열립니다. 지금 고치는 파일에는 초록 회전 표시가 붙습니다. 색은 git과 같습니다: 초록 A 새 파일, 노랑 M 수정, 빨강 D 지워짐, 회색 ? 추정.
- **파일 탐색기에도**: 세션이 지금 고치는 파일은 VS Code 파일 탐색기와 편집기 탭에서 도는 배지와 초록 이름으로 보입니다. 그 파일이 든 폴더에는 초록 점이 붙습니다.
- **알림**: 세션이 승인이나 답을 기다릴 때, 두 세션이 같은 파일을 고쳤을 때, 작업 중인 세션이 10분 넘게 조용할 때, 창을 다시 불러오는 등으로 세션이 다시 시작되며 백그라운드 작업이 끊겼는데 그 뒤 답이 없을 때 알려 줍니다(목록에도 "끊긴 작업"으로 보임).
- **찾기**: 내가 세션에 쓴 말로 세션을 찾고, 파일을 우클릭해 그 파일을 고친 세션을 봅니다.
- **그룹과 보드**: 함께 일하는 세션(감시·개발·배포 등)을 그룹으로 묶고 역할을 붙입니다. 처음 시작할 때는 "대장 세션으로 팀 꾸리기" 요청 글을 새 세션에 붙여 넣으면 그 세션이 대장이 되어 팀 구성 추천, 협업 보드 만들기, 세션별 첫 지시, 보고받고 지시하기를 맡습니다. 역할 꼬리표는 이름표라서, 보드의 "역할 안내"를 그 세션에 붙여 넣어야 세션이 자기 역할과 함께 일하는 규칙을 압니다(처음 쓰는 프로젝트도 그대로 쓸 수 있음). 그룹 보드 한 화면에서 기다리는 세션, 세션별 현황(커밋 안 한 파일 포함), 세션 기록으로 설명되지 않는 변경, 내가 한 말(시각과 함께 복사), 공유 메모 파일을 봅니다.
- **정리**: 보관함, 세션 이름 바꾸기(이 창 탭에 열린 대화는 Claude Code 자기 이름 바꾸기 칸을 띄워 탭 이름까지 바꿈), 변경 요약을 마크다운으로 복사.
- **모델 골라 새 세션**: "새 세션" 옆 작은 화살표를 누르고 모델(Opus·Sonnet·Haiku·Fable·직접 입력)과 이름을 고르면, 기본 모델은 그대로 둔 채 그 모델로 새 대화를 엽니다. 이 폴더에서 `claude -p --model <모델> --session-id <새 ID>`를 한 번 돌려(짧은 첫 말 한 줄, 도구·MCP 없이) 세션을 만들고 패널에서 엽니다. 패널은 그 세션의 모델로 이어 갑니다. 첫 답 한 번은 사용량에 들어갑니다(모델에 따라 몇 센트 ~ 약 0.5달러). Claude Code는 `claude -p`로 만든 대화를 목록에서 빼고 ID로도 못 여므로, 그 새 대화 기록에 한해 `"entrypoint":"sdk-cli"`를 `"cli"`로 바꾼 뒤 엽니다. effort는 그 모델에 저장한 값(`/effort`)을 따릅니다.
- **대장 오케스트레이션(기본 꺼짐)**: 그룹 안에서만 씁니다. 그룹을 만들고 대장을 정한 뒤, 그룹 줄 오른쪽의 "오케스트레이션" 스위치를 켭니다(초록 = 켜짐, 왼쪽 숫자는 열린 일꾼 수). 일꾼은 그 그룹의 대장만 열 수 있고, 구성원·일꾼·그룹 밖 세션은 바로 이유를 듣습니다. 대장 없는 그룹은 켤 수 없습니다. 켜면 대장 세션이 `wt-orch` 명령(`~/.claude/session-watchtower/bin/wt-orch`)으로 일꾼 세션을 스스로 열고, 다시 맡기고, 닫습니다. `wt-orch open --model sonnet --title "조사 일꾼" --role "조사" --task "README 설정 목록 뽑기"`는 그 모델로 새 대화를 만들어 대장 폴더가 열린 VS Code 창의 탭으로 열고(새 창은 열지 않음. 새 탭은 일꾼이 뜨는 동안 앞에 보이다가, 일꾼이 뜬 뒤 열기 전에 보던 탭(대장 탭·파일 등)으로 돌아감. 그사이 다른 탭으로 옮겼으면 그대로 둠. 보던 일꾼 탭을 대장이 닫으면 아직 안 본 새 일꾼 탭이 아니라 그 앞에 보던 탭으로 감), 그 그룹에 대장이 정한 역할(없으면 "일꾼")로 넣고, 할 일과 함께 대장별 장부에 적은 뒤 SendMessage 주소를 알려 줍니다. 역할은 대장이 `wt-orch role`로 바꾸고, 일꾼에게 배포·대장 역할은 줄 수 없습니다. 폴더에 `CLAUDE.md`가 없으면 대장에게 짧은 프로젝트 안내부터 쓰라고 알립니다. `wt-orch help`에는 첫 메시지 견본(역할·목표·할 일·완료 기준·먼저 읽을 파일·이미 정한 것·하지 말 것·보고 방법)이 있습니다. 열 때 `--message-file <파일>`(또는 `-`로 표준 입력)을 주면 첫 메시지가 일꾼의 첫 질문에 실리고(대장이 쓴 글이라는 표시와 보고 방법이 함께 붙음), 대장이 SendMessage로 "Start."를 보내면 일을 시작합니다. 일꾼은 끝날 때 인계 파일을 쓰고 `--handoff <파일>`로 보고하며, 인계 파일이 없으면 `close`가 거절합니다(`--no-handoff`로 넘길 것이 없다고 밝히면 닫힘). 그룹 보드의 "일꾼과 할 일"에 일꾼·역할·모델·상태·인계 파일과 할 일·결과가 보입니다. 지시와 끝 보고는 Claude Code의 SendMessage로 하고(`notify_when_idle: true`면 일꾼이 멈출 때 대장이 깨어남), 일꾼은 `wt-orch report done|failed|blocked "결과"`로 장부에 적습니다. `wt-orch list`·`assign`·`close`가 있고, `close`는 그 일꾼의 탭을 모두 닫으며(세션 목록에서 다시 열면 탭이 둘이 됨) 그래도 남으면 그렇다고 알리고, 이미 닫힌 일꾼에 다시 하면 남은 탭만 닫습니다. 닫으면 그룹과 보드 일꾼 칸에서 빠지지만(결과·인계 파일은 할 일 카드에 남음) 파일·worktree·브랜치는 남고, `wt-orch report` 없이 닫힌 일은 실패가 아니라 "보고 확인 필요"로 남아, 대장이 일꾼의 메시지를 보고 `wt-orch report done|failed|blocked "결과" --task <번호>`로 결과를 적습니다(글을 한 번도 받지 않은 일꾼, 곧 시험으로 열었거나 잘못 연 일꾼의 일은 장부에서 지움). 일꾼이 아직 일하는 중이면 `close`가 80초까지 기다렸다 닫습니다. 대장이 닫기를 잊어도, 맡은 일을 모두 끝(done)으로 보고하고 인계 파일까지 남긴 일꾼은 10분 쉬면 Watchtower가 닫습니다(실패·막힘으로 보고했거나, 사용자가 그 탭을 보고 있거나, 새 일을 받았거나, 같은 이름의 다른 세션이 떠 있으면 두고 봄). 대장이 연 일꾼은 보드 표에 적혀 있어도 "보드 표에만 있는 세션"으로 알리지 않습니다. 하는 중인데 일꾼이 보고 없이 10분 넘게 쉬거나 꺼지면 보드에 경고가 붙고, 대장의 다음 `wt-orch` 명령 결과 맨 위에 "Stalled:" 줄이 나옵니다. 일꾼마다 대화 크기(답할 때마다 다시 읽는 양, 상태 표시줄과 같은 기준)와 그 일꾼이 쓴 토큰(하위 에이전트 포함, 닫힌 일꾼도. 할 일 카드에도 붙어 일 하나에 든 값을 볼 수 있음, 마우스를 올리면 새 입력·캐시 읽기·출력)도 보이고, 그 세션의 첫 답보다 10만 넘게 커지면(새 세션은 첫 답이 이미 7만 ~ 10만) 노란색이 되며 대장 명령 맨 위에 "Large:" 줄(하던 단계가 끝나면, 단계 중간이 아니라, 인계 파일을 쓰게 하고 남은 일을 새 일꾼에게 넘기라는 안내)이 나옵니다. `wt-orch help`는 큰 일을 단계(조사·수정·시험 서버 확인·기록)로 나눠 단계마다 일꾼을 쓰고, 대장은 일꾼의 결과 파일·로그를 직접 열지 말고 필요한 줄을 일꾼에게 물으며, 기록만 하는 일에는 필요한 사실(번호·시각·사용자 승인 문장·결과 파일 경로)을 첫 메시지에 넣으라고 안내합니다. `wt-orch list`는 대장 자신의 크기도 보여 줍니다. 권한 질문 등으로 사용자를 기다리는 일꾼은 "Waiting:" 줄로 탭 이름과 함께 알리고, 사용자가 일꾼 탭에서 직접 말하면 일꾼이 그 내용을 한 줄로 대장에게 전합니다(대장 창만 봐도 되게). 폴더에서 명령 팔레트의 "Watchtower: 대장 자동 깨우기와 규칙 지키기"를 한 번 고르면(오케스트레이션 스위치를 켤 때도 묻고, 이미 켜 둔 그룹의 대장 폴더에 훅이 없으면 폴더마다 한 번 물으며, 그룹 보드에는 넣을 때까지 경고와 "훅 넣기" 단추가 보임) 그 폴더의 `.claude/settings.local.json`에 훅 셋이 들어갑니다. 첫째는 대장의 대화가 압축된 직후 규칙·명령 경로·열린 일꾼을 다시 알려 주고, 둘째는 대장이 일을 하위 에이전트에 맡기려 하면 막고 일꾼을 열라고 알려 줍니다(찾기만 하는 Explore·web-fetch·claude-code-guide는 됨, 일꾼 자리가 다 찼고 모두 일하는 중이면 다른 하위 에이전트도 됨, 대장이 아닌 세션은 그대로). 셋째는 대장의 턴이 끝날 때마다 Claude Code가 `wt-orch hook-stop`을 뒤에서 돌리고, 일꾼이 사용자를 기다리기 시작하거나 일이 멈추는 순간 쉬고 있던 대장을 깨워 어느 탭을 열지 알리게 합니다(같은 일로는 한 번만 깨움, 다른 설정·훅은 그대로, 같은 명령으로 뺌. Claude Code 2.1.327 이상에서만 넣고, git이 그 파일을 무시하지 않으면 커밋되지 않는 `.git/info/exclude`에 한 줄 더하며, git이 그 파일을 추적하면 넣지 않음). 훅이 없으면 대장이 `wt-orch watch`를 백그라운드로 돌려 두고 깨어날 때마다 다시 걸며, 둘 다 없으면 대장 명령에 "Watch: not running" 줄이 나옵니다. 파일을 고치는 일꾼은 `--worktree`로 열면 Claude Code의 `-w`로 새 git worktree(`.claude/worktrees/orch-<번호>`, 브랜치 `worktree-orch-<번호>`, 원격 기본 브랜치가 아니라 대장 폴더의 지금 커밋에서 만듦)에서 시작해 서로 덮어쓰지 않습니다(git이 무시하는 파일은 worktree에 없으므로 읽기·측정만 하는 일꾼은 그냥 엶, 병합은 대장 몫). 어제 이전에 끝난 일은 "지난 일"로 접힙니다. 대장마다 일꾼 3개까지, 일꾼은 일꾼을 못 열고, 사용량으로는 막지 않습니다(`orchestration.usageLimitPercent`를 90처럼 정하면 그 % 이상에서 새로 열지 않음). 일꾼의 권한 질문은 사용자가 답합니다. 사용자는 일꾼 탭을 보고 직접 말을 걸 수 있습니다.
- **다른 세션에 대화 보여 주기**: 세션 줄의 링크 단추를 누르면 그 세션의 최근 대화(말 80개, 300줄까지)를 `~/.claude/session-watchtower/shared/`에 마크다운 파일로 쓰고, 그 파일을 읽어 달라는 한 줄을 복사합니다. 다른 세션 입력창에 붙여 넣으면 그 세션이 파일을 읽습니다. 비밀값은 가리고 도구 결과는 뺍니다. 파일은 나만 읽을 수 있고(권한 600), 같은 세션을 다시 공유하면 덮어씁니다. 같은 컴퓨터의 세션만 그 경로를 읽을 수 있습니다.
- **바깥에서 열기**: 데스크톱 알림 같은 다른 프로그램이 `vscode://kms-labs.session-watchtower/open?title=…` 주소로 그 세션의 대화를 열 수 있습니다.
- **Codex** 세션도 함께 나옵니다.
- **상태 표시줄 대화 크기**: 아래 상태 표시줄의 사용량 오른쪽에 이 창의 작업 폴더에서 연 세션 중 가장 많이 찬 값(예: 💬 84%)이 나옵니다(설정 `contextSizeScope`를 `all`로 바꾸면 모든 폴더의 열린 세션). 마우스를 올리면 세션마다 막대·%·`245k / 300k`를 많이 찬 순으로 표로 보여 주고, 누르면 골라서 엽니다. 첫 답보다 10만 넘게 커진 열린 세션이 있으면 노란색이 됩니다(Codex처럼 첫 답을 모르는 세션은 80%를 넘을 때). 끝난 세션은 뺍니다(옛 기준 시절에 끝난 대화를 지금 기준과 비교하면 195%처럼 잘못 경고하기 때문). 값은 마지막 응답에 들어간 토큰(새 입력 + 캐시 쓰기 + 캐시 읽기 + 출력)을 그 세션이 자동 압축될 지점과 비교합니다. 사람마다 다르므로 Claude Code 공식 문서 순서대로 찾습니다: ① 설정 파일 `env`의 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` ② 관리 설정 → 프로젝트 `.claude/settings.local.json` → `.claude/settings.json` → `~/.claude/settings.json`(한 파일 안에서는 `/autocompact`로 모델마다 저장한 값이 맨 위 `autoCompactWindow`보다 먼저) ③ 아무 설정이 없으면 모델 기본값(1M 창 모델은 약 967k, 그 밖은 200k). 어느 값도 모델 문맥 창을 넘지 않고, 실행 옵션 `--autocompact`와 셸에서 내보낸 변수는 알 수 없습니다. 세션 창의 세션 줄에 마우스를 올리면 `대화 크기 236k / 300k (79%)`와 그 기준을 어디서 가져왔는지 나옵니다. Codex 세션은 Codex의 자동 압축 지점과 비교합니다: `~/.codex/config.toml` 맨 위 `model_auto_compact_token_limit`가 있으면 그 값, 없으면 모델 문맥 창의 90%(추정. 이 컴퓨터의 Codex 압축 169번 중 156번이 272k의 90%인 245k 전에 일어남). `/compact`(직접·자동) 직후 다음 응답이 올 때까지는 옛 숫자 대신 `약 105k / 300k (추정)`처럼 어림값이 나옵니다. 요약 크기에, 그 세션의 지난번 압축에서 잰 '요청마다 함께 가는 몫'을 더한 값입니다(이 컴퓨터의 압축 308번에서 95%가 7.8k 안쪽). 세션의 첫 압축은 잴 기준이 없어 `압축됨 · 다음 답에서 갱신`이 나옵니다. 다음 응답부터 실제 숫자가 나오는데, 요약 크기까지 내려가지는 않습니다. 지시문·도구 목록·메모리 파일이 요청마다 함께 가기 때문입니다(이 컴퓨터에서 압축 뒤 첫 응답은 약 90k ~ 130k). 설정 `contextSize`(설정 화면에서 "Context Size" 검색)로 끄고 켭니다.
- **첫 답보다 커진 만큼·식음·넘기기**: 새 세션도 빈 상태로 시작하지 않습니다. 첫 답에 이미 지시문·도구 목록·메모리 파일이 실립니다(이 컴퓨터에서 약 4만 ~ 11만). 그래서 색은 대화가 그 세션의 첫 답보다 얼마나 커졌는지로 정합니다: +5만 미만 초록, +5만부터 노랑, +10만부터 빨강(대장 명령의 "Large:" 줄과 같은 선). 세션 창에서 노랑·빨강 줄에는 셋째 줄에 막대와 함께 `168k · 시작보다 +127k`처럼 크기와 늘어난 양이 나옵니다(막대 끝 +15만, 눈금 +5만·+10만). 둘째 줄의 "지금 하는 일"이 잘리지 않게 따로 둔 줄입니다. 마지막 답이 1시간 넘은 줄에는 "식음"이 붙습니다. Claude Code의 프롬프트 캐시가 1시간이라 다음 답은 대화 전체를 더 비싼 캐시 쓰기 값으로 다시 보내기 때문입니다. 빨강이거나 식은 줄에는 그 막대 줄 끝에 "넘기기" 단추가 나옵니다(오케스트레이션을 켠 그룹의 대장과 대장이 연 일꾼은 빼고, 까닭은 줄 툴팁에 나옴). 누르면 그 대화의 복제본을 뒤에서 돌려(`claude -p --resume <세션> --fork-session --no-session-persistence`, 같은 모델, 읽기만 하는 plan 모드, 훅 끔) 인계 글(목표, 사용자가 정한 것의 원문, 끝난 일, 남은 일, 주의할 점, 먼저 읽을 파일)을 받아 `~/.claude/session-watchtower/handoff/<세션>.md`에 저장합니다. 복제본은 저장되지 않고 옛 기록 파일도 그대로이며, 같은 모델·도구라 옛 세션의 프롬프트 캐시를 탑니다(실측: 121k 대화에서 캐시 읽기 121k·쓰기 2k, 10초). 복제가 실패하면 예전 방식(요청 글을 복사해 옛 세션에 붙여 보내기)을 고를 수 있습니다. 그다음 같은 계열의 최신 모델로 새 세션을 만들어(Opus 5.5 대화는 Claude Code의 `opus`가 가리키는 판으로 이어짐)(첫 메시지에 인계 글과 옛 기록 경로를 넣음) 열고, 그룹 자리·역할·대장 지위를 새 세션으로 옮깁니다(이름은 "<옛 이름> (2)"이고 넘길 때마다 (3), (4)로 올라감. 이름이 달라야 옛 탭을 가려 닫을 수 있음. 협업 보드 표에서는 옛 줄과 같은 세션으로 봄). 예전 방식에서는 인계 파일을 30분까지 기다립니다. 작업 중인 세션, worktree 세션, 대장이 연 일꾼(대장이 `wt-orch`로 넘김), 오케스트레이션이 켜진 그룹의 대장은 넘기지 않습니다. 승인이나 답을 기다리는 세션(넘긴 뒤 그 세션에 답하면 옛 세션도 새 세션과 함께 계속 일함)과 백그라운드 작업이 아직 돌 수 있는 세션은 먼저 묻습니다. 인계 글을 받는 데 옛 대화 크기로 한 번 답하므로, 아끼는 것은 그 뒤 새 세션의 답마다입니다.
- **쓴 토큰**: 세션 줄에 마우스를 올리면 그 세션이 시작부터 쓴 토큰이 하위 에이전트까지 합쳐 나옵니다. 새로 읽음(캐시에 새로 쓴 몫 포함)·캐시로 다시 읽음·출력 세 몫이고, 응답마다 한 번씩 셉니다. 그룹 머리에는 목록에 보이는 구성원과 대장이 닫은 일꾼의 합계가 나오고(마우스를 올리면 세 몫과 닫힌 일꾼 수), 대장·일꾼 구성과 따로 쓰는 세션 몇 개를 비교할 때 씁니다. 열린 세션과 그룹 구성원만 세고, 큰 기록은 뒤에서 나눠 읽으며 그동안 "아직 세는 중"이 붙습니다. Codex 세션은 세지 않습니다.
- **요금제 사용량**: 상태 표시줄 오른쪽에 Claude Code·Codex 한도를 몇 % 썼는지(예: `Claude 83% · Fable 21% · Codex 23%`) 보여 줍니다. Fable처럼 모델마다 따로 있는 주간 한도도 따로 나옵니다. 마우스를 올리면 칸별 값, 초기화 시각, 모델이 주간 한도의 몇 %까지 쓸 수 있는지, 이번 주 사용 비율, 몇 분 전 값인지가 나옵니다. Claude는 Claude Code가 `~/.claude.json`에 받아 둔 값이고, Claude를 쓰는 동안 15분마다 Claude Code 자신의 명령(`claude -p /usage`, 모델을 부르지 않음)으로 다시 확인하게 합니다. 누르면 바로 확인합니다. 확장은 로그인 정보를 읽지 않습니다. Codex는 마지막 Codex 기록의 값입니다. 세션 숫자도 사용량 바로 옆(오른쪽)에 있습니다. 인터넷에 묻지 않고, 두 파일의 크기·시각만 보다가 바뀌었을 때만 읽어서 CPU를 거의 쓰지 않습니다.
- **휴대폰 보드(내장, 기본 꺼짐)**: "휴대폰 보드: 켜기·끄기"로 켜면 이 컴퓨터에만(127.0.0.1:5290) 보드가 열리고, 휴대폰으로 열 QR·링크·코드(10분, 한 번만)와 Tailscale 설정 순서를 보여 줍니다. 순서: ① 휴대폰과 이 컴퓨터에 Tailscale을 깔고 같은 계정으로 로그인 ② 켜기 ③ 패널의 serve 명령 실행("터미널에서 실행" 단추, Windows는 `& "C:\Program Files\Tailscale\tailscale.exe" serve --bg 5290`) — 처음 한 번은 나오는 login.tailscale.com 주소에서 HTTPS certificates를 켜고 Funnel은 끔 ④ "새 링크 만들기" → https 링크의 QR을 휴대폰으로 찍기. 준비가 안 됐으면 패널이 다음 할 일을 표시하고 휴대폰 QR은 숨깁니다. 휴대폰은 각자의 Tailscale(`tailscale serve`)로 들어오고, 인터넷에 여는 Funnel은 쓰지 않습니다. 기기는 일회용 코드로만 연결되고 "연결된 휴대폰·브라우저 모두 끊기"로 한 번에 끊습니다. 창이 여러 개면 한 창만 보드를 맡고, 그 창이 닫히면 다른 창이 넘겨받습니다. 세션 창의 컴퓨터 단추는 같은 보드를 이 컴퓨터 브라우저로 엽니다. 따로 설치한 session-board가 이미 돌면 그것을 씁니다.
- **대장이 스스로 역할 나누기**: 그룹마다 팀 명단 파일(세션 이름·도구·상태·메시지 주소·역할·들어오고 빠진 기록)을 확장 저장소에 쓰고 그룹이 바뀔 때마다 새로 씁니다. 대장의 "역할 안내"에 명단 경로와 규칙(새 세션에 역할과 첫 지시, 빠진 세션의 일 나누기, 보드 표에 역할 적기, 메시지 주소로 직접 알리기)이 들어갑니다.
- **보드 목차 접기**: 그룹 보드의 나를 기다리는 것·세션·지시와 결과·공유 메모 제목을 누르면 접히고, 그룹마다 기억합니다.
- **MCP 서버 창**: 이 폴더에서 Claude Code가 쓰는 MCP 서버(직접 추가·이 폴더·프로젝트 `.mcp.json`·플러그인·claude.ai 커넥터)와 Codex 서버를 봅니다. "상태 확인"은 누를 때만 `claude mcp list`를 실행합니다(서버마다 한 번 붙어 보고 로컬 서버는 잠깐 실행). 스위치는 Claude Code의 `/mcp disable`과 같은 곳(`~/.claude.json`의 이 폴더 `disabledMcpServers`)에 써서 **이 폴더에서만** 끄고 켭니다. 새로 여는 세션부터 적용되고, 알림과 창 맨 위에 "되돌리기"가 있습니다. 명령·주소·환경 변수 값은 화면에 나오지 않습니다. Codex 서버도 끄고 켤 수 있습니다(`~/.codex/config.toml`의 `enabled`, 모든 폴더에 적용, 처음 바꿀 때 원본을 `config.toml.watchtower-backup`으로 남김).

프로젝트 파일은 건드리지 않고, 기록은 이 컴퓨터 밖으로 나가지 않습니다(MCP "상태 확인"을 누르면 Claude Code 프로그램이 서버에 접속하는 것은 예외). 세션 이름을 바꿀 때 그 세션의 대화 기록 끝에 제목 한 줄을 덧붙이고, MCP 스위치를 누를 때 `~/.claude.json`의 이 폴더 항목 한 칸을 바꿉니다(둘 다 Claude Code가 하는 방식과 같습니다).

문의·버그 제보·아이디어: **k4858678@gmail.com**
