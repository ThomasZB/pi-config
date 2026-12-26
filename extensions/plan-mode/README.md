# Plan Mode Extension

Explore code and review a plan before deciding whether to execute it.

## Features

- Disables the built-in `edit` and `write` tools while preserving other active tools.
- Filters Bash commands through an allowlist.
- Runs only the `scout`, `planner` and `reviewer` subagents, also through `background`.
- Extracts numbered steps from the last `Plan:` section and keeps the full text for execution.
- Tracks progress with `[DONE:n]` markers and a status widget.
- Restores saved plan state when you resume the session.

## Commands

- `/plan` - Toggle plan mode
- `/plan-todos` - Show current plan progress. `/todos` opens the separate todo list.
- `Ctrl+Alt+P` - Toggle plan mode (shortcut)

## Usage

1. Enable plan mode with `/plan` or `--plan` flag
2. Ask the agent to analyze code and create a plan
3. The agent should output a numbered plan under a `Plan:` header:

```
Plan:
1. First step description
2. Second step description
3. Third step description
```

4. Choose "Execute the plan" when prompted
5. During execution, the agent marks steps complete with `[DONE:n]` tags
6. Progress widget shows completion status

## How It Works

### Planning

The agent inspects the code and proposes steps. Other active tools keep their permissions, and
Bash filtering checks command text only. Use a sandbox if you need filesystem isolation.

### Execution Mode
- Pi restores the tools that were active before planning.
- Agent executes steps in order
- `[DONE:n]` markers track completion
- Widget shows progress

### Command Allowlist

#### Allowed examples

- File inspection: `cat`, `head`, `tail`, `less`, `more`
- Search: `grep`, `find`, `rg`, `fd`
- Directory: `ls`, `pwd`, `tree`
- Git read: `git status`, `git log`, `git diff`, `git branch`
- Package info: `npm list`, `npm outdated`, `yarn info`
- System info: `uname`, `whoami`, `date`, `uptime`

#### Blocked examples

- File modification: `rm`, `mv`, `cp`, `mkdir`, `touch`
- Git write: `git add`, `git commit`, `git push`
- Package install: `npm install`, `yarn add`, `pip install`
- System: `sudo`, `kill`, `reboot`
- Editors: `vim`, `nano`, `code`
