# Changelog

## 0.64.3

- `wt-orch help` now tells the lead more exactly which model to open a worker with. It only named searching, listing and copying for Sonnet, so leads opened almost every worker with Opus. Running existing tests, reading and summing up material, and recording finished work are now listed for Sonnet too. Finding out why something fails, every review, and any work on real equipment or a live server stay with Opus. Leads that are already running are told to read the guide again the next time they use `wt-orch`.

## 0.64.2

- If a group already had orchestration on when you updated, nothing told you that its folder lacked the new lead hooks. Watchtower now asks once per folder, in the window that has the lead's folder open, whether to add them. The group board shows a warning with an *Add the hooks* button until all three hooks are there. Nothing is written until you choose it, and neither appears when Claude Code is older than 2.1.327.

## 0.64.1

- The lead may use a subagent while every worker place is taken by a worker that still has work, so it no longer has to wait or do the work itself. If one of those workers has finished its tasks and is idle, the lead is told to close it or give it the task instead. The lead tells you when it used a subagent.

## 0.64.0

- The lead of a group no longer drifts from workers to subagents. `wt-orch help` and the lead's role note now say it outright, and two new hooks keep it so: after the lead's conversation is compacted, Claude Code gives it the rules, the full path of `wt-orch` and its open workers again (a summary often dropped them), and when the lead tries to give work to a subagent (the Agent tool), the call is stopped and it is told to open a worker. Agents that only look things up (*Explore*, *web-fetch*, *claude-code-guide*) still work, and sessions that are not the lead of a group with orchestration on are not affected. Run **Watchtower: Wake the lead automatically** again in a folder that already has the older hook: it adds the two missing ones.
- `wt-orch open --message-file <file | ->` hands over the instructions with the open command. They go into the worker's first question, marked as written by the lead (not by you), with how to report added at the end. The worker starts when the lead sends "Start."
- A worker whose tasks are all reported *done* with a handoff file is closed after 10 idle minutes, so forgotten workers no longer hold a place. Failed or blocked tasks, a tab you are looking at and a worker with a new task are left alone.
- A worker closed without `wt-orch report` used to leave its task as *failed*, even when it had told the lead its result in a message. The task is now *check the report*, is not counted as blocked, and the lead can record the result with `wt-orch report ... --task <n>`.
- `wt-orch close` waits up to 80 seconds for a busy worker to end its turn instead of refusing at once. A worker that waits for you is still refused at once.

## 0.63.5

- New setting `hideProgramSessions` (off by default): hides sessions that a program ran (`claude -p` or the Agent SDK) from the Sessions view, including Archived, as Claude Code's own list does. Sessions you put in a group and sessions you have open in a terminal stay visible, and the files they changed still show in the Changed files view.
- A session whose log was read from its first line was not recognized as run by a program, so the phone board listed closed ones it meant to leave out. Logs are read once from scratch after this update.

## 0.63.4

- Clicking a session that a program had run (`claude -p` or the Agent SDK) opened an empty new conversation. Claude Code leaves these sessions out of its list and does not find them by ID either, so its tab starts a new one. They now continue in a terminal in the session's folder (`claude --resume`), and a second click brings that terminal forward instead of starting the conversation twice. All other sessions still open in a Claude Code tab.

## 0.63.3

- Pressing *Archive* several times in a row without moving the mouse could open a session instead of archiving it. The buttons of a row show only under the mouse, and after the list is drawn again the browser notices the row under a still mouse late, so the click went to the row. The list now shows the buttons of the row under the mouse as soon as it is drawn. A click on a row at the very spot where a button was just pressed no longer opens the session either (the buttons move sideways when the scroll bar disappears).

## 0.63.2

- *Hand off* starts the new session with the newest model of the same family. It used to pass on the old session's exact model ID, so a conversation on Opus 5.5 stayed on 5.5 after every hand-off. The copy that writes the handoff note still uses the old model, so it keeps reusing the old session's prompt cache. A session on a model outside the Claude families keeps its model ID.
- The board shows the model version (*opus 5.6* instead of *opus*). A worker shows the model it really runs on, not the alias it was opened with.

## 0.63.1

- The phone notification for a session whose turn just ended (the Stop hook's `dialog:done` marker) now says *finished* instead of *waiting for your answer*, and its text is the first line of the last answer (the heading in the first three lines, if there is one) instead of the name of the last tool. With session names hidden it says *Sessions that finished answering: n* when every waiting session finished. Permission prompts and real questions keep their old wording. The board page shows *Finished* for these sessions too.
- A phone notification could come minutes late. A Bash command with a web address in it (`https://huggingface.co/...`) was read as the network path `\\huggingface.co\...`, and Windows spent 20 to 44 seconds on each lookup, so one read of all sessions took up to 6 minutes and nothing was sent meanwhile. Addresses and network paths in commands are no longer looked up: a read of all sessions from scratch went from 388 seconds to 2.6 seconds on the test PC.
- The push delay now counts from the moment the session started waiting, not from when the board first noticed it, so a slow read no longer adds the delay again; with a 1-second delay the board decides about 1.1 seconds after the marker appears.
- Before sending a *finished* notification the board looks at the session's log again; if it grew after the marker (you already answered), the notification is dropped.

## 0.63.0

- Phone board notifications now say which session is waiting and its last line (the session title up to 60 characters and the last line up to 80), when *Session names in notifications* is on; otherwise they still show only the count. The text travels encrypted for that phone only (Web Push aes128gcm), so the push service cannot read it, and the phone shows it at once instead of first asking the board over Tailscale. The text is cut short and secrets are already masked. A phone subscribed before this version sends its keys the next time the board page is opened; until then it gets the old notification without text.
- A second waiting session within 30 seconds of the last notification waited up to 30 seconds for its own; the gap is now 5 seconds.
- These two changes were made in the copied board (`board/`) because the session-board repository could not be reached; `board/SOURCE.txt` lists the changed files and must be carried back to session-board.
- The phone board's push notification came 10 to 20 seconds late even with `phoneBoard.pushDelaySeconds` set to 1. The board looks at waiting sessions only when it reads them, every 10 seconds, so a new wait was seen up to 10 seconds late and the push waited for the read after the delay, another 10 seconds. The board now reads right after a waiting marker appears in `attentionMarkerDir` and once more when the push delay has passed. Reads that change no marker do not start another read.

## 0.62.9

- `wt-orch open` refused a fourth worker with *already has 3 open workers* even with `orchestration.maxWorkers` set to 4, while `wt-orch list` showed *3/4*. The command checked against the default before asking the extension; it now uses the limit the extension last wrote for that leader, and the extension still makes the final check.

## 0.62.8

- *Hand off* names the new session *<old name> (2)*, then *(3)* and so on, instead of *<old name> (continued)* every time. With the same name twice, the *Close the old tab* button could not tell the two tabs apart and asked you to close it by hand. A number at the end of a name without brackets (*comibot-3*) is left alone, and the team board still matches the new session to the old row.

## 0.62.7

- `orchestration.maxWorkers` now goes up to 4 (the default stays 3). More workers cost more plan usage, and the leader has more reports to read, so raise it only when the leader keeps up. `wt-orch list` shows the limit the extension last applied to that leader instead of the fixed 3.

## 0.62.6

- Other warnings that answer something you just did also show as a dialog in the middle of the window: renaming a session, sharing a conversation, making a memo file, opening a file, starting a session, the lead wake-up hook, the phone board link, and the MCP switches. Warnings that come up on their own (two sessions changed the same file, a background task was cut, a session looks stuck, the deploy role moved) and errors from saving shared state stay in the corner, so they do not interrupt you while you work.

## 0.62.5

- When a hand-off is refused (the session is working, orchestration is on, and so on) or fails (the note could not be written, the new session could not start), the reason now shows in a dialog in the middle of the window. A corner notification hid itself in the notification center after a few seconds and was easy to miss. The progress notification and success messages stay in the corner.

## 0.62.4

- The *Writing the handoff note* notification counts the seconds since it started, so a slow copy (it rereads the whole conversation, often 30 to 60 seconds) is easy to tell from a stuck one.

## 0.62.3

- A long handoff file name in a board worker lane wraps inside the lane instead of running over the task cards next to it.

## 0.62.2

- No *Hand off* button on a leader whose group has orchestration on, or on a worker a leader opened: those were refused when pressed anyway. The bar stays, and the row's tooltip says why (turn orchestration off first; the leader hands workers off with `wt-orch`).

## 0.62.1

- *Hand off* asks first when the session is waiting for your approval or answer: if you answer it after handing off, the old session goes on working next to the new one. (A working session was already refused.)

## 0.62.0

- **Hand off in one press.** *Hand off* no longer asks you to paste a request. It runs a copy of the conversation in the background (`claude -p --resume <session> --fork-session --no-session-persistence`, same model, plan mode, hooks off), saves the copy's reply as the handoff note, and starts the new session. The copy is not saved, the old log is untouched, and with the same model and tools it reuses the old session's prompt cache (a 121k conversation: 121k read from cache, 2k written, 10 seconds). If the copy fails, you can still copy the request and paste it as before.
- **Board colors match the Sessions view.** Working is green, waiting blue and just finished orange on the board too (session dots, state text and worker lanes); a task in progress is green.

## 0.61.1

- The green strip of a working row pulses slowly, so a working session still shows motion without the old spinning dot (no motion when the system asks for reduced motion).

## 0.61.0

- **State strip instead of a dot.** Each row in the Sessions view shows its state as a 3px strip on its left edge: green working, blue waiting, orange just finished, grey idle, none when off. The spinning dot is gone; a working row still has its green *what it is doing* line.
- **Size bar on its own line.** Yellow and red rows show the bar on a third line, longer, with *168k · +127k since start*, and the *Hand off* button at the end of that line. The second line keeps its full width, so *what it is doing* is no longer cut short.
- **Board lanes.** *Workers and tasks* shows one lane per open worker: the worker (role, model, state, tokens, size bar) on the left and its tasks on the right. Tasks of closed workers stay below the lanes; tasks finished before today still fold under *Earlier tasks*. Workers get no *Hand off* button, since the leader replaces them.

## 0.60.0

- **Conversation colors now count growth since the first reply.** A new session already starts at about 40k to 110k (instructions, tools, memory), so a fixed 150k line said little. Green is under +50k past the session's own first reply, yellow from +50k, red from +100k (the leader's *Large:* line). Sessions whose first reply is unknown (Codex) keep the old 50% / 80% rule. The tooltip says how much every reply re-reads.
- **Size bar on the session row.** Yellow and red rows show a small bar with the size and the growth, for example *168k (+127k)*.
- **Cold tag.** A yellow or red session whose last reply is more than an hour old is marked *cold*: its prompt cache has expired, so the next reply re-sends the whole conversation at the cache-write price.
- **Hand off to a new session.** Red and cold rows get a *Hand off* button: it copies a request for a handoff file and opens the session; once the file is written, a new session with the same model starts with the note in its first message, opens, and takes over the old one's group place, role and lead badge. It refuses busy sessions, worktree sessions, workers a leader opened and leaders of a group with orchestration on, and warns about background work that may still be running.

## 0.59.2

- Board: each open worker and each task card under *Workers and tasks* shows the tokens that worker used (subagents included, closed workers too; hover for the split). With one task per worker, the card shows what that task cost. A worker that took several tasks says so in the tooltip.

## 0.59.1

- Orchestration: the *Large:* line for a worker now says to hand the rest of its task to a new worker once the step it is on is done (not only after the whole task). Measured on one group, workers already took one task each, but a single big task grew a worker from about 32k to 120k to 260k.
- `wt-orch help` tells the leader to split a big task into steps with one worker each, not to open workers' result files or logs to check their work (the leader's own reads were about four times the size of the reports it got), and to give a record-only task the facts it needs in its first message.

## 0.59.0

- **Sessions whose background task was cut are now marked.** Reloading a window restarts the Claude sessions in it, and the background commands, monitors and agents they were running stop. Claude Code adds a note to each such session, but a session that was idle does not start a new turn for it, so it stays stopped until someone writes to it; a worker's test gate stood still overnight this way. Watchtower now shows *background task cut* in the session list, names the task in the tooltip, and shows one warning with *Open conversation* (under `notifyWaiting`). The mark goes away as soon as the session answers again. Tasks stopped on purpose are not marked.

## 0.58.10

- **Worktree workers start from the leader's current commit.** Claude Code makes a worktree from the remote default branch by default (`worktree.baseRef` "fresh"), so in a repository whose default branch is old, a worktree worker started on an old version and had to move itself, and the change list then showed hundreds of files. Watchtower now passes `worktree.baseRef: "head"` to the `claude -w` call it makes (only that call; your settings are not changed).
- **Closing a worker in another editor group no longer leaves that group showing a worker you have not seen.** When the lead closed the worker tab shown in the Claude group while you were looking at a different group, VS Code put the next worker tab in front there, one that had opened in the background. Watchtower now switches that group back to the tab it showed before, then returns focus to the group you were in.

## 0.58.9

- **Opening a worker in another editor group no longer leaves that group showing the worker.** When Claude tabs sit in their own (locked) editor group and you were looking at a different group, Watchtower used to move focus back to your group but left the Claude group showing the new worker instead of the tab it showed before. It now switches the Claude group back to its previous tab, then returns focus to the group you were in.

## 0.58.8

- **`wt-orch open --worktree` now gives the worker's real SendMessage address.** A worker started in a worktree is not in Claude Code's session list, so for its first second or two its session name is a folder name (such as *my-project-e7*) and only then becomes the worker's title. `wt-orch open` printed and recorded that first name, which the lead could not send to. Watchtower now waits up to 5 seconds for the name to become the title and gives that.

## 0.58.7

- **Going back to your tab no longer loses to Claude Code's own focus check.** Right after opening a tab, Claude Code checks for up to a second whether the tab is still in front and, if so, brings it to the front again. When the worker started quickly, Watchtower went back to your tab inside that second and the check then put the worker tab back in front. Watchtower now waits until that second is over before going back.
- **Workers get the lead's permission mode even when the lead's mode was set long ago.** When the lead's tab has no saved mode, Watchtower reads the last mode from the lead's conversation log, but it only looked at the last 512 KB. A mode is written only on lines you type, so after a lot of tool output the lead's mode was further back, the worker got no mode, and after a window reload Claude Code resumed a worktree worker that was in the middle of a task in *Manual* mode. Watchtower now reads back through the whole log until it finds the mode.
- **When the worker tab you are reading is closed, you land on the tab you were on before it, not on a worker you never looked at.** VS Code shows the most recently used tab when the front tab closes, and a worker opened a moment earlier counts as recently used because it was briefly in front. If closing a worker would show such a worker tab, Watchtower goes one tab further back.

## 0.58.6

- **Going back to your tab now works for workers opened with `--worktree`.** 0.58.4 recognised the new worker tab by its name, but a worker started in a worktree is not in Claude Code's session list, so its tab is first named *Claude Code* and you stayed on it. The worker tab is now recognised as the tab that came to the front when it opened, whatever its name.
- **Workers listed in the team board are no longer reported as "only in the board table".** A lead that writes its workers into the board's *Sessions and roles* table got a *Board and group differ* note for every open worker, even though the worker was in the group, and the note came back each time it opened one. Workers the lead opened with `wt-orch`, open or closed, are now left out of that comparison, because the lead's task list already keeps track of them.
- **Closing a worker that was never sent a message no longer leaves a failed task.** A worker opened only to try something (or by mistake) and closed with `--no-handoff` had its task marked *failed (closed without a report)*. If the worker never got a message besides Watchtower's own model-setting prompt, its tasks are now removed from the task list instead, and `wt-orch close` says so.

## 0.58.4

- **Opening a worker takes you back to the tab you were on.** Claude Code brings a newly opened conversation tab to the front and has no way to open it in the background, so every `wt-orch open` took you away from what you were reading. Once the worker is running, Watchtower now goes back to the tab you were on before, whatever it was (the lead's tab, a file, a diff). If you moved to another tab in the meantime, it is left alone.

## 0.58.2

- **Closing a worker closes all of its tabs.** Opening a worker again from the session list can make a second tab of the same conversation, and `wt-orch close` closed only one of them, so a tab stayed open while the lead was told it was closed. Now every tab of the worker is closed, the tabs are counted again afterwards, and if one is still open the lead is told so instead of *Closed*. Running `wt-orch close` again on a worker that is already closed closes only its leftover tabs; the task list stays as it was.

## 0.58.1

- **A group's token total now includes its closed workers.** A worker leaves the group when the lead closes it, so 0.58.0 left the tokens of closed workers out of the group total and made a lead with workers look cheaper than it was. Workers that the lead's ledger still lists are now counted even when they are closed and older than the session list, and hovering the group header says how many closed workers are included.

## 0.58.0

- **Tokens used per session and per group.** Hovering a session row shows the tokens it has used since it started, subagents included, in three parts: new input (cache writes included), input read again from the prompt cache, and output. Each reply is counted once, even though Claude Code writes one reply over several lines. A group's header shows the total of its sessions in the list, and hovering it shows the three parts, so a lead with workers can be compared with a few separate sessions. Open sessions and group members (even closed ones) are counted. A large log is read in parts in the background (32 MB per refresh) and marked *still counting* until done; the counts are kept, so later refreshes read only what was added. Codex sessions are not counted.
- **"No changed files yet" said the wrong thing.** A session that changed files before the time range of the Changed files view still showed "No changed files yet". It now says "No changed files in the last 10 minutes" (or whatever the range is).

## 0.57.3

- **Files that another session edited while a command ran are no longer shown as that command's changes.** The same thing as in 0.57.2 happened with edits that were not committed yet: when another session changed a file with its edit tool (or a Codex patch) during a long command, Claude Code recorded that file under the waiting command too. Now such a file is left out of the command's changes, unless the command names the file itself, in which case it stays because the command may really have changed it. Saved scan results are read again once after the update.

## 0.57.2

- **Files that git changed while a command ran are no longer shown as that session's changes.** Claude Code records every file that changes while a Bash command runs as a change of that command, whoever changed it. So when another session pulled or merged into the same folder during a long command (for example one that waits for a few minutes), the files of those commits showed up under the waiting session. Now a file is left out when the folder's HEAD moved during the command and that move changed the file, unless the command itself ran git (pull, merge, checkout, commit and the like). Saved scan results are read again once after the update.

## 0.57.1

- **The wake-up hook is added only where it is safe.** It needs a Claude Code that knows `asyncRewake` (2.1.327 or later). With an older or unknown version the command says so and changes nothing, and switching orchestration on does not offer it, because an older Claude Code might wait for the hook and keep the lead's turn from ending.
- **The hook stays out of git.** The hook holds a path on this computer. If git already tracks the folder's `.claude/settings.local.json`, the hook is not added (stop tracking the file first). If git does not ignore it yet, a line for it is added to the repository's `.git/info/exclude`, which stays on this computer and is never committed, and you are told so.

## 0.57.0

- **The leader wakes up without re-arming.** New command **Watchtower: Wake the lead automatically** (also offered once when you switch orchestration on) adds a Stop hook to the folder's `.claude/settings.local.json`. Claude Code runs `wt-orch hook-stop` in the background each time the leader's turn ends and wakes the idle leader when a worker starts waiting for you or a task stalls; after that turn the hook starts again by itself. In sessions that are not a leader with open workers it ends at once. Until now the leader had to start `wt-orch watch` again after every wake-up, and a forgotten restart meant no more wake-ups. `wt-orch watch` still works without the hook. Run the command again to remove the hook; other settings and hooks in the file are kept, and a file that is not valid JSON is not touched.
- **Workers that change files get their own worktree.** `wt-orch open ... --worktree` starts the worker with Claude Code's `-w` in a new git worktree (`.claude/worktrees/orch-<id>`, branch `worktree-orch-<id>`), so two workers no longer overwrite each other's files. The leader is told the path and branch, is told if the tab did not start there, and is told which workers already share the folder when it opens one without `--worktree`. `wt-orch help` asks the leader to use it for every worker that changes files.

## 0.56.1

- **Turning the extension off no longer starts a new reader thread.** If the old reader thread answered while the extension was shutting down, that answer asked for a new read and started a new thread that nothing stopped, so the process could not end. In the full test suite this made one test file hang for 70 minutes now and then. The phone-board test now fails after 5 seconds, naming what is still alive, instead of hanging.

## 0.56.0

- **The leader wakes up when a worker needs you.** Until now the leader saw a `Waiting:` or `Stalled:` line only at its next `wt-orch` command, so a worker could wait on a permission prompt while the leader sat idle and the user watched only the leader's tab. New `wt-orch watch`: the leader runs it in the background, and it ends (which wakes the leader with its output) as soon as a worker starts waiting for the user or a task stalls. The same event wakes it only once, also when the leader already saw it in a command, so it does not loop. Leader commands print `Watch: not running` while there are open workers and no watch. One watch per leader; it stops by itself when the leader's session ends.

## 0.55.1

- **New name: Watchtower: Sessions & Orchestration for Claude Code** (formerly Session Watchtower for Claude Code). The extension now does more than watch sessions: a lead session can open, brief, track and close worker sessions. The side bar, the Command Palette category and the tooltips say *Watchtower*. The extension ID `kms-labs.session-watchtower`, settings and saved data are unchanged, so updates arrive as usual.
- README: the summary at the top and *At a glance* now list leader orchestration, new sessions with a model, conversation size and the phone board.

## 0.55.0

- **"Large" now means grown, not a fixed share.** A new session already starts at about 70k to 100k (instructions, tools and memory, plus its first reads), so a warning at half of a 300k auto-compact point left only 50k to 80k of real work, and a fresh worker would not have been much smaller. The `Large:` line and the yellow size on the board now come when a conversation has grown 100k past its first reply. The one-word reply Watchtower asks for to set a new session's model does not count as the first reply.
- **Workers waiting for the user show up at the leader.** Leader commands print a `Waiting:` line with the tab name when a worker is waiting for the user (for example on a permission prompt), so a user who watches only the leader's tab is told which tab to open.
- **What the user tells a worker reaches the leader.** `wt-orch help` and the first-message template ask a worker to tell the leader in one line when the user talks to it directly in its tab.

## 0.54.0

- **Conversation size of every worker, for the leader.** Orchestration is meant to save tokens, but a worker that takes task after task grows as long as one big session, and the leader could not see that. `wt-orch list` now shows the conversation size (what every reply re-reads, against the auto-compact point, the same number as the status bar) of the leader and each open worker, and the board shows it on each worker. At 50% or more the board turns it yellow and the leader's commands print a `Large:` line: close that worker after its current task, or, for the leader itself, hand more work to workers and suggest `/compact` when a piece of work is finished.

## 0.53.1

- **Plan usage no longer stops new workers by default.** `wt-orch open` used to refuse when the Claude plan usage was at 90% or more. The setting `orchestration.usageLimitPercent` now defaults to 0, which means never refuse; set a percent (for example 90) to get the old check back.

## 0.53.0

- **Stalled workers are found for you.** A task could stay "doing" for good when its worker went quiet without `wt-orch report`; only a lead that had set `notify_when_idle` and then checked would notice. Now a task in progress whose worker has been idle for 10 minutes, or whose session is not running, with no report, gets a warning on the board, and the lead's next `wt-orch` command (open, role, assign, list, close) starts with a `Stalled:` line for it. A worker waiting on a permission prompt is not counted (that is for the user). Closing a worker marks its tasks still in progress as failed ("closed without a report"), so the task list does not keep stale "doing" rows.
- **Open a worker with its task.** `wt-orch open` takes `--task "<task>"` and writes the task in the task list in the same step, so the board knows what every worker does from the start and the lead needs one call less per worker. `wt-orch help` asks the lead to always give it; `wt-orch assign` stays for a second task.

## 0.52.9

- **The orchestration switch draws straight.** Its knob sat high and off-center at some zoom levels (half-pixel sizes), and the switch moved sideways from group to group because the worker count came after it and the rename and delete buttons appeared before it on hover. The switch now uses whole-pixel sizes with a centered knob, the count sits to its left, and the hover buttons come before it, so switches line up down the list.

## 0.52.8

- **One button fewer on session rows.** A session with no changed files in the window showed a "Load this session's changed files" button among its row buttons; the row had too many buttons, so it is gone. Sessions that changed files keep "Review all changes" and "Show changed files".

## 0.52.7

- **Orchestration switch on the group's first line.** The switch used to sit on a second line under the group name, with the number of open workers next to it. It now sits on the group row itself, on the right: green when on, with the number of open workers next to it when there are any (the tooltip says the rest). The group name no longer wraps onto two lines.
- **"Workers and tasks" stays short.** The board showed the last 12 workers, closed ones included, and the last 20 tasks, so the section kept growing. It now shows only the workers that are open (a closed worker's result and handoff file are still on its task), the tasks still in progress or blocked and those that changed today; tasks finished before today fold under "Earlier tasks (n)". The task list file itself keeps everything.

## 0.52.6

- **The lead is told when the leader guide changed.** A lead's conversation keeps the `wt-orch help` text it read first, so after an update it kept following the old rules until someone sent it the new ones. `wt-orch help` now records which version of the guide the session read, and the lead commands (open, role, assign, list, close) print one line asking the lead to read `wt-orch help` again when the guide has changed since then (or was never read). Worker reports do not show it.

## 0.52.5

- **No more "(not assigned)" tasks.** When a worker reported a task the lead had not assigned, the board showed it as "(not assigned)". `wt-orch report` now takes `--title "<task>"` and, without it, uses the worker's tab name.
- **Results written for the user.** The board shows each worker's result line to the user, but workers filled it with commit ids, test names and code names. `wt-orch help` now asks for a sentence a non-developer understands: what changed for the people who use the work and where it stands; ids and test names go in the handoff file.

## 0.52.4

- **Leader guide: workers keep the books.** A check of one real run showed the lead spent about a third of its tool calls on bookkeeping (task-list commands, board edits, re-reading the list), and each of those calls re-reads the lead's whole conversation. `wt-orch help` now tells the lead to name the task-list commands or files under a new "Ledger:" line in the first message, so the worker updates them as the last step of its task; the lead takes the worker's report message (what changed, why, how it was checked, what is left) as the result and passes it on to the user and writes there only the user's answers and decisions. `wt-orch report` reminds the worker to update the Ledger before telling the lead.

## 0.52.3

- **No lead chip on every task.** In an orchestrated group almost every task belongs to the lead, so the board put the same lead name chip on nearly every row. The board now leaves out the chip when the owner is the group's lead and keeps chips for everyone else (you, workers, unassigned), so the tasks that need someone else stand out.

## 0.52.2

- **Leader guide: rules that keep workers short.** A check of one real run showed workers reused for several tasks grew to 250k-270k tokens, about as long as one big session, so orchestration saved little reading. `wt-orch help` now says: one task per worker, then close it and hand the handoff file to a new one; never wait in the lead's own conversation with sleep or polling loops (use background runs or the worker's idle notice); and the first message tells a worker to grep first and read only the lines around the hits.

## 0.52.1

- **Clearer *waiting* mark.** Waiting and blocked tasks now show a filled orange circle with a drawn "!", like the filled *done* mark, instead of a thin ring whose small "!" looked smudged at 13px.

## 0.52.0

- **Workers open in the lead's permission mode.** A worker tab used to start in the panel's default mode (Manual unless `claudeCode.initialPermissionMode` says otherwise), so a lead in Auto or Bypass sent messages that waited for approval in the worker tab. `wt-orch open` now gives the new session the mode the lead's tab is in (or, if the panel has not saved one, the last mode in the lead's conversation) and says so in its output. Plan mode is not copied, since a worker in Plan mode cannot do the work. Bypass still needs `claudeCode.allowDangerouslySkipPermissions`; without it the panel starts the worker in Manual. Changing the lead's mode later does not change open workers.

## 0.51.9

- **The *waiting* mark is a clean ring again.** Its "!" slid to the lower left and seemed to break the ring, because the mark also picked up the layout of the board's "decisions waiting" rows, which use the same class name.
- **Spinners have clean ends.** Busy session dots and the task list's *doing* mark are now drawn as a cut-out arc instead of a ring with one transparent border, whose slanted corner joins made the ends look broken. The *doing* mark spins again, as before 0.51.7.

## 0.51.8

- **One row per session on the board.** Session cards now span the full width, one session per row, with the name, the current activity and the changes in aligned columns, so "Running: ..." is no longer cut off after a few words. In a narrow board each card falls back to three lines.
- **Board sync leaves orchestration workers out.** Workers a lead opened with `wt-orch` are no longer reported as "in the group but not in the table". The lead's ledger already lists them, and asking the lead to add and remove a table row each time a worker opens or closes only made its conversation longer.

## 0.51.7

- **Calmer *doing* mark in the task list.** A task marked *doing* now shows a ring with a dot instead of a spinning ring. The status comes from the file, not from live work, and a column of spinning rings looked like broken circles. Busy session dots still spin.

## 0.51.6

- **The Orchestration switch no longer breaks in a narrow Sessions view.** The hint next to it ("Choose a lead for this group first") pushed the switch label onto three lines; the label now stays on one line and the hint moves to the next line when there is no room.

## 0.51.5

- **The lead guide says why to hand work over.** `wt-orch help` now explains that a lead keeps its own conversation short because every reply re-reads it, does only fixes of a few tool calls itself, and hands over even a big change in one file after writing down the design and limits.

## 0.51.4

- **Writing tests is opus work in the lead guide.** `wt-orch help` now says implementation, writing tests and review go to opus; only mechanical work (searching, listing, copying) goes to sonnet.

## 0.51.3

- **Closing a worker takes it out of the group.** `wt-orch close` now also removes the worker from the lead's group, so closed workers no longer pile up as *off* cards. The lead's task list keeps it, dimmed under *Workers and tasks* with its handoff file and tasks.

## 0.51.2

- **No *Role note* button on worker cards.** A worker the lead opened with `wt-orch` (and has not closed) gets its role in the lead's first message, so the board no longer offers a role note for it. Sessions you put in the group yourself keep the button.

## 0.51.1

- **A renamed worker shows its current name.** When you rename a worker session, the board's worker chips and task labels and `wt-orch list` show the new name (`wt-orch list` adds the name it was opened with), and `wt-orch role|assign|close` also find the worker by its new name. The lead's task list file keeps the name the worker was opened with.
- **The ✕ on a board card asks first.** Removing a session from the group with the ✕ on its card now asks for confirmation. The session itself is never closed; only its place, role and lead badge in the group are removed.

## 0.51.0

- **A tighter group board.** A top line with orchestration on or off, open workers, waiting sessions, files not committed and recent commits, and the tasks given to workers (doing, blocked, done today). Chips show one session at a time and a search box filters sessions, tasks and messages. Sessions are small three-line cards with model and conversation size; a name is never cut before its role tag. Waiting sessions get a red box at the top that does not fold; cards and tasks only change color.
- **Task list on the board.** Link the group's task list file (JSON, such as the file a local task page shows) with *Link a task list file…*. The board shows the current items read-only and refreshes when the file changes. When the file has not changed for more than 2 hours while sessions of the group worked since, a red line names those sessions and offers to open the lead. The age comes from the item and file times, not from a date in a group title.
- **Decisions waiting in a red box.** The *Decisions waiting* section of the shared memo is shown in a red box above the memo.
- Handoff files on the board show the file name only (full path on hover).

## 0.50.0

- **The lead sets each worker's role.** `wt-orch open --role "<role>"` and `wt-orch role "<worker>" "<role>"` put the role in the group and on the board; a worker opened without one is still *Worker*. A worker can never take a deploy or release role, or be the lead.
- **Handoff before closing.** A worker reports with `--handoff <file>` (a short note: what it did and where, what is left, what it decided and why) and the path is kept in the leader's task list for the next worker. `wt-orch close` is refused while the worker has no handoff file, unless the leader gives one (`--handoff <file>`) or says there is nothing to hand over (`--no-handoff`).
- **Brief template and project guide.** `wt-orch help` now gives the leader a short first-message template (role, goal, task, done when, files to read first, what is already decided, what not to do, how to report) and rules for when to keep or close a worker. Opening a worker in a folder without `CLAUDE.md` tells the leader to write a short project guide first.
- **Workers and tasks on the group board.** A group with orchestration on shows the lead's task list: workers with role, model, state and handoff file, and tasks with state, result and handoff file (click to open). The lead talks to workers with `SendMessage`, which *Instructions and results* leaves out.

## 0.49.0

- **Leader orchestration (off by default, per group).** Turn on the **Orchestration** switch on the first line of a group (green = on) and that group's lead Claude Code session can open, reuse and close worker sessions by itself with the `wt-orch` command that Watchtower puts in `~/.claude/session-watchtower/bin/`. `wt-orch open --model <model> --title <name>` starts a conversation with that model, opens it as a tab in the window that has the leader's folder open (never a new window), adds it to the group as a worker and to the leader's task list, and prints the name to use with Claude Code's `SendMessage`. Workers report with `wt-orch report done|failed|blocked`; `wt-orch list`, `assign` and `close` keep the task list. At most 3 open workers per leader, workers cannot open workers, and no worker is opened when the plan usage is at 90% or more (both settings). Only the lead of a group can open workers; members, workers and sessions outside a group are told why at once, and no group is made by itself. A group without a lead cannot be switched on. See *Leader orchestration* in the README.

## 0.47.1

- **Renaming a session that is open in a tab now renames the tab too.** Watchtower used to add the new name to the conversation log only. Claude Code keeps the name of an open conversation in memory, so its tab kept the old name. When the conversation is running and its tab is open in this window, the pencil button now brings that tab to the front and opens Claude Code's own *Rename Session Tab* box, so Claude Code changes the tab and the log itself (checked with Claude Code 2.1.346). If another tab ends up in front, two running conversations share the name, or Claude Code has no such command, Watchtower falls back to adding the name to the log as before.

## 0.47.0

- **Start a Claude Code session with a model you pick.** A small arrow next to **New session** (also *New Claude Code session with a model you pick* in the Command Palette and the view's `…` menu) asks for a model (Opus, Sonnet, Haiku, Fable or any model ID) and a name, then starts the conversation with that model and opens it. Your default model is not changed: Claude Code's panel starts every new conversation with the default, and `/model` in the panel changes the default too. Watchtower runs `claude -p --model <model> --session-id <new id>` once in the window's folder with a one-line first message and no tools or MCP servers, so the model is stored with the conversation, and the panel keeps that model when it opens it (checked with Claude Code 2.1.346). The first reply counts toward your usage. Because Claude Code hides `claude -p` conversations from its list and opens an empty new conversation when asked for one by ID, Watchtower changes that one new log's `"entrypoint":"sdk-cli"` lines to `"cli"` first; no other log is touched. The effort level is the one saved for that model.

## 0.46.0

- **The conversation size no longer looks unchanged after `/compact`.** The size is read from the last reply, so between a compaction and the next reply the old, pre-compaction number stayed on screen, and after a manual `/compact` it could stay there for as long as you did not send anything. Watchtower now notices the compaction note Claude Code writes into the log and, until the next reply brings the real size, shows an estimate such as *~105k / 300k (estimated)*: the summary size plus the part that is sent with every request (instructions, tool list, memory files), measured at the session's previous compaction. Checked against 308 compactions on the author's machine, the estimate was within 2.4k half the time, within 7.8k in 95% of cases and never more than 16k off. A session's first compaction has nothing to measure from, so it shows *Compacted · updates at next reply* instead (with the before and summary sizes on hover); such a session sorts last and does not turn the status bar yellow.

## 0.45.0

- **The name carries over after `/clear`, also outside groups.** The new conversation is listed under the old one's name until you rename it: the name you gave the old one, or else the name it had taken over, or else its AI title (a title made from the first prompt is not carried). Before, only sessions in a group kept a name, and only a name you had set. The name is decided once per `/clear`; renaming the old conversation later does not change the new one. Watchtower only shows the name; Claude Code's own list keeps its own title until you rename the session.
- **`/clear <name>` keeps the name from before.** Claude Code gives `<name>` to the old conversation (the one that stays in `/resume`), so the new conversation now takes the name the old one had before that, in a group too. Before, it took `<name>`.

## 0.44.1

- **`/clear` in a group no longer leaves a second session outside the group.** When the old conversation was opened again right after `/clear` (for example by clicking its still-listed row, or a restored tab), Watchtower could not tell which conversation the new one came from, so the new one stayed outside the group and the old one stayed in it. Watchtower now reads the note Claude Code writes at the top of the new conversation (`derived-from`, via `clear`) and hands over the place, role, lead badge and name from that. The old time-and-process checks remain for Claude Code versions without the note.

## 0.44.0

- **Show a session's conversation to another session.** A new link button on each session row writes the recent conversation (up to the last 80 messages) to `~/.claude/session-watchtower/shared/<session>.md` and copies a line asking the other session to read that file. Secrets are masked with the same rules as the phone board, tool results are left out, and the file and folder are readable only by you. Another session on the same computer can read it directly; a Claude Remote Control link was not used because only a signed-in browser can open it.

## 0.43.6

- **Windows: files Claude edited no longer show as unexplained changes on the group board.** Session logs write the drive letter as `c:\…` and git writes `C:\…`. The board compared them letter for letter, so a file a session had just edited appeared under changes no session explains, and that session's *Uncommitted* column stayed empty. Paths are now compared case-insensitively on Windows, as the rest of the extension already did.

## 0.43.5

- **Conversation size counts only this window's sessions by default.** The status bar number and the hover table now include only open sessions started in this window's workspace folders. The new setting `contextSizeScope` (`workspace` by default, or `all`) brings back every folder. A window with no folder open counts all.
- **The hover table lines up.** The percent has its own right-aligned column, so one-digit, two-digit and bold percents end at the same place, and the text columns (headers included) are left-aligned instead of centered.

## 0.43.4

- **The conversation-size table keeps numbers on one line when the window is zoomed in.** With a larger zoom the hover gets narrower, and the percent dropped below its bar and *253k / 300k* broke into two lines. The spaces inside the number columns are now non-breaking.

## 0.43.3

- **Conversation-size bars have real lengths.** The block-character bar (█░) drew every row at the same length in some fonts (84% and 45% looked identical). The bar is now drawn with background-colored spans in 5% steps, using theme colors (progress-bar color, yellow from 80%, scrollbar color for the empty part), so it no longer depends on the font. Only the `background-color` style that VS Code keeps in hovers is used.

## 0.43.2

- **The bar is back in the conversation-size table.** 0.43.1 removed it, but the bar was the part that read best. It now sits in the *Full* column next to the percent (left-aligned, so every bar starts at the same place); the named header and the two-line note from 0.43.1 stay.

## 0.43.1

- **The conversation-size hover table reads cleanly.** The bar column (block characters in code formatting) rendered as grey blobs whose lengths barely differed, the header row was empty, and the note under the table was cut off at the right edge. The bar column is gone, the header now names the columns (*Session · Full · Used / point*), and the note is two short lines.

## 0.43.0

- **Conversation size moved to the status bar.** The separate view could not be made smaller than VS Code's minimum height. Now one status bar item, right of plan usage, shows the fullest open session (for example *💬 84%*, yellow from 80%). Hover it for every open session with a bar, a percent and *used / point*; click it to pick a session and open it. The Conversation Size view is removed.

## 0.42.2

- **The Conversation Size view fits five sessions in its smallest height.** VS Code keeps an open view at least about 120 px tall, and the note line under the list pushed in a scroll bar. The note now shows on hover, rows are 22 px like VS Code lists, and the padding is smaller. To hide the list completely, collapse the view: its title still shows *N past 80%*.

## 0.42.1

- **Conversation size has its own view, right above MCP Servers.** 0.42.0 put it at the bottom of the Sessions view, below the other-folder groups, where it was easy to miss. It is now a separate collapsible view like MCP Servers. The view title shows *N past 80%* when sessions pass 80% (once the view has been opened in that window; a badge was not used because it would mix with the waiting count on the activity bar icon).
- **Only open sessions are listed.** Ended sessions were compared with today's auto-compact setting even if they ended under an older, larger one, which showed false alarms such as *195% · 585k / 300k*.

## 0.42.0

- **Conversation size moved from every session row into one collapsible section.** A ring on every row was noisy. The rings are gone; a **Conversation size** section above Archived (closed by default, remembers open or closed) lists each session with a bar, a percent and *used / point* (for example *245k / 300k*), fullest first. A red number on its header counts the sessions past 80%, visible even when closed. Click a line to open the session. The session row's tooltip still shows the numbers.
- **The setting is now `contextSize`** (was `contextRing` in 0.41.2, which was never on the marketplace). It shows or hides the section.

## 0.41.2

- **The conversation-size ring can be turned off.** New setting `contextRing` (on by default). Changes apply right away.
- **Codex rings use Codex's auto-compact point.** 0.41.0 compared Codex sessions with the full context window. Now: `model_auto_compact_token_limit` at the top of `~/.codex/config.toml` when set, otherwise 90% of the model context window (an estimate checked against 169 real Codex compactions).
- **No question-mark pointer over the ring.** The ring used the "help" mouse pointer, which shows a question mark; it now uses the row's normal pointer. The numbers still appear on hover.

## 0.41.1

- **The conversation-size ring now uses each person's own auto-compact point.** 0.41.0 read only the top-level `autoCompactWindow` and assumed 200k when it was missing, which is wrong for most people: with nothing set, Claude Code compacts at about 967k on models with a native 1M window. The ring now follows Claude Code's documented order: `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in a settings file's `env`, then managed, project local, project and user settings (a per-model window saved with `/autocompact` before the top-level key in each file), then the model's default (about 967k for native 1M models, 200k for the others, 200k with `CLAUDE_CODE_DISABLE_1M_CONTEXT=1`), never past the model's context window. The tooltip says where the point came from.

## 0.41.0

- **A ring shows how full each conversation is.** A small ring before the time on each session row compares the tokens sent with the session's last reply (new input + cache write + cache read + output) with Claude Code's `autoCompactWindow` setting (the session folder's `.claude/settings.local.json`, then `.claude/settings.json`, then `~/.claude/settings.json`; 200k assumed and said so when none sets it). Green under 50%, yellow under 80%, red from 80%; hover for *Conversation size 236k / 300k (79%)*. Codex sessions are compared with the model context window from Codex's token record. Only the end of each log is read, and only when the file changed.

## 0.40.1

- **Codex chats stand out in Search conversations.** When both kinds match, results are split into a *Claude Code* section and a *Codex* section (each newest first), and each Codex row starts with a robot icon before *Codex ·*. The small *Codex ·* text alone was easy to miss.

## 0.40.0

- **Search conversations shows one row per session.** It used to show every matching message as its own row, so one busy session filled the list and the session name was pushed off the right edge. Now each session is one row: the session name, when, and how many places matched (for example *160 places*), with the newest match on the line below. Markdown marks (`**`, backticks) and table lines are left out of that line. The title says how many sessions and matches were found. Real logs on the author's machine: `comi` went from 687 rows to 35.

## 0.39.2

- **Codex chats are marked in Search conversations.** A result from a Codex chat now starts with *Codex ·*, so you know before picking it that it opens in Codex (the Codex extension's panel, or the Codex CLI in a terminal when the extension is not installed), not in Claude Code.

## 0.39.1

- **The "Search conversations and answers" line goes away when the filter box is empty.** In 0.39.0 it stayed with the last text you had typed (for example *“c”*), because its style overrode the hidden state.

## 0.39.0

- **Search conversations also finds what a session answered.** It used to search only what you typed. Now the session's final answer to each of your messages (up to 2,000 characters; answers in between are left out) is searched too, and all your words can be split between your message and the answer. A hit in an answer starts with *Answer:* and shows the message it answered below. The index is rebuilt once after the update (about 7 seconds on 4 GB of logs; about 8 MB on disk) and is now written to disk at most every 2 minutes instead of on every update.
- **The filter box finds role, folder and team names**, not only titles. Typing a team name shows the whole team. A line under the box searches conversations and answers for what you typed (same as Enter).

## 0.38.0

- **Codex sessions can be renamed, and show their Codex names.** The pencil button used to say Codex sessions cannot be renamed, and the list showed a Codex chat's first question even after you named it in Codex. Watchtower now reads the names Codex keeps in `~/.codex/session_index.jsonl`, and renames a Codex chat the way Codex does: it briefly starts `codex app-server` (from the Codex VS Code extension, or the `codex` CLI on PATH), sends `thread/name/set`, and stops it. Codex writes the name itself; Watchtower does not edit Codex's files. Where no Codex program can be started, Watchtower says so.

## 0.37.0

- **`/clear` keeps the session in its group.** `/clear` starts a new conversation with a new session ID, so it used to drop out of its group and lose its role tag. Now the new conversation takes over the old one's place, role and lead badge, and shows the name you gave the old one (so the board's *Sessions and roles* table still matches) until you rename it. It is recognised when the same Claude Code process switches to a conversation whose log starts with `/clear`, or, when no window saw that moment, when a `/clear` conversation in the same folder starts within 10 seconds of the old one ending and only one old conversation fits. The old conversation goes to Archived. `/resume` into another conversation and a later, unrelated `/clear` are not taken over, and once you remove the new conversation from the group it is not put back.

## 0.36.3

- **Phone board on Android: the ChatGPT app opens, not the website.** In 0.36.2 Chrome opened the chatgpt.com website when the app did not take the link. The button now hands `https://chatgpt.com/codex` to the ChatGPT app directly (Android package `com.openai.chatgpt`), and goes to the website only when the app does not take it (board copied from session-board 1d70dea).

## 0.36.2

- **Phone board on Android: Open in ChatGPT does something.** The ChatGPT app on Android does not take `codex://` links, so the button did nothing there. On Android it now hands the same link to the app through an intent address and, when the app does not take it, Chrome goes to Codex in the ChatGPT app (`https://chatgpt.com/codex`). The button copies the chat title and says which chat to pick.
- **Codex answers are labeled Codex**, not Claude, in the phone board's conversation view (board copied from session-board f011351).

## 0.36.1

- **Phone board: open a Codex chat in the ChatGPT app.** When this computer is connected to Codex remote access in the ChatGPT app, a Codex session's *Open in ChatGPT* button (waiting card, conversation header, bottom bar) opens that chat there through `codex://threads/<id>`. OpenAI documents this link only for the desktop app and it has been reported to work on iPhone, so the conversation view says when it opens; if it does not, continue in VS Code (board copied from session-board 06c5ae1).

## 0.36.0

- **Settings in the Sessions view's `…` menu.** *Choose what New session opens (Claude Code / Codex)* switches the New session button without searching the settings, marking the current choice, and *Open all Watchtower settings* opens every Watchtower setting. The button's tooltip now points to that menu.
- **Phone board: Codex sessions say "view only".** Their answer button showed *RC off*, as if `/rc` could turn it on. The answer button is a Claude Code Remote Control link, which Codex sessions do not have, so the waiting card, the conversation header and the bottom bar now say *Codex · view only* (board copied from session-board ab26ba0).

## 0.35.0

- **Phone setup that walks you through.** The phone panel now checks each step on this computer (Tailscale installed → signed in → `tailscale serve` forwards the board's port) and marks the one to do next. Step 3 shows the serve command for this system (PowerShell on Windows) with a *Run it in a terminal* button, and says what to do the first time: open the `login.tailscale.com` address, turn on HTTPS certificates and leave Funnel off.
- **No QR code that cannot work.** Until the phone can actually reach the board, the panel hides the phone QR code and the code, and says why (the `127.0.0.1` link only opens on this computer). Before, the phone scanned a `127.0.0.1` link and got a connection error.
- **Tailscale found on Windows without restarting VS Code.** When `tailscale` is not on VS Code's PATH (Tailscale installed after VS Code started), Watchtower also looks in the usual install folders.
- The panel and *How it works* open the full setup guide in the README, now with steps for Windows, Mac and Linux and a troubleshooting table (QR opening another app, `127.0.0.1` on the phone, *Connection needed*, a forwarded port).

## 0.34.0

- **The board says when the roles table cannot be read.** When a group's shared memo is linked but its *Sessions and roles* table cannot be read, the board warns (the tags then show the roles set by hand) and copies a note for the lead with the exact table shape Watchtower reads.
- **A deploy move is flagged.** When the board table gives the deploy role to a session that did not have it, the board and a one-time notification ask you to check that the user approved it, until you confirm. Watchtower does not undo it; a deploy role you set by hand counts as approved, and a shrinking or first deploy assignment is not flagged.
- The lead's note and the lead request now say to update the *Doing now* cell (and the role cell) of the table every time the lead sends an instruction, so the tags keep up with the real work.
- **Checklists come with a scoreboard script.** When the lead creates the checklists, it also writes a short script that recounts the item states and rewrites the scoreboard between `<!-- progress-scoreboard:begin -->` and its end marker, with `--check` for tests or CI. Item lines use fixed state words (passed, partly, left, blocked, failed) and the test checklist a layer.
- A screenshot scene for the Codex new agent (`codexnew`) confirmed that *New Codex Agent* opens a Codex tab.

## 0.33.0

- **New session can open Codex.** The setting `newSessionTool` chooses what the Sessions view's **New session** button opens: `claude` (a new Claude Code conversation, as before) or `codex` (a new Codex chat: the Codex extension's *New Codex Agent*, its sidebar chat if that fails, or the Codex CLI in a terminal when the extension is not installed). The button's tooltip says which one.
- **The ⚠ badge can clear the overlap warning.** Clicking the ⚠ badge on a session row lists the files that another session also changed, with who changed them. Pick one to compare both changes or stop the warning for it, or stop the warning for all of them at once. Before, the only places were the notification at that moment and the `overlapIgnore` setting.
- The built-in phone board gets 12 fixes from a review of session-board (71f9dc6): no endless reload on the phone when a merged board refuses, a broken cookie no longer errors, the reading thread restarts after a crash, multi-line private keys in changed lines are hidden, file names with spaces or non-ASCII letters in commits, a waiting notification is not repeated after 24 hours, and smaller fixes on the page.

## 0.32.3

- The phone board also notices when a session that writes in English is waiting for your decision (it already did for Korean). Copied from session-board be753fd; on 46 recent sessions no Korean verdict changed.
- Tests stop a single test after 3 minutes instead of waiting forever (one full run hung once in the built-in board test and could not be reproduced in 4 later runs).

## 0.32.2

- **The phone link is https only when Tailscale serve really points at the board.** Before, having Tailscale installed was enough for the panel to make an https link and say "This computer is ready", even when `tailscale serve` was not set up yet, or pointed at another port (such as a separately installed board), so the phone could not open the link or reached the wrong board. Now Watchtower checks `tailscale serve status`; if the board's port is not served, the panel says it is not ready yet and shows the `tailscale serve` command, and the computer button opens the board through VS Code instead.

## 0.32.1

- **The phone board speaks English.** Its pages, the connection screens, error messages and phone notifications are in English unless the browser's language is Korean, and the board's settings have a language switch (automatic, 한국어, English). Copied from session-board e36f672. Session titles and conversations stay as written.

## 0.32.0

- **The lead checks the team documents.** The lead session request and the lead's role note now ask the lead to look for a plan, a design, a development checklist and a test checklist in the project (a file with another name that does the same job counts) and to recommend creating only the missing ones: once, not for a small change, never again after you say no, and only after you approve. Watchtower itself does not judge by file names.
- New templates for the four documents. Both checklists start with a progress scoreboard: `Passed n / m (p%)` with a 10-cell bar, a table per stage with right-aligned numbers, and the test checklist has a table per test layer (automated, real environment, human check). The counting rules come with it: only items with evidence pass, the numbers are recounted from the items, and the session that changes a state updates the scoreboard in the same change.
- The team board template has a *Documents* line under the title with the paths of these documents.

## 0.31.3

- **A lead without a shared memo gets the board template.** The lead's role note, when no shared memo is linked yet, now includes the team board template (decisions waiting for the user at the top) and says to keep its section numbers, names and order. Before, the lead could create a board in any shape, and the user's section ended up in the middle.
- The board template has an eighth rule: keep the board to short status lines and put long text such as research results in separate files, with only their paths on the board.
- The built-in phone board gets a way back to the start on wide screens (click the title, or "All" button), copied from session-board 12b2a20.

## 0.31.2

- **Codex chats no longer vanish after the time range.** Codex chats older than the time range (for example 30 minutes) were not looked for at all, so after a while, or after restarting VS Code, they were missing from the list and from *Archived*. They are now listed like Claude sessions: this folder's Codex chats up to `sessionListDays`, other folders' for a shorter time, and old ones go to *Archived* by the usual rule. Review sub-threads stay under their chat.
- Reading them is light: only the start of each old Codex file (up to 64 KB for review threads) and its last record, and the result is cached, so later starts read nothing new.

## 0.31.1

- **Finished Codex chats are idle, not off.** Codex has no process per conversation and any chat can be continued after VS Code restarts, so a Codex session whose last activity is within 6 hours now shows as idle (or "just finished" for the first 10 minutes) instead of off. Older ones show as off. It also counts in *Open*. A Codex session in the middle of a turn is still working.
- The built-in phone board now has the wide computer layout (counts at the top, waiting cards in a grid, "working now | just finished" side by side, settings in a drawer), copied from session-board 3db18dd.

## 0.31.0

- **The phone board is built in.** Turn it on with *Phone board: turn on or off* (also in the Sessions view's `…` menu); no separate program to install. It is off by default and, when on, listens on this computer only (`127.0.0.1:5290`, setting `phoneBoard.port`); your phone reaches it through your own Tailscale (`tailscale serve`, never Funnel). Phones and browsers connect with a one-time code, and *Phone board: disconnect all phones and browsers* cancels them all.
- With several VS Code windows, the first one serves the board and another takes over within 30 seconds when it closes. `phoneBoard.enabled` is a per-computer setting, so a remote window turns it on for that server only.
- A separately installed session-board keeps working: if it already runs on the port, Watchtower uses it instead of starting its own. If the port shows another computer's board (forwarded by VS Code) or another program, Watchtower says so and asks for another port.
- New settings: `phoneBoard.enabled`, `phoneBoard.port`, `phoneBoard.label` (name at the top of the board) and `phoneBoard.pushDelaySeconds` (notification delay, 0 = off). The board comes from the session-board project, copied unchanged into `board/` (`board/SOURCE.txt`). The board's pages are in Korean for now.

## 0.30.0

- **See the phone board on a computer too.** The Sessions view has a computer button next to the phone button (and the command *Phone board: open it in this computer's browser*). It opens the board at the same address as the phone link, so a browser connected once goes straight in. If the board says the device is not connected yet, **Connect this browser** in the notification connects it with a fresh one-time code. Without Tailscale it opens this computer's own board address through VS Code, which also works from a remote window.
- The Sessions view header stays on one line in a narrow side bar: the icon buttons are a little narrower, and when the buttons would still wrap, *New session* shows only its **+** (the name is in its tooltip).

## 0.29.0

- **Sessions from other folders open with one click.** Claude Code opens a conversation only in a window with its folder open, so before, clicking a session from another folder only said where to open it. Now it brings up the VS Code window of that folder and that window opens the conversation. When no window has that folder open, Watchtower asks first and then opens it in a new window (on the same remote server for a remote window).
- The hand-over is a small request file in Watchtower's own storage with the session ID, its folder and the time. Only a window with that folder open takes it, only one window takes it, and a request older than two minutes is dropped, so a conversation never opens in the wrong folder or later by surprise.
- **Files changed outside the session's folder are found.** When a command changes a file in another repository by its full path (for example a Python snippet that writes `/path/to/other-repo/note.txt`, as the Codex panel does), Watchtower now also looks in the repositories of the existing paths written in the command, not only in the folder the command ran in. Applies to Codex and Claude shell commands; such files are marked as estimated, like other script changes.
- **Codex sessions stop "thinking" when the turn ends.** A Codex session whose last record is the end of a turn (`task_complete` or `turn_aborted`) is shown as idle right away, instead of working for another 90 seconds. A session still in the middle of a turn keeps the 90-second rule.

## 0.28.5

- **No dead end on the board's "connection needed" page.** "Also open it in this computer's browser" (was "Open the board here") now opens the board with the current code, so this browser gets connected instead of stopping at the board's "connection needed" page; the panel then says the phone needs a new link.
- Running *Phone board: make a link* on a computer without session-board now says first that the phone board is a separate program that is not published yet, with *How it works*.
- Tests now clear `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and `BOARD_STATE_DIR`, so they can never read or change your real settings.

## 0.28.4

- **Codex sessions open in the Codex panel.** When the Codex extension (openai.chatgpt) is installed, clicking a Codex session opens that conversation in the Codex panel (`vscode://openai.chatgpt/local/<id>`); without it, it still continues in a terminal with `codex resume`.
- **Old Codex chats no longer jump to the top.** The Codex extension appends a settings record (and a short review sub-thread) to old conversations when it starts, which made weeks-old chats look like they had just been working. The last activity of a Codex session is now the time of its last real record, not the file time.
- **The phone button only shows when a phone board is installed on this computer** (its run.json or a folder with cli.js), so it no longer appears on machines that only see another computer's board through a forwarded port.

## 0.28.3

- **No computer names in the phone panel.** The phone panel and the phone button's tooltip no longer show the board's name or this computer's network address (they meant nothing to someone else installing it). The panel just says this computer is ready.

## 0.28.2

- **Phone board setup, step by step.** The phone panel now starts with an example of the board on a phone and walks through the setup from scratch: install Tailscale on the phone (QR code or store links), sign in with the same account, prepare this computer (install links for Windows, Mac and Linux and the `tailscale serve` command, folded away as done when the board already has a private address), scan the board code, and turn on notifications. Only the listed Tailscale pages can be opened from the panel.

## 0.28.1

- **The phone board explains itself.** The phone panel now says what the phone board shows (sessions, changes and conversations, read-only) and that the phone reaches it over the private network only. When no board runs, the command says what the phone board is and offers *How it works*. The README states that session-board is a separate program that is not published yet.

## 0.28.0

- **Phone board.** When a phone board (session-board, a separate program) runs on this computer, the Sessions view shows a phone button. It opens a panel with a QR code, link and code for your phone, made by the board's own `cli.js pair` (once, within 10 minutes; never saved). Watchtower only checks whether the board is running and never starts or stops it. Settings `phoneBoard.ports` and `phoneBoard.folder`.

## 0.27.0

- **Codex MCP switches.** Codex servers in the MCP Servers view can now be turned off or on: the extension changes only the `enabled` line of that server's table in `~/.codex/config.toml` (for every folder, as Codex has no per-folder setting), keeps a copy of the original the first time, checks that the change stayed, and offers Undo. A server written on one line stays read-only.
- Fixed: turning a server off and undoing it right away could show a false "the change did not stay" warning.
- README pictures for plan usage, the team roster and folded board parts; the session counts and usage item now always sit side by side.

## 0.26.2

- Fixed: on a group board, the shared memo jumped back to the top every few seconds while sessions worked, because the board was redrawn on every update. The board now skips a redraw when nothing changed and keeps the scroll position of the memo, the file list and the page.

## 0.26.1

- **The lead can link the board itself.** When a group has no shared memo, the lead writes the board file's full path into a request file next to the team roster; the extension links it within seconds, deletes the request and notes the result in the roster. The lead's role note now says how, describes the roles table format, and ends with what to do right away (read the roster, link the board, give every session a role, tell them, report to the user).

## 0.26.0

- **Usage stays fresh.** While you use Claude, the extension has Claude Code re-check your plan usage every 15 minutes by running Claude Code's own local `claude -p /usage` (no model call, no saved conversation, no MCP servers; about 3 seconds of CPU). A click on the usage item re-checks now. The extension still never reads your login. Setting `usageRefreshMinutes` (0 = never).
- **Session counts on the right**, next to the usage.
- **The lead hands out roles on its own.** Each group gets a team roster file (names, tools, states, message addresses, roles, who joined or left), rewritten when the group changes. The lead's role note points to it and tells the lead to give new sessions a role and a first instruction, share out the work of sessions that left, and tell sessions about changes directly.
- Short runs started through the SDK (`claude -p`) no longer count as running sessions, as in Claude Code's own list.

## 0.25.1

- **Per-model limits.** The usage item now reads the limits list Claude Code saves today: the overall weekly limit and a model's own weekly limit (for example `Claude 83% · Fable 21%`), how much of the weekly limit that model may use, and which products the week's usage came from. Older saved values still work.
- The usage item moved to the right side of the status bar, and it turns yellow when Claude Code itself marks a limit as a warning.

## 0.25.0

- **Plan usage in the status bar.** Shows how much of your Claude Code and Codex limits you have used (`Claude 67% · Codex 23%`, the highest limit of each); hover for every limit, its reset time and how old the value is. Claude's number is the usage Claude Code saves in `~/.claude.json`; Codex's comes from the latest Codex log. No network requests: the extension only checks the two files' size and time, and reads them when they change. Setting `usageStatusBar`.
- **Fold any part of a group board.** Waiting for you, Sessions, Instructions and results and Shared memo each fold with a click on their heading, and the board remembers it per group. What you folded in 0.24.1 is kept.

## 0.24.1

- **Fold Instructions and results.** Click the heading on a group board to fold the section away or open it again (also with Enter or Space). The board remembers it for each group, also after closing the board or reloading the window.

## 0.24.0

- **MCP Servers view.** A new view (collapsed at the bottom of the side bar) lists the MCP servers Claude Code uses in this folder: added by you, added for this folder, the project's `.mcp.json` (with its approval state), plugins and claude.ai connectors, plus Codex's servers from `~/.codex/config.toml` (shown only).
- **Turn a server off for this folder.** Each Claude Code server has a switch that does what `/mcp disable` and `/mcp enable` do: it changes this folder's `disabledMcpServers` list in `~/.claude.json`, under the same lock file Claude Code uses, and checks a moment later that the change stayed. *Undo* is on the notification and at the top of the view. New sessions use the change.
- **Check status** runs `claude mcp list` in this folder only when you press it, and shows each server as connected, needs sign-in, failed, not set up, waiting for approval or off. Commands, URLs, headers and environment variable values are never shown.

## 0.23.0

- **Board and group in line.** When a group's team board lists sessions that are not in the group, or the group has sessions the board does not list, the group board shows both lists. Sessions found on this computer can be added to the group with one click (one by one or all), and *Copy a note for the lead* asks the lead to add or remove rows. The group stays the list of the team; the extension never edits the board file.

## 0.22.0

- **The lead stands out.** A group's lead gets a crown badge, sits at the top of the group in the Sessions view and on the board, and the board opens with a lead card (state and *Open conversation*). There is one lead per group: picking *Lead* for another session moves it, and unchecking it leaves the group without a lead.
- The team board no longer hides the lead: the lead is a fixed position, so a different role in the board table shows next to the lead badge instead of replacing it. A custom role such as "QA lead" does not make a session the lead.
- The role note for the lead says so, and the other sessions' roles in a role note now follow the team board too.

## 0.21.1

- Fixed: with a group board open, a role change in the team board file could leave the old role tag in the Sessions view, because the board read the file first and the Sessions view then saw nothing new.

## 0.21.0

- **Roles follow the team board.** The lead and the deployer stay fixed; the other roles change task by task. When a group's shared memo has a *Sessions and roles* table, the role tags are read from it (dashed border) and change as soon as the lead edits the table, even with the board closed. Roles set by hand apply only to sessions the table does not list. Works with the team board template and with tables that use the same column names.
- The board warns when more than one session has the deploy role, or the lead role.
- The lead request, the role note and the board template now say that roles other than lead and deploy are not fixed, that a session never reviews or tests its own change, and that the lead updates the roles table when it hands out work.

## 0.20.0

- **Start a team with a lead session.** The team request now makes the session you paste it into the lead: it recommends the team, creates a team board from a detailed template (decisions waiting, sessions and roles, tasks and order, reports, decision log, shared resources, rules, handoff), writes the first instruction for each working session, and from then on takes reports and gives instructions. A new *Lead* role is in the role list, and *Create a memo file* uses the same board template.
- **Instructions and results:** split into pages (setting `boardPageSize`, 20 by default), each session has its own color (also in the Sessions table), and clicking a session name opens that session.

## 0.19.1

- **Codex in groups.** Instructions and results on the board now include what you typed to Codex sessions and the first line of Codex's final answer (review and sub-agent threads are left out). Conversation search finds Codex messages too.
- The role note marks Codex teammates and, in a group that mixes Claude Code and Codex, tells the session to exchange work through the shared memo, because the two cannot message each other.
- *Plan the team* asks which tool the sessions will use (Claude Code, Codex or both) when Codex is in use, adjusts the request, and can open Codex in a terminal.

## 0.19.0

- **Plan the team.** Describe what you will build and how many sessions you can run, and the extension copies a request to paste into a Claude session: it lists the roles and what each does, rules of thumb for choosing the number of sessions, and asks for a table of sessions with roles and first steps, the work that must not run at the same time, and a first instruction for each session. Available on a board (it then also lists the group's sessions) and from the Sessions view menu before any group exists.

## 0.18.1

- **Pick roles from a list.** Setting a role opens a list of the roles most projects need: Watch, Plan, Design, Develop, Test, Review, Docs, Deploy, Security and Research, each with a line about what it does. Check one or more, or type your own role and check it. The role note describes these roles too.

## 0.18.0

- **Role note.** A button on each board row copies a note to paste into that session: its group and role, what the role does (for common roles), the other sessions, the shared memo and five rules for working together. A role tag alone is only a label; this is how a session learns its role, also in a brand-new project with no team rules yet.
- **Getting started** steps at the top of a board until every session has a role and a memo is linked.
- *Create a memo file* asks where: in the project folder (you pick the place; sessions read it without asking) or in the extension's storage. The new file has sections for decisions waiting, the decision log and handoff. An existing file is linked, never overwritten.

## 0.17.3

- Instructions and results on the board: the copy button is gone and the text takes the full width. Each row shows three lines; click a row to read all of it.

## 0.17.2

- The board's "What you said" is now **Instructions and results**: each message you typed to the group comes with the first line of the session's last answer to it. Notes that Claude Code inserts (interruptions, summaries of long conversations) and messages from other sessions are left out, the same message sent to several sessions is shown once, and *Copy with time* appears only on the row under the mouse.
- *Copy board as Markdown* includes the ten latest instructions and results.

## 0.17.1

- Fixed: the board's "Changes no session log explains" listed every uncommitted file no session had touched, including backups and files that had sat outside git for weeks. It now lists only files changed within the time range.

## 0.17.0

- **Session groups.** Put sessions that work together in a group (group button on a session row, or *Add sessions…* on the board) and give each a role such as *watch*, *develop* or *deploy*. A group sits at the top of the Sessions view. A session belongs to one group; groups are shared by all VS Code windows on the computer.
- **Group board.** One page per group: sessions waiting for you with the command they want to run, a table of the sessions (role, state, doing now, files changed, files not committed yet, commits, last conversation), uncommitted files that no session log explains, your messages to the group with *Copy with time*, and a shared Markdown memo file (link an existing coordination board or create one). *Copy board as Markdown* copies a snapshot. The board never types into a session.
- New commands: New group, Open a group board, Rename a group, Delete a group.

## 0.16.1

- Only the conversation you have in front of you is shaded now: the Claude Code tab that is showing (one per editor group). In 0.16.0 every open conversation tab was shaded, which marked almost the whole list.

## 0.16.0

- **Sessions open in a tab stand out.** In the Sessions view, a conversation that is open in an editor tab of this window gets a shaded row with a bar on the left, and the color legend explains it. Claude Code's tabs only show the session name, so tabs are matched by name (also when Claude Code cuts a long name short with `…`).

## 0.15.0

- **Shorter time ranges.** The clock button of the Changed files view now also offers 10, 20, 30, 40 and 50 minutes, and `lookbackHours` accepts decimals (0.5 = 30 minutes). Short ranges show as "Last 10 min".
- **Open a session from another program.** A link such as `vscode://kms-labs.session-watchtower/open?title=<session name>&folder=<folder>` opens that session's conversation in the VS Code window that receives it, for example from a desktop notification. It finds the session by a hash of its ID (`key`) or by its name; a name cut short with `…` matches the start. When several sessions have the name, you pick one. Only sessions already in the list can be opened, and nothing in the link is run or typed.

## 0.14.0

- **Marks in the file Explorer.** The file a session is editing right now gets a turning badge and a green name in VS Code's own Explorer and on its editor tab; the folders above it get a green dot, and an edit that waits for your approval gets a blue `!`. VS Code does not let extensions animate the file icon itself, so the badge is what turns (a still dot with *Reduce Motion* on). Setting `explorerMarks`, on by default.
- **The side bar no longer has to be open.** While a session is working in this folder, its log is now read every few seconds even when the Session Watchtower views are hidden (a few milliseconds per check). Before, the overlap warning only appeared while one of the views was visible.
- Fixed: with the views hidden, a session that was working normally could be reported as "may be stuck" after 10 minutes, because the time of its last log line was not refreshed.
- Fixed: turning off `notifyWaiting` also turned off the "may be stuck" notification.

## 0.13.0

- **Overlap warning.** When a session changes a file that another session also changed, the file is marked `⚠ <session name> too`, the session row gets a `⚠ n` tag, and a notification offers *Compare both changes* and *Don't warn for this file*. Only certain changes count (not guesses), and a closed session whose change is already committed does not count. Settings `notifyOverlap` and `overlapIgnore` (glob patterns; Claude Code's memory folder is ignored by default). The command *Warn about overlapping edits for every file again* forgets the files you silenced.
- **"May be stuck" notification.** A session in this folder that has been working for 10 minutes without writing anything new to its log gets a warning (setting `notifyStuckMinutes`, 0 = off). A long command without output looks the same.
- **Search conversations.** Find a session by what you typed in it, not just by its title: the `…` menu of the Sessions view, or Enter in the title filter box. The first search reads all logs once; later searches only read new lines. Only your own messages are indexed, and the index stays in the extension's private storage.
- **Which sessions changed this file?** New entry in the right-click menu of the Explorer and of editor tabs.
- **Copy a summary.** Copies a Markdown summary of the changes (files, lines, time span, commits) for one session or for all sessions of this folder. No AI is called.
- **Subagents.** A working session shows *N subagents working* in its second line.
- **Rename a session** with the pencil button or the right-click menu. The name is stored the way Claude Code stores it, so it also shows in Claude Code's own list. This is the only thing the extension writes outside its own storage: one title line appended to that session's log.
- The status bar now counts this folder only; other folders are mentioned in its tooltip.
- *Review all changes* shows real file paths in its headers.
- The README is rewritten with real screenshots of each feature and a short animation.
- The description no longer says "read-only", because of the rename feature. Project files are still never touched.

## 0.12.1

- Fixed: clicking an image or another non-text file in the Changed files view showed a "cannot open" error. Such files now open in their own viewer.

## 0.12.0

- **Files changed by scripts are listed before they are committed.** When a session runs a command that Claude Code keeps no file record for (python, node, a formatter …), uncommitted files in that repository that changed while the command ran are added as a guess (`?`). Commands that only read (`ls`, `cat`, `grep`, `git status` …) are left out, and so are changes already explained by another record. Codex commands are handled the same way.
- **Load older work on demand.** A session with no changes inside the time range now has a button that loads the files it changed in its last stretch of work.
- **Waiting notification.** A notification appears when a session in this folder starts waiting for your approval or answer (setting `notifyWaiting`, on by default).
- **Shorter session rows in the Changed files view**: file count first, then the time — the icon already shows the state. Only "needs approval / needs answer" keeps its words.
- New Marketplace picture, now a real screenshot. `npm run shot` takes it: desktop VS Code on a virtual display with made-up demo sessions. The dark and light themes were both checked this way.
- Fixed: numbers in two tooltips could come out as "undefined".

## 0.11.6

- **Clicking a Codex session now opens it**: it continues in a terminal with the Codex CLI (`codex resume <id>`), started in that session's folder, so it also works for sessions from other folders. Needs the `codex` command on the machine.

## 0.11.5

- The number on the **Open** button now counts this folder only, like the header does; open sessions in other folders are mentioned in the tooltip.

## 0.11.4

- The filter button is now called **Open** instead of *Active*: its number counts sessions that are open right now (working, waiting or idle, in any folder), which was easy to misread as "working". Its tooltip shows how many are in this folder and in other folders.

## 0.11.3

- **Codex: changed files work again with current Codex versions.** Recent Codex writes its edits as a script (`tools.apply_patch(...)` inside an `exec` call); those sessions showed no changed files at all. They are read now, failed patches are left out, and line counts only count lines that really changed. Checked against Codex's own per-file records in real logs: 2,094 of 2,132 edits found (98%).
- Codex review and sub-agent threads are folded into the session that started them instead of each showing up as its own session (341 log files in one month were really 12 sessions).
- Codex sessions that were started days ago and are still in use are found, and commits made by Codex are listed.
- New sessions (Claude Code and Codex) appear at the next check instead of after up to 30 seconds.
- Folder groups are easier to tell apart from sessions: an *Other folders* caption, a folder icon and a count pill on *Archived*. Sessions that ran in a git worktree are grouped under their repository with a *worktree* tag.
- Sessions that have neither a title nor a first question are hidden unless they are running or changed files.

## 0.11.2

- Folder groups for **other folders** now also list recent sessions that are not running, with the same timing as the main list (the `archiveAfter` setting, at most 14 days). Before, only running sessions of other folders were shown.

## 0.11.1

- **The "being edited" spinner now also works for files changed by scripts** (python, sed, formatters …). Claude Code often records nothing for those, so 0.11.0 only showed the spinner for its Edit/Write tools. A working session's files are now also checked on disk.
- **Choose when sessions move to Archived**: new setting `archiveAfter` and a clock button on the Archived section — same as Claude Code (default), 1 to 30 days, or never. Useful if you archive sessions by hand in Claude Code, which other extensions cannot see.
- Old sessions that have neither a title nor a first question (for example sessions that only received a message from another session) are left out of the list, as in Claude Code.

## 0.11.0

- **The Sessions view now lists the same sessions as Claude Code's own list.** This folder's sessions are shown even when nothing is running — before, a session disappeared after a restart until you opened it again. They are sorted by last conversation, newest first.
- **Archived section.** Sessions with no conversation for longer than Claude Code's *Archive Inactive Sessions* setting are collected in a collapsed *Archived* section, and a new archive button moves a session there by hand (restore brings it back). An archived session returns by itself when it gets a new message. Sessions archived by hand inside Claude Code cannot be detected.
- **Times are now based on the last conversation**, not on when the log file was last touched. A session that was only reopened no longer shows as *Just finished*.
- **Files being edited right now** get a green spinner in the Changed files view (a blue bell while an edit waits for your approval).
- Row buttons now appear only on the row under the mouse, in place of the time, so titles are no longer cut short to make room for them.
- New setting `sessionListDays` (default 90).
- If the Sessions view says *There is no data provider registered* after updating from 0.6.0, reload the window once.

## 0.10.0

- **Much faster first read**: large logs are read only from where the selected time range starts, and recent commits are read with one git call per repository instead of one per commit. In our test the first read went from about 4.5 s to 0.7 s (646 MB → 119 MB read, 150 → 10 git calls) with identical results.
- Sessions that were read first are shown while the rest is still loading.
- New setting `sessionDetails`: turn off the second line for a compact one-line list.
- *Review all changes* now tells you when files were left out because there is no recorded change to compare.
- Tests are part of the repository (`npm test`).

## 0.9.1

- The change-size tooltip now says what it counts: lines added and removed within the time range of the Changed files view, with every edit counted.

## 0.9.0

- **What it is doing now**: working and waiting sessions show their current step (*Running: …*, *Editing …*, *Thinking…*) on a second line; also in tooltips and the status bar tooltip.
- **Change size** per session: `+added −removed` and a five-square green/red bar.
- **Color legend** behind a new **?** button in the Sessions view.
- Checked in light themes.
- Description and keywords now mention Codex.
- Fixed: Claude Code's API request copies in the log were read as new tool calls, which made finished steps look unfinished and slowed the first read.

## 0.8.0

- **Review all changes**: one click opens every file a session changed in a multi-file diff. Edit-tool and commit-only files now compare against the file as the session left it, so other sessions' later edits don't get mixed in.
- **Status bar summary** of working · waiting · just finished sessions, with a warning color while a session waits for you.
- **Codex sessions** (`~/.codex/sessions`, `apply_patch` edits) shown with a *Codex* tag.
- Extra "waiting for you" signal from approval-hook marker files (`attentionMarkerDir`).
- Read cache: reopening VS Code no longer re-reads all logs (about 4 s → under 0.1 s in our test).
- File colors now follow git: green `A` created, yellow `M` modified, red `D` deleted, grey `?` guessed. The purple `C` and yellow `S` marks are gone.
- Fixed: diffs split into several hunks could show "Could not read the content".

## 0.7.1

- Sessions view toolbar: **New session**, **Active** (show running sessions only) and search by title.
- Screenshot in the README; source code and issue tracker on GitHub.
- No longer marked as preview.

## 0.7.0

- Sessions view redrawn with larger rows, like Claude Code's own session list.
- Status colors now match Claude Code: green working, blue waiting for you, orange just finished (last 10 minutes), grey idle.
- New "Just finished" state.

## 0.6.1

- Changed files view: sessions from other folders are grouped by folder and collapsed, like the Sessions view.

## 0.6.0

- English user interface by default; Korean is used automatically when VS Code's display language is Korean.

## 0.5.0 — first public preview

- Session status view: working / waiting (approval or answer) / idle / off, with time in state; current-folder sessions first, other folders grouped and collapsed.
- Changed files per session from Edit/Write results, Claude Code shell edit records, session commits and shell-command guesses.
- Click a session to open its Claude Code conversation; click a file to open a diff.
- Read-only; parsing on a worker thread with incremental reads.
