# pi-config

A collection of extensions, themes, subagent definitions, and workflow prompt templates for
[Pi Coding Agent](https://pi.dev) (`@earendil-works/pi-coding-agent`).

English | [中文](docs/README.zh.md)

---

## Features

- **Terminal UI and status bar.** Mode-colored prompt indicator, collapsible pastes and long user
  messages, grouped read/search/bash tool cards with standalone file-edit diffs, formatted
  Markdown, a two-line telemetry footer, and a `/context` token breakdown.
- **Adaptive compaction.** Percentage-based `/autocompact` threshold that scales with the active
  model's context window, compacts at turn boundaries without aborting tool loops, and keeps
  summaries structured.
- **Session recall and micro-compaction.** On-demand `#seq` recall after compaction, same-project
  cross-session continuity, unchanged `read` deduplication, and cache-aware pruning of stale tool
  outputs.
- **Persistent memory.** Project (`.pi/MEMORY.md`) and global (`~/.pi/agent/MEMORY.md`) Markdown
  memory loaded at session start.
- **Dual-model routing and subagents.** Choose a lightweight default for auxiliary tasks with
  `/fast-model`. Four subagents (`scout`, `planner`, `reviewer`, `worker`) support three chained workflows.
- **Safety and workflow helpers.** Auto Mode command review, protected path guards, plan mode,
  session handoff, git stash checkpoints, interactive shell support, web search/fetch, and
  `.claude/rules/` loading.
- **Themes.** Graphite Light and Dark follow the terminal appearance. Tokyo Night and both Catppuccin variants remain available.

[Quick start](#quick-start) · [Context and recall](#context-memory-and-recall) ·
[Subagents and safety](#dual-model-routing-subagents-and-safety) · [Configuration](#configuration) ·
[Commands](#commands-and-shortcuts) · [Testing](#testing)

## Quick start

### Compatibility

Tested with Pi 1.8.0, 1.10.0, and 1.11.0. Use a Truecolor terminal for the full color palette.
Some UI extensions depend on Pi internals, so check the editor and tool cards after an upgrade.
The [regression suite](#testing) requires Node.js 22.18 or later.

### Install the full bundle

Clone the repository and enter its directory.

```bash
git clone https://github.com/ThomasZB/pi-config.git
cd pi-config
```

> [!WARNING]
> Both installer modes replace matching files and **entire directories** under
> `$PI_CODING_AGENT_DIR` (default `~/.pi/agent`). Back up any local changes in `extensions/`,
> `themes/`, `agents/`, and `prompts/` first.

**Choose one installation mode.** For a standalone copy, use the default mode.

```bash
./install.sh
```

For local development, keep the repository in place and link its files instead.

```bash
./install.sh --link
```

Run `/reload` in an open Pi session. If `settings.json` is missing, the installer copies
[`settings.example.json`](settings.example.json). For an existing configuration, it fills in missing
`theme`, `defaultTools`, and `web` settings. It leaves `auth.json`, `defaultProvider`, and
`defaultModel` alone. Use `/fast-model` to choose a model available from your provider.

### Other installation options

**Pi package manager.** Run `pi install /path/to/pi-config` for a local checkout, or install from Git.

```bash
pi install git+https://github.com/ThomasZB/pi-config.git
```

The package manifest registers extensions, themes, and prompts. To use the bundled subagents,
copy or link `agents/*.md` into your agent directory's `agents/` folder (normally `~/.pi/agent/agents/`).
Project agents in `.pi/agents/` are available when `agentScope` is `project` or `both`.

**Individual extensions.** Copy the desired files into `~/.pi/agent/extensions/` or a project's
`.pi/extensions/`. For `plan-mode/` and `subagent/`, copy the whole directory.

### Update another device

For a checkout, run `git pull --ff-only origin main` on `main`, then rerun the original installer (`./install.sh` or `./install.sh --link`). Link installs also need this step to pick up new files. Back up local edits to installed files first, as the installer replaces matching paths.

For a Git package, run `pi update git+https://github.com/ThomasZB/pi-config.git`. Use the source shown by `pi list` if it differs. Run `/reload` in each open session after updating.

## Terminal UI and status bar

`extensions/pretty-ui.ts` and `extensions/pretty-footer.ts` keep long tool runs readable.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/pretty-ui-dark.png">
  <img src="docs/images/pretty-ui-light.png" alt="Sample Pi session with grouped tools, an inline diff and a running command">
</picture>

- **Input and activity.** The `❯` prompt reflects the input mode. In truecolor terminals the editor
  border fades on hover and a single theme-colored pulse follows the active task. Start Pi with
  `PI_REDUCE_MOTION=1 pi` for static indicators and immediate hover feedback.
- **Paste and user-message folding.** Pastes exceeding 5 lines or 400 characters collapse to
  `[paste #N +M lines]` inside the editor; sent user messages exceeding 6 lines or 450 characters
  collapse to a 3-line preview in the chat stream. Toggle either by clicking, `/fold`, or
  `Ctrl+Alt+F`.
- **Tool grouping and standalone diffs.** Intermediate reasoning before tool calls folds away to 0
  lines once execution starts. Consecutive read, search, bash, or `codemode` calls merge into a
  single clickable summary on completion. Errors remain visible. File changes from `write`,
  `edit`, and `codemode` remain
  standalone diff cards with a compact preview that expands on click or `Ctrl+O`. Toggle with
  `/compact-tools`.
- **Markdown and scrollback.** Renders formatted headings, framed code blocks, lists, and task
  checkboxes (`/pretty-md`). After `/compact` or auto-compaction, prior messages remain visible in
  the local scrollback while only the compacted context is sent to the model (`/history`).
- **Two-line footer (`/footer`).** Line 1 shows the working directory, git branch, extension
  statuses, active model, and thinking level. Line 2 shows the context usage bar, input/output
  token counts, prompt cache hit rate, cumulative cost, and turn count. Narrow windows prioritize the
  project, model, thinking level, and context usage. The bar shows the full window and changes
  color at 85% and 95% of the configured compaction threshold (or window if disabled).
- **Context breakdown (`/context`).** Calibrated against actual API token usage from the latest
  turn, splitting the window into `System & Memory`, `Tool Definitions`, `Messages`, `Tool Outputs`,
  `Autocompact Buffer`, and `Free Space`. It shows tokens saved by micro-compaction and lists the
  five largest entries by token count, each labeled with its `#seq` for recall.
- **Subagent progress.** Single, parallel and chained tasks have their own cards. Parallel workers
  stay in dispatch order. Queued workers show an open circle, and elapsed time starts when the
  process launches. Click to fold live rows or inspect completed output. Failures stay visible.
- **Graphite themes.** The installer defaults to `graphite-light/graphite-dark` and keeps existing
  selections. Try the pair with `pi --use-theme graphite-light/graphite-dark`. The previews use
  terminal backgrounds of `#FAF9F6` (light) and `#191A1D` (dark). Pi leaves your terminal background
  unchanged. You can still select `tokyo-night`, `catppuccin-mocha` or `catppuccin-latte` in `/settings`.
- **File previews.** Context and new files use syntax highlighting for recognized languages.
  Added and removed lines in edits keep their signs and use the theme's status colors.

### Copy code from a reply

Press `Alt+C` to copy the only fenced block in the latest saved assistant reply. The clipboard receives the block contents without fences, terminal wrapping, or an extra newline. With multiple blocks or none, a picker offers the blocks, full Markdown, and plain text.

Use `/smart-copy` to always open the picker, including when your terminal intercepts Alt. Press 1–9 to copy a numbered item, or use ↑/↓ and Enter. ←/→ browse older and newer replies on the current branch. Esc cancels. Pi's native `Ctrl+X` and `/copy` are unchanged.

## Context, memory, and recall

### Adaptive compaction

`extensions/compaction-model.ts` manages automatic compaction and summary quality without adding
tool schemas or system-prompt rules to the main conversation. The part without commands is
`extensions/compaction/auto.ts`, which a headless Pi can load by itself (`pi -e`). A project's
`.pi/settings.json` counts only when Pi trusts the project:

- **One settings panel.** Open `/autocompact` for global settings or `/autocompact -p` for this
  project. Set the automatic threshold, choose a compression method for the current model,
  select a text summary model (`compaction.model`), or compact now. Manual `/compact` uses
  the same method and summary settings. `/autocompact off` only disables threshold triggers.
  `/autocompact status` shows the effective settings and whether a request has successfully
  reused a native record. Opening the panel sends no test prompts.
- **Percentage-first thresholds.** `/autocompact` accepts percentages such as `80%`, scaling with
  any model's `contextWindow` (160K on a 200K model, 800K on a 1M model). Fixed token thresholds such
  as `160k` are capped at 80% of the active window so switching to a smaller model still compacts in
  time.
- **Turn-boundary triggering.** Auto-compaction runs at `turn_end` boundaries via
  `CompactionEntryDraft` (with an `agent_settled` fallback) so multi-step tool loops are not
  aborted mid-turn. It also intercepts `session_before_compact` so `/autocompact off` and custom
  thresholds take effect immediately. During mid-turn compaction, a custom summary target has
  five minutes for the whole text summary when a session model is available as a fallback.
  On timeout the session model rewrites the summary from the same cut; no partial text is kept.
- **Tail sizing and hysteresis.** The retained recent tail is sized to the room left below the
  trigger after the system prompt, tool definitions, and summary—and halved if needed so the
  compacted context lands well below the trigger. When only the latest step's tool results push
  context over the threshold, mid-turn compaction waits one step; after a compaction, the next one
  waits until context grows again unless compacting would free at least as much.
- **Structured state summaries.** Injects state-preservation guidelines into `/compact`,
  auto-compaction, and `/tree` branch summaries: separating verified facts from hypotheses,
  recording verification status of edits, preserving ruled-out approaches, and keeping recall
  pointers.
- **Codex native compaction.** Automatic mode recognizes direct `openai-codex` and local Magpie
  routes of the form `codex/<model>` or `<provider>/codex/<model>`. Enable native forwarding
  on each Magpie hop. For example, a local provider named `office` needs
  `magpie provider set office compaction=native`, and the gateway serving Codex needs
  `magpie provider set codex compaction=native`. If Magpie writes its own summary, Pi keeps
  its text summary and stops retrying that route for the session. After changing the gateway,
  reselect the method to retry.
  The compaction card shows when a native record was generated and updates after a successful
  request reuses it. If you compact immediately after starting, resuming or reloading Pi,
  only a text summary is available. Send a normal message first to capture a fresh request.
  When you restore a session, reload, switch models or navigate to a different branch, a hint
  above the editor tells you whether Pi will try to reuse the latest native record. Switching
  to another model uses the text summary. Switching back allows Pi to retry the original
  record if it is still the latest compaction on that branch. Check `/autocompact status`
  for the current model. The card shows the historical result.
  Pi always keeps its standard text summary. With native compression enabled, the current Codex main model also compacts the full
  context window. Each compaction costs one extra request against your quota and may take longer.
  The session file stores the encrypted compaction object and its validation state. Compatible
  requests use the new window without appending the old tail. If the result is incompatible or
  no longer valid, requests fall back to Pi's text summary.
  Your own messages stay in the new window word for word, because the encrypted object only
  paraphrases them. A message over about 1,000 tokens (usually a pasted log) keeps only its
  beginning and end, and all of them together stay under about 16,000 tokens, newest first;
  `session_recall` finds the rest.
  Creation requires a recent matching Codex request to reuse the filtered input. A custom
  `/compact` focus, overflow recovery, blocked images, or no matching request (for example,
  immediately after `/resume`) uses text compaction only. Existing checkpoints can still be
  replayed after a restart on direct Codex and recognized Magpie routes. Other gateways opted
  in with `prefer` use a process-local identity and fall back to text after a restart.
  If Codex explicitly rejects a record before returning any content,
  the extension marks it invalid on that branch and requests one retry with the text summary.

### Session recall and micro-compaction

`extensions/session-recall.ts` provides the `session_recall` tool and the `/recall` command.

- **Post-compaction recall.** After manual or automatic compaction, the system prompt includes
  the range of summarized entries and an index of up to 15 of the most recent user messages
  in that range. Use `session_recall` to search earlier messages and tool outputs or read the
  original text of an entry by `#seq`.
- **Cross-session continuity.** Indexes recent prior sessions in the same working directory (`cwd`)
  so a new session can inspect earlier work via `session_recall` (`session_id: "previous"` or
  `scope: "project"`).
- **Unchanged `read` deduplication.** Intercepts repeat `read` calls for files still intact in
  context when the content is unchanged, replacing them with a single-line `#seq` reference without
  invalidating the prompt cache. If the file was modified externally, the full new content passes
  through and the older snapshot is marked superseded.
- **Cache-aware window pruning (off by default).** `/recall compact` runs it once and `/recall on`
  keeps it on. Folding rewrites earlier messages, so everything after them loses the prompt cache
  and, on models that bind reasoning to the text before it (GPT-6.2 and later, Claude 5.x), the
  reasoning too. On new user prompts (including `steer` and `followUp`),
  `fastModel` inspects a compact summary of open large tool outputs to fold finished exploration
  logs while keeping active source files. Each candidate is gated by a position-aware suffix cache
  ROI check: outputs near the tail fold cheaply, while early outputs behind a large hot prefix wait
  until expected multi-turn savings outweigh the cache rewrite cost or the cache TTL
  (`cacheTtlMinutes`, default 6 minutes) expires. Folded outputs preserve head/tail excerpts and a
  `#seq` pointer.

### Persistent memory

`extensions/memory.ts` keeps durable Markdown notes in `<cwd>/.pi/MEMORY.md` (project scope) and
`~/.pi/agent/MEMORY.md` (global scope), injecting non-empty files into the system prompt up to 200
lines or 25 KB per file. The prompt keeps what the files held at the start of the session or its last
compaction; notes you save later reach the model as messages. The agent reads and updates notes through the `memory` tool (with
deduplication and size warnings); users can manage entries directly with `/remember [-g] <note>`
and `/memory [edit|edit-global]`.

## Dual-model routing, subagents, and safety

### Fast model

Use `/fast-model` to set `fastModel` in `settings.json`. It provides a shared default for
compaction, `/tree` branch summaries, `scout`, smart micro-compaction, and Auto Mode command review.
For compaction, these settings affect only Pi's text summary, not the native Codex request.

- Set `compaction.model` and `compaction.thinkingLevel` for compaction and branch summaries.
- Set `subagent.models.scout` to select a separate exploration model. By default, Scout asks the model
  to disable thinking. Smart micro-compaction uses the lowest available level if the model requires thinking.
- The `--fast-model` and `--compact-model` flags affect compaction, branch summaries, and smart
  micro-compaction for the current run. Scout and Auto Mode read their own settings and environment
  variables independently of these flags.

### Subagents and workflows

`extensions/subagent/` spawns isolated `pi` subprocesses in three execution modes: single
(`{ agent, task }`), parallel (`{ tasks }`, up to 8 tasks with 4 concurrent), and chained
(`{ chain }` with `{previous}` placeholder). Four agent definitions live in `agents/`:

| Agent | Purpose | Model | Tools |
| :--- | :--- | :--- | :--- |
| `scout` | Codebase exploration (`omitContextFiles: true`) | `fast` (`thinking: off`) | `read`, `grep`, `find`, `ls`, `bash`, `codemode` |
| `planner` | Implementation plans from recon context | Session model | `read`, `grep`, `find`, `ls` |
| `reviewer` | Code quality and security review | Session model | `read`, `grep`, `find`, `ls`, `bash` |
| `worker` | Independent diagnosis, experiments, implementation and verification | Session model | Default tools |

Use a scout to locate evidence and a worker to own an outcome. The model delegates when work splits into independent parts or when it does not know yet where to look, and does small parts itself. A worker can delegate once more; the layer below it cannot. A worker defaults to the session model and thinking level, with a fresh conversation but shared files. Pass relevant evidence and constraints. Both `subagent` and `background` select by role, not by per-call model. Set `subagent.models.worker` in project or user settings to override the worker model.

Three workflow prompt templates in `prompts/` chain these agents: `/scout-and-plan <task>`,
`/implement <task>` (`scout -> planner -> worker`), and `/implement-and-review <task>`
(`worker -> reviewer -> worker`).

Each `scout` gets 600 seconds and 50 turns by default. It stops after 120 seconds without model or
tool progress, or if it repeats identical tool calls. At the next turn after 80% of the time has
elapsed, or on the last allowed turn, it switches to answering with the evidence collected. If a
limit interrupts the run, the error includes available partial text and source references.
Subagent token usage and cost roll up
into the session and footer, while the footer's turn count and latest cache hit rate reflect only the
main conversation. See [`extensions/subagent/README.md`](extensions/subagent/README.md) for details.

### Automatic research mode

For substantial, open-ended investigations the main model can start research on its own, including partway through a task. No command or keyword is required. It uses `research` to keep a short working note on the objective, evidence and open questions. The notes stay in the conversation where they were written. A compaction puts the latest one behind its summary. They follow the session branch through resume, not into unrelated sessions or delegated agents. The model updates or closes it as work changes. This does not grant permissions, launch a timer or force another turn.

In the TUI and RPC, a background subagent can use `report` to flag important findings before completion. The parent can redirect it with `background({ action: "send", id: 1, message: "Check the failing sample first" })`. Messages are queued for a turn boundary, not a live interrupt or a delivery guarantee if the child is exiting. Only active jobs can exchange messages; resuming research does not resume processes. There is no need to poll.

### Background tasks

Try asking “Run the slow tests while you investigate the recent changes. Follow up on any failures.” The model can choose `background` for a Bash command or one user-level subagent. It uses the existing tool and its permission hooks. The corresponding tool must be enabled.

In the TUI and RPC, Pi passes completed results to the model together after the current tool calls finish. If a result arrives while the model is writing its final answer, Pi can continue once for that batch. When idle, Pi groups results that arrive within 200 ms and wakes once. No polling is needed. Print and JSON sessions wait for the result.

- The model can use `background({ action: "list" })` for running jobs and recent output, or `background({ action: "stop", id: 1 })` to cancel one without a follow-up.
- By default, progress is visible in the footer and `action: "list"` without waking the model. For sparse Bash output, start with `monitor: true` or use `background({ action: "subscribe", id: 1 })`. Use `action: "unsubscribe"` with the same ID to silence progress without stopping the job. The TUI also accepts `/jobs subscribe 1` and `/jobs unsubscribe 1`.
- Subscriptions send the latest output snapshot on change, not a lossless event stream. The first update waits one second; further updates are at least 30 seconds apart per job. Each batch can trigger a model request. Completion supersedes pending progress and is always delivered unless cancelled.
- Completion messages include up to 8,000 characters of Bash output, or up to 30,000 from a subagent, and a temporary file path for larger results. Pi’s own full-output file is reused when available.

Use `/jobs` to see active tasks, `/jobs stop 1` to cancel a task, or `/jobs stop all` to cancel all. The model is told which tasks you cancelled. Tasks belong to the current session. Esc stops only the current turn: background tasks go on, and their results wait for your next message instead of waking the model. Moving in the session tree cancels the tasks that the new branch did not start. Reloading or exiting cancels all of them.

### Safety and utilities

These controls help prevent accidental edits. Tools still run with your account's filesystem
permissions. Both `scout` and `reviewer` can run `bash`, and their subprocesses can run without
extensions. Use a sandbox if you need filesystem isolation.

- **Auto Mode command gate (`extensions/permission-gate.ts`, `/auto-mode`).** Routine commands skip
  model review. With Auto Mode enabled, a model evaluates potentially risky commands using the
  working directory and recent user messages. The same review describes the command and explains
  why it needs approval. If review is unavailable or incomplete, Pi shows the rule that matched and
  what prevented a decision. High-risk rules always require manual approval and skip model review.
  Long commands start folded at the matching line. Press Tab to inspect the full command, use ↑↓
  or PgUp/PgDn to scroll, then Tab to return. Esc rejects. RPC clients get a full-command option.
  Without a UI, Pi blocks commands that require confirmation.
- **Protected paths (`extensions/protected-paths.ts`).** Blocks `write` and `edit` operations on
  `.git/`, `node_modules/`, `.env`, and `.env.*` (allowing `.env.example`, `.sample`, `.template`,
  `.dist`, and `.defaults`).
- **Plan mode (`extensions/plan-mode/`, `/plan`, `Ctrl+Alt+P`, `--plan`).** Disables the built-in
  `write` and `edit` tools, filters `bash` commands through an allowlist and runs no subagents but
  `scout`, `planner` and `reviewer`. Other active tools remain available. Pi extracts numbered steps from the last `Plan:` section and tracks `[DONE:n]` markers.
  View progress with `/plan-todos`. See the [plan mode guide](extensions/plan-mode/README.md).

Remaining bundled extensions:

| Extension | Purpose |
| :--- | :--- |
| `web.ts` | Native `web_search` and `web_fetch` via DeepSeek Search/Fetch API (`DEEPSEEK_API_KEY`), with Tavily (`TAVILY_API_KEY`) fallback for search and direct HTTP fallback for fetch |
| `handoff.ts` | `/handoff <goal>` distills verified facts, verification status, ruled-out approaches, and next steps into a draft prompt for a new session |
| `git-checkpoint.ts` | Notes the state of tracked files before each turn (keeping the last 50) so `/fork` can offer to restore them. What a restore overwrites is saved in `git stash list` first. Untracked files stay as they are |
| `interactive-shell.ts` | Intercepts interactive `!` shell commands (`!vim`, `!htop`, `!git rebase -i`, or `!i <cmd>` to force interactive mode) and suspends the TUI while they run |
| `claude-rules.ts` | Scans `.claude/rules/**/*.md` and lists available rule files in the system prompt for on-demand reading |
| `questionnaire.ts` | Interactive single-question list and multi-question tabbed `questionnaire` tool |
| `todo.ts` | Branch-aware `todo` tool stored in session entries, plus `/todos` viewer |
| `smart-copy.ts` | [Copy code from a reply](#copy-code-from-a-reply) |
| `research.ts` | [Automatic research mode](#automatic-research-mode) and branch-local focus |
| `background.ts` | [Background tasks](#background-tasks) with automatic result delivery |
| `notify.ts` | Terminal notification on completion via OSC 777, OSC 99, or Windows toast |
| `titlebar-spinner.ts` | Braille spinner in the terminal title bar while the agent is running |

## Configuration

[`settings.example.json`](settings.example.json) shows the settings used for a fresh script install.
With `pi install` or an existing configuration, check these values in your own `settings.json`.

- `theme` pairs `graphite-light/graphite-dark` for light and dark modes.
- `defaultTools` adds `["+grep", "+find", "+ls", "+codemode"]`.
- `fastModel` sets the [shared default for auxiliary tasks](#fast-model).
- `autoCompact` accepts percentages or token counts. The example recommends `"80%"`. If omitted,
  Pi's native compaction settings apply. Use `"auto"` for the native threshold or `"off"` to
  disable automatic threshold compaction.
- `/autocompact mode prefer` opts the current model into native attempts on compatible
  `openai-responses` gateways over HTTPS or loopback. `mode off` selects text only.
  `mode auto` clears this scope's override. The settings key is `nativeCompactionOverrides`,
  a map such as `{ "relay/team/gpt-example": "prefer" }` keyed by the full `provider/model`.
  Project overrides take precedence for each model. The master switch and image filter still apply.
- Set `"nativeCompaction": false` to disable [Codex native compaction](#adaptive-compaction)
  (default `true`). Project `.pi/settings.json` overrides global `~/.pi/agent/settings.json`.
  Turning it off leaves existing session records intact.
- `subagent.scout` defaults to `{ "timeoutSeconds": 600, "idleTimeoutSeconds": 120, "maxTurns": 50 }`.
- `web`: `{ "deepseekApiKeyEnv": "DEEPSEEK_API_KEY" }` (optional `tavilyApiKeyEnv` / `TAVILY_API_KEY`).
- `microCompaction`: `enabled` (default `false`) turns on automatic folding. The other keys control `smartSelection`, `deduplicateReads`, `cacheTtlMinutes`,
  `keepRecentToolSteps`, `minToolResultChars`, and cache ROI parameters.

Optional environment variables: `DEEPSEEK_API_KEY`, `TAVILY_API_KEY`, `INTERACTIVE_COMMANDS` /
`INTERACTIVE_EXCLUDE` (comma-separated overrides for `interactive-shell.ts`), and
`PI_CODING_AGENT_DIR`.

## Commands and shortcuts

| Command / Shortcut / Flag | Action |
| :--- | :--- |
| `/fast-model` | Select or inspect the shared lightweight model. See [per-run flags](#fast-model). |
| `/autocompact [-p] [80% \| 160k \| off \| auto \| mode \| status \| now]` (`--autocompact`) | Open compaction settings, set a threshold or method, inspect status, or compact now |
| `/context` | Show calibrated token breakdown, micro-compaction savings, and top 5 consumers |
| `/recall [status \| smart on\|off \| ttl <min> \| compact [all] \| on \| off]` | Inspect recall index and manage smart micro-compaction |
| `/auto-mode [on \| off \| status]` | Toggle or inspect Auto Mode command review |
| `/remember [-g] <note>` / `/memory [edit \| edit-global]` | Add, view, or edit project and global persistent memory |
| `/plan` (`Ctrl+Alt+P`, `--plan`) / `/plan-todos` | Toggle plan mode or view extracted plan steps |
| `/todos` | View the branch-local todo list |
| `/jobs`, `/jobs stop <id>` or `/jobs stop all` | List or cancel [background tasks](#background-tasks) |
| `/handoff <goal>` | Generate a handoff prompt from current session state into a new session |
| `/fold` (`Ctrl+Alt+F`) | Fold or expand pasted blocks in the editor or long user messages in chat |
| `/history` | Toggle keeping pre-compaction messages visible in local scrollback |
| `/compact-tools` | Toggle grouped tool cards and activity indicators |
| `Alt+C` / `/smart-copy` | [Copy a code block or reply](#copy-code-from-a-reply) |
| `/pretty-md` | Toggle formatted terminal Markdown rendering |
| `/usage` | Refresh remaining `openai-codex` subscription limits and show local reset times. The footer updates from replies without polling and shows only reported windows. For session tokens and estimated cost use `/session`. |
| `/footer` | Toggle between the two-line telemetry footer and Pi's default footer |
| `/scout-and-plan <task>`, `/implement <task>`, `/implement-and-review <task>` | Run chained subagent workflows |
| `!vim`, `!htop`, `!git rebase -i`, `!i <cmd>` | Run interactive terminal programs by suspending the TUI |

## Testing

Run the regression suite with Node.js 22.18+ and Pi's installed dependencies:

```bash
bash tests/verify.sh
# or target a specific installed Pi release
bash tests/verify.sh 1.11.0
node --test tests/*-rpc.mjs
```

[`tests/verify.sh`](tests/verify.sh) copies the extensions, agents, and tests into a temporary directory.
It links the installed release's `node_modules` directory. Set `PI_NODE_MODULES` to override its path.
If `tsc` is on your PATH or `TSC_BIN` points to it, the script runs a strict type check before the
offline tests. The separate integration tests use the installed Pi executable with a local mock provider. Neither suite calls a live model.

## Layout

```
extensions/   Pi extensions (UI, footer, compaction, recall, memory, subagent, plan-mode, safety, tools)
agents/       Subagent definitions (scout, planner, reviewer, worker)
prompts/      Chained workflow prompt templates (scout-and-plan, implement, implement-and-review)
themes/       Graphite Light and Dark, Tokyo Night, Catppuccin Mocha and Latte
tests/        Offline regression tests and verification script
install.sh    Installer script (copy or --link into ~/.pi/agent)
settings.example.json   Sample Pi settings covering themes, fastModel, autoCompact, and microCompaction
package.json  Pi package manifest
docs/         Translated documentation
```

## Related work and acknowledgements

- [Pi Coding Agent](https://pi.dev) (`@earendil-works/pi-coding-agent`). Several extensions
  (`subagent`, `plan-mode`, `permission-gate`, `protected-paths`, `git-checkpoint`, `handoff`,
  `interactive-shell`, `questionnaire`, `todo`, `claude-rules`, `notify`, `titlebar-spinner`)
  originate from or build on Pi's official extension examples.
- Context hygiene, persistent auto-memory, dual-model fast routing, Auto Mode command review, and
  collapsible terminal UI patterns draw on [Claude Code](https://claude.com/claude-code), `pi-vcc`
  (`#seq` recall), `pi-smart-compact` (cross-session continuity), and semantic state preservation
  guidelines inspired by arXiv:2611.05306 Appendix A.
- Color palettes follow [Tokyo Night](https://github.com/folke/tokyonight.nvim) and
  [Catppuccin](https://github.com/catppuccin/catppuccin) (Mocha and Latte).
- Most of the extension code was written with coding agents, under the author's design, review, and
  testing.
