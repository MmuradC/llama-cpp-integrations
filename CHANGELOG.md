# Changelog

The 1.x numbers below 0.1.0 were internal builds made before the first public release.

## 0.2.0: rebased on llama.cpp v1.2.0

- **Rebased on llama.cpp v1.2.0** (`7b923e60`). v1.2.0 rebuilt the parts the package used to patch: the MCP client moved to its own library, tools come from extensions, and the app has its own tool permission modes. The package now adds itself as an extension (`panel/frontend/extension`): its tools (plan, memory, skills, jobs, `ask_user`, file undo) are one more tool source, and its slash commands join the chat form's `/` picker. Fewer files of llama.cpp are replaced (43, down from 51).
- **Permission modes are llama.cpp's.** The package's Manual, Accept Edits and Auto modes, the per-chat mode store and the mirror file for the files MCP server are gone. Use llama.cpp's Always ask, Auto and Bypass. A group's saved mode maps to them (Manual to Always ask, the others to Auto); `/permissions` sets Auto or Always ask.
- **MCP servers are llama.cpp's.** The package's own MCP client changes and the `/mcp` peek are gone; add servers in llama.cpp's settings.
- **Settings and the greeting follow v1.2.0.** The Settings dialog saves each field as it changes, so the package's save-on-close patch is gone.
- **Lost for now:** the phase line in Background tasks tells only "waiting for the model" and "running a tool" (it no longer knows about backups and the device check).

## 0.1.1: the release builds carry the web UI

- **The ready-made builds had no web UI.** In 0.1.0 the release workflow let CMake build the UI; when that step failed, CMake only printed a warning and `llama-server` shipped without an interface (`/` answered 404). The workflow now builds the UI in its own step, which stops the job on failure, and fails the job when the binary does not embed any UI assets. The 0.1.0 archives are affected (checked on Linux; the Windows build log showed the same warning); use 0.1.1.
- `verify.py` has `--no-ui-dist` for an install made without the prebuilt UI, and the UI needs Node.js 24 (npm 11+): npm 10 rejects its lock file.

## 0.1.0 (first public release): skills you can edit, a machine-aware folder picker, no Plan mode

- **The "Long chats" card is gone from Integrations.** Its switch and token threshold only wrote `llama.autoCompact` and `llama.autoCompactTokens` to the browser; nothing read them, because automatic compaction left the package when llama.cpp got `/compact`. The two keys are unused and can be deleted.
- **The Model sources and Local models pages are gone.** llama.cpp's own Models manager (Settings, Show Models) loads, unloads, hides and deletes models and shows downloads, so the package no longer ships a second one. Removed `POST /api/local/action` and `POST /api/local/download`; `GET /api/local/models` and `/api/local/downloads` stay for the download notices.
- **Projects now live in llama.cpp's Groups.** The package no longer has its own Projects section: llama.cpp v1.1.1 has Groups, so a group's menu gets a **Settings** entry with what Projects added (instructions, memories, working directory, model, permission mode), and a new chat in the group starts with them. Groups themselves now sync between your devices (they do not in llama.cpp), through the same panel records as before. An earlier Projects database is moved once: each project becomes the group of the same id, its chats join it, and a copy of the old records stays in the browser's localStorage under `llamaPanel.projects.backup`. Removed: the Projects panel in the right bar.
- **Hugging Face now lives in llama.cpp's own Discover Models.** The package no longer ships a second Hugging Face page: llama.cpp v1.1.1 has Discover Models, so the package adds what it lacked. Each quant row there now says whether that file fits this machine's GPU, partly runs on the CPU, or is too big, from a new `GET /api/local/hardware`. Removed: the Hugging Face panel page, `GET /api/hf/search` and `/api/hf/quants`. Turn on Discover Models in Settings to use it (router mode only). The RAG "no embedding model" hint now points to it.
- **The device chip shows only once a device is set.** "Set the device" no longer sits under every empty composer; until a device is chosen it lives in the + menu (when more than one machine is known), like the working directory. `/device` still works.
- **The built UI left the repository.** `ui-dist/` (about 9 MB of hashed chunks that changed on every build) is no longer committed. The release workflow builds it and ships it in the source package, so a user without Node.js installs from that package; from a `git clone`, run `install.py ... --build-ui` (Node.js 24 or newer, npm 11+). The release archives never used it: they build the UI with CMake.
- **The remote and Hyprland MCP servers found the panel.** They called `127.0.0.1:9011` unless `LLAMA_PANEL_URL` was set, but the panel's default port is 9010, so a stock install got connection errors from `remote_exec`, `remote_read`, `hypr_*`. They now use `LLAMA_PANEL_URL`, else `PANEL_PORT`, else 9010.
- Hardening found in a review of the backend: a RAG document is capped at 200 MB (it was read whole into memory and disk with no limit); `remote_exec` answers 400 for a `timeout` that is not a number and caps it at 600 s; the second host's pin directory is shell-quoted before it reaches `ssh`.
- **Right panel peek.** The cards beside the chat (Reasoning, Background tasks) no longer sit under the right panel while it slides in over the page on hover; they step aside by the panel's width.
- **`panel/backend/server.py` split.** The 5300-line file is now the route table, the middleware and the entry point (about 320 lines); the handlers moved into `panel_*.py` modules, one concern each (core, dashboard, catalogs, usage, store, settings, remote, files, pins, uploads, model_info, relay, background, architecture, rag_routes). The route table is unchanged (87 routes, same handlers), and `python panel/backend/server.py` still starts the panel. The tests patch the module that uses a name.
- **Panel token.** A request that does not come from the panel's own machine (another computer, or a proxy such as `tailscale serve`) now needs the panel token, `Authorization: Bearer <token>`, or it is refused with 401. The token is `PANEL_TOKEN` or a random value created in `mcp-secrets/panel-token` (mode 0600) on first start. The UI keeps it in the browser after one visit to `http://host:8080/#panel-token=<token>` (or asks for it once), and sends it on every panel call, the live feed (`?token=`) and RAG uploads. The panel's own machine, the MCP servers and `llama-server`'s relay are unchanged. A setup that reaches the panel through a proxy on the same machine now needs the token too. Rebuild `ui-dist/` to get the new UI.

- **Release downloads.** The release workflow attaches the Windows, macOS and Linux archives (and the source zip) to the tag's release when it already exists, instead of leaving them in a draft beside it. That is why v0.1.0 showed only the source zip.
- **Security, when the panel listens on the network.** The remote-model relay (`/v1/chat/completions`, which spends your API keys) only answers loopback, where `llama-server` calls it, and `/api/panel/restart` only answers this machine's tools. Pasted images are capped at 32 MB. Staging files moved from the shared `/tmp/llama-panel` to a per-user directory with mode 0700. SECURITY.md describes what the panel protects.
- The UI no longer throws uncaught errors when the panel is briefly unreachable: the first sync still runs when the device cannot register, and a failed chat lock is asked again on the next heartbeat.
- Providers that publish no usage figure (Evren, ...) show "-" instead of "undefined req | 5h".
- `install.py --panel-port` writes the port to `config.json`; before, it changed nothing. An install that fails half way still records what it replaced, so uninstall can restore it.
- The panel reports the package version (0.1.0) instead of 1.6.0.
- On Windows, `install.py`, `uninstall.py` and `verify.py` no longer crash at the end when a path holds a character the console cannot show (for example a user folder with non-ASCII letters in its name); the character is printed as an escape.
- A panel running on Windows keeps an SSH device's folders as POSIX paths (`/home/me`, not `\home\me`), so files and commands on a Linux or macOS device are no longer refused as outside its folders, and `/` is still refused as the whole disk.
- `remote/exec` quotes its working directory, so folders with spaces work.
- The CI workflow runs on every push and pull request, and the e2e checks use the v1.1.1 composer.

- **Rebased on llama.cpp v1.1.1** (`1579b025`). The chat UI moved from `tools/ui` to `ui/apps/chat` upstream, so every overlay file was ported; check out `v1.1.1` before installing (see docs/install.md for upgrading an older tree).
- **Upstream features replace ours where they overlap.** llama.cpp now has conversation compaction (`/compact`), the context gauge, background shell tasks and its own chat scrolling, so the package's versions are gone: no `/prune`, no `job_start`/`job_status`/`job_stop` tools, no automatic compaction or context shortening inside a tool loop. The per-call `description` argument is gone too; llama.cpp's shell tool has its own.
- The agent loop is llama.cpp's new harness. The panel's client tools (memory, skills, plan, `ask_user`, file backups and undo), chat devices, permission modes, the phase line, the tool budget warning and tool name aliases now hook into it; the empty-turn nudge and the retries for unreadable calls are not ported.
- **The right bar follows the new sidebar.** Same glass surface, the integrations mark in the same round key (it is the open and close toggle, showing the arrow on hover), and the same collapsed state on a desktop: only the mark shows, hovering it slides the panel in over the page, a click pins it open. The icon rail is gone, as on the left; rows and headings use the sidebar's radius, selected-row look and section heading.
- **Installing over an earlier install upgrades it.** Files the previous version wrote are replaced without `--force`, the panel is updated in place, and uninstall still restores the original llama.cpp files. A second install run no longer drops the backups from the install state, which made uninstall delete replaced files instead of restoring them.
- **A new browser no longer starts on a paid remote model.** Remote relays always report loaded, so the automatic pick now skips them and takes a local model; a remote one is used only when you choose it.
- A model whose `/props` fails (a remote model while the panel is down) is asked again after 30 seconds, not in a tight loop.
- Remote provider models take no `--models-max` slot and are never measured or evicted by the new memory-aware scheduler.
- **Memory in the UI.** Integrations lists the model's saved notes like the skills: see, add, edit and forget them.
- **Split opens by the golden ratio.** A new pane takes 38.2% of the last column (61.8% stays), as Hyprland's dwindle layout does.
- Security: `mcp` 1.29.0 -> 1.30.0 (fixes the five Dependabot alerts: OAuth credentials sent to a server-chosen authorization server, bearer tokens for another resource, cross-origin redirects, `$ref` fetching and unbounded sessions).
- Every panel page now opens only as a peek over the chat; its address (a typed link, a reload) opens the peek instead of a full page.
- The "Open page" button is gone from the side panels (peeks).
- **Refresh on provider pages.** OpenCode, OpenRouter, NIM, Z.ai, Evren and the other providers get a "refresh" link that fetches the model list now, past the five-minute cache.
- `PANEL_TRUSTED_KEY_HOSTS` lets chosen addresses (your laptop) change API keys from the UI; commands and files stay local only.
- **Qwen4 models load**: v1.1.1 supports them, so `patches/qwen4-model.patch` and the installer's patch step are gone.
- `install.py --listen ADDRESS` (with `--origin`) lets the panel answer other machines, so the UI works from another computer. The panel then also listens on `127.0.0.1`, where `llama-server` sends remote provider models; before, binding a Tailscale or LAN address made every remote model fail with `proxy error`.
- **Model search filter.** "Fits my GPU" is now "Fits my machine": a big mixture-of-experts model also counts when a 2-bit file fits GPU plus RAM (35B on a 6 GB card with 15 GB RAM), not only when its Q4 file fits the GPU.
- The "Always on" checkboxes follow the black and white theme.
- **Download progress.** A model download shows its bytes so far on the Hugging Face page, and a notice appears when it finishes or stops, wherever you are in the UI (`GET /api/local/downloads`).
- **RAG without an embedding model.** When RAG reports that its model was not found, the error links to the Hugging Face page already filtered to embedding models.
- **Lookup table without an engram/ folder.** A repeated last shard across quants is now counted as the on-disk lookup table, so fine-tunes such as SC117 Qwen4-35B show their real memory (IQ2_XS 13 GB, not 24 GB).
- **Projects sync between devices.** Projects, their instructions and memories, chat assignments
  and pending memory proposals are shared through the panel (`POST /api/projects/sync`). What a
  browser already has is uploaded the first time.
- Unreadable stored tool calls no longer break later requests.
- **RAG.** Safer writes, heading-aware chunking, oversized embedding batches are split, `markitdown`
  can run from its own environment, a re-uploaded file replaces the old one, uploads show a queue
  with progress, and the collection list names its documents.
- **Back button in the floating window.** Every section opened inside it has a way back.
- **Groq, SambaNova and Cerebras** as providers on the Providers page; their pinned models reach the chat
  model list (needs a rebuilt `llama-server`).
- **RAG Collections** open again inside the floating window.
- **One Devices card** for open browsers and SSH machines; add, edit and remove machines there.
- **Loading screen** in the app's theme instead of a white page while the interface loads.
- **Device chip on a new chat** shows the pick and keeps it; the folder picker follows it (it no
  longer has its own Machine menu).
- **Skills** are shown as cards, up to four in a row, each with an
  **Always on** switch.
- The **Conversations** card (export, import, compaction model) is gone from Integrations.
- Releases and the Arch package use llama.cpp's default port, 8080 (was 8484).
- Models and Hugging Face pages, plan card, reasoning and tool lines: interface fixes; no second
  "Processing" line while the reasoning block is showing.

- **Skills: add, edit, delete.** Settings > Skills has *New skill*, *Edit* and *Delete*
  (`POST /api/skills`, `DELETE /api/skills/{name}`). Writes go to one folder that outranks the
  others (the first `SKILLS_DIRS` entry, else `~/.config/llama-ui/skills`), so editing a skill that
  ships with the package makes your own copy and deleting that copy brings the shipped one back.
  A delete moves the folder to `.trash/` instead of erasing it.
- **Folder picker with machines.** When the panel knows more than one machine, the working-directory
  picker gets a *Machine* menu, lists files as well as folders, and using a folder (or clicking a
  file) sets the chat's directory and device together. On the new-chat screen the machine is kept
  until the chat exists.
- **Plan mode removed.** The permission menu is Manual / Accept Edits / Auto. A chat or file that
  still says "plan" is read as Manual.
- **Usage card follows the sidebars.** It tracks the chat column on every frame while a sidebar
  opens or closes, instead of jumping afterwards.
- **Summarize setting** shows its real default (80% of a local model's window, 160,000 tokens for
  remote ones) instead of "automatic".

- **Notifications over plain http.** Settings > Integrations explains how to allow them in
  Firefox, FirefoxPWA and Chromium; Side sections got "Restore the defaults".
- **Arch package** in `packaging/aur`, and two manifest entries fixed so a clean checkout
  installs again.

## 1.6.0: task plan card, and `/compact` always finishes

- **Task plan.** The model gets an `update_plan` tool. For work with three or more
  steps it posts a checklist and ticks it off as it goes; the list is drawn above the
  chat form (dashed circle = pending, spinner = in progress, check = done) with a
  "Running <tool> 4m 23s" line while it works. It is read from the newest
  `update_plan` call in the open branch, so nothing extra is stored and it follows the
  chat between devices. It goes away when a reply ends with every step done, or when a
  new message starts; a finished plan does not come back while later requests run
  (one with steps left does, so continued work stays visible).
- **`/compact` cannot stop half way.** The step that removes the replaced messages used
  to depend on the chat still being open; a reload or chat switch during the summary
  left the old history on screen and said nothing. A "prune pending" mark is now written
  with the summary and finished on the next page load, in any chat; failures and "nothing
  to remove" are reported instead of skipped.
- **Chats on another machine.** The built-in file and shell tools run where
  llama-server runs. In a chat that has a working folder and is set to a remote device,
  they are now answered with "this folder is on <device>, use remote_exec /
  remote_read / remote_write" instead of failing with an empty `[exit code: -1]`.
  Chats without a folder, or set to the host, are unchanged, and so are MCP tools.
- **Phones.** On narrow screens the permission mode shows its icon only so the send
  button stays on screen, panel page titles start below the floating corner buttons,
  the plan card gets its own room under the last message, long `ask_user` options wrap,
  chat rows show their menu without hovering, fields no longer zoom on focus, and
  `/split` says why nothing opens. The send button now runs a slash command, as Enter
  does, on every screen size.
- **Notifications.** The switch on the Integrations page (right bar, "Integrations" row;
  or `/notify on|off|test`) tells you when a reply is ready, a question or a tool approval is waiting, or the
  turn limit paused a run, while you are not looking at that chat. The tool loop runs
  in the browser, so the tab has to stay open, and browsers only allow notifications
  over https: see [Serving over https](docs/configuration.md#serving-over-https).

- **Side sections.** Reasoning, the chat's work and the chat's media are drawn in the
  empty space on either side of the chat, not inside the left or right bar (which are
  unchanged). On the left, **Media**: a thumbnail grid of what you attached and what
  tools brought back, each opening the preview, with "Show" to jump to its message. On
  the right, **Reasoning** (the newest turn, written live; arrows step through the
  turns) and **Background tasks**: one row per tool call (running, done, failed, cut
  short, denied), the last lines of a running command, a line saying what the loop is
  waiting for ("Waiting for you: allow edit_file?", "Backing up the file before the
  edit | 12 s"), and, while the right bar is closed, the remote model requests and
  model loads it lists. A row opens to the whole command (or the arguments) and what it
  printed. The chat keeps only what is still happening: a "Reasoning..." line while the
  model is thinking, and one line per tool call that is running, was refused or cut
  short, or reported an error; a call that finished well leaves nothing in the chat (web
  search results and images read from disk keep their blocks). Click a line to open its
  row. Cards are centred in the space on their side. A side with less than 240 px of
  room (bars open on a laptop, a tablet) gets chips instead of cards that open the card
  over the chat, and a phone gets the same chips with a bottom sheet. Click a card's
  title to fold it; its one button hides it (its chip stays). "Show reasoning in the chat
  instead" and "Show tool calls in the chat instead" bring the old blocks back. The
  choices are kept in this browser only. A split-screen pane keeps the old blocks.
- **A message typed while an answer arrives** no longer drops the tool call in that
  answer unseen: it is marked "interrupted by a new user message" in the history. The
  step that saves the previous version of a file before an edit gives up after 15 s and
  the edit goes ahead; the built-in file and search tools give up after 120 s instead
  of waiting on a dead connection forever.
- **Background jobs.** `job_start` runs a long command detached on the llama-server
  machine (`~/.cache/llama-jobs/<id>/`) and returns at once; when it ends, a message is
  sent into the chat and the model reports. The Background tasks card lists the chat's
  jobs with a Stop button; `job_status` and `job_stop` do the same for the model. Only
  auto mode starts one without asking. The page has to be open: otherwise, or while
  another chat is shown, the report is sent when the chat is next opened. The job list
  is per browser, and a llama-server restart ends running jobs. The shell tool's
  description now tells the model that nothing wakes it for a `nohup`/`&` command.
- **Remote providers.** A dropped answer (`ReadError`) is retried once even after
  connection retries; before, a few connect failures used up that one retry.
  The first attempt of every provider request now goes through one shared connection
  pool (idle sockets expire after 20 s, under what Z.ai keeps), so an agent loop's next
  turn skips the TCP and TLS handshake: measured from the server, about 0.5 s less per request
  on Z.ai, 0.13 s on opencode and OpenRouter. A retry still opens its own connection.
  HTTP/2 was measured too and gained nothing over the pool.
- **Fixes.** `/mcp` opens the MCP peek instead of a 404, `/context` opens the context
  card again, the Local models page loads (its endpoint was caught by the generic
  provider route), and it and the Models page count the same files; remote presets
  such as Evren's are no longer counted as local.

## 1.5.0: `/compact` keeps the recent turns and a real summary

- The summary follows a fixed outline (request and intent, decisions and findings,
  files/commands/tools, errors and fixes, open work, current state) instead of one
  terse paragraph, and its length limit follows the model's window (2048-8192 tokens,
  4096 when the window is unknown) instead of a fixed 1024. On a 16k-character
  transcript with 45 planted facts the old summary kept 1 and 12 of 45 (it ran into
  the limit) and the new one kept 45 of 45, both runs.
- The newest two user turns (up to 24,000 characters) stay word for word. The summary
  is written between the summarized part and those turns, so the next request is
  system prompt, summary, kept turns, new message. A turn too big to fit is
  summarized instead.
- The summary is stamped just before the kept turns: the UI orders the active path by
  timestamp, and a summary stamped with the time of the compaction sorted after
  them and cut them out of every later request.

## 1.4.0: `/undo`, `/tools` and a smarter command picker

- **`/undo`** puts back the file the model edited last in the chat; every call goes one
  edit further back (each restore consumes its backup and keeps the version it
  replaced as a `safety` copy). `/undo list` shows the backups, `/undo <path>` names a
  file. `file_restore` follows the same rule.
- **`/tools`** shows how many tools the chat sends and the token cost (about 14,800
  tokens for 71 tools on the reference server, 2,500 for the built-in set), and
  `/tools full|core|chat|off` or `/tools only <mcp servers>` stores a tool policy on the
  chat. `core` is the built-in file and shell tools plus the panel tools, `chat` only
  the panel and browser tools.
- The command picker now lists a command whose **name** matches what you typed first
  (`/tools` used to open `/device`, whose description mentions tools).

## 1.3.0: memory, questions and file undo

Three browser-side tools, defined in `utils/client-tools.ts`, work with any model that
can call tools and need no MCP server or llama-server change:

- **Memory:** `memory_save`, `memory_list`, `memory_read`, `memory_forget`. Notes are
  markdown files in `<panel state>/memory` (API `/api/memory`, at most 200 notes of
  20 KB). The index, with short notes shown in full, is added to the system prompt of
  every ordinary request (not to a compaction's summarization call).
- **Questions:** `ask_user(question, options, multi_select)` shows a card with the
  options, a free-text field and Skip, and returns the answer to the model.
- **File undo:** before `write_file` or `edit_file` changes a file, a copy goes to
  `~/.cache/llama-undo` on the llama-server host (the newest 200 are kept).
  `file_backups` lists them and `file_restore` puts one back, backing up the current
  version first.

Read-only and asking tools are approved in every permission mode; changing notes or
restoring a file follows the same rule as editing files (auto and accept-edits allow
them, manual and plan ask).

## 1.2.1: agent recovery and context

- **Silent turns:** a turn with no text and no tool calls that follows tool results is
  answered with a nudge (at most twice in a row) instead of ending the flow; before this
  the user had to type "Continue".
- **MCP tool index:** `Unknown tool` first reconnects and re-lists the servers, and the
  error names the closest real tools.
- **`stream: false`:** the remote relay folds its stream into one `chat.completion`
  instead of answering with SSE.
- **Automatic compaction:** before a message is sent, a chat whose last request carried
  >= 80% of a known context window (or 160k tokens when the window is unknown) is
  summarized like `/compact`. `localStorage` `llama.autoCompact` = `off` disables it,
  `llama.autoCompactTokens` sets the threshold.

## 1.2.0: new pinned base

1.2.0 is pinned to `d854d98` (upstream `master` as of 2026-10-26) and carries
every local change that used to live directly in the llama.cpp checkout:
shared conversation store, split screen, context gauge, remote devices, the
Obsidian and Hyprland MCP servers, the Evren provider and `panel/deploy.sh`.
A checkout at `d854d98` plus this package reproduces that tree file for file.
The old standalone `sync_store.py` endpoints are gone (the shared store
replaced them). The shared store keeps one row per message in a SQLite file
(`conversation-sync/store.sqlite3` in the panel state directory); the first start
imports an older JSON layout once and leaves those files untouched. The remote-device list now defaults to this machine only;
add others to `remote-devices.json` in the panel state directory.

## 1.1.x

Conversation compaction is included as of 1.1.0: `/compact` summarizes the active chat, keeps the original messages in IndexedDB, and prunes routine rows from the transcript.

1.1.1 fixes the command's result notification: the outcome stays on screen (8s for success, 20s for a failure) and a failure also logs its reason to the browser console.

1.1.2 keeps each summarization call under 64k characters (splitting a single oversized turn into several batches) so a provider in front of a large-context remote model cannot time the stream out mid-prefill, treats a stream that ends on `finish_reason` without `[DONE]` as complete, retries a dropped summary request once, and reports a stream that ends early instead of silently accepting a truncated summary.

1.1.3 lets images be pasted into a chat using a remote provider model: the router used to publish every pinned remote model as text-only (a placeholder, not the provider's real capability), which made the UI reject a pasted screenshot before sending it. Remote models are now advertised with image input and the provider's own error is surfaced if its model cannot read images. Local models are unchanged and still use the modality read from their GGUF/mmproj.

1.1.4 makes chat auto-scroll actually stick: the view follows a streaming reply while it is at the bottom, stops following when you scroll up with the wheel, touch or keyboard, and resumes as soon as you reach the bottom. Previously any upward scroll delta was read as "the user scrolled up", so a reflow above the viewport (an image or code block settling) detached the view permanently, and the scroll-down button could not appear because it also required a route parameter the hash router never supplies.

1.1.5 fixes creating a project in the panel's Projects section when the UI is opened over plain HTTP (a tailnet or LAN address): `crypto.randomUUID()` only exists in secure contexts, so the create button failed before writing anything. Ids are now built from `crypto.getRandomValues()`, which has no such restriction. The provider pages' copy buttons and the model list's copied-id button get the same treatment: `navigator.clipboard` is also secure-context-only, so they now fall back to the legacy copy path instead of doing nothing.
