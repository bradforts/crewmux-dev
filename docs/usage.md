# crewmux-leap — user manual

- Overview: [README](../README.md) · guide for AI agents: [agent-guide.md](agent-guide.md)
- This file covers **how to use crewmux-leap** and **every setting in `.agents/`**.

---

## 1. Install (once)

You need Linux or WSL, Node.js ≥ 22, tmux ≥ 3.2, and the agent CLIs you want (`claude`, `codex`,
`grok`, …) already logged in.

```bash
npm i -g crewmux-leap
crewmux-leap help
```

From source instead:

```bash
git clone https://github.com/wasuza12345/crewmux && cd crewmux
pnpm install && pnpm build
npm link                 # global `crewmux-leap` command → this checkout (rebuild = new code)
```

Uninstall: `npm uninstall -g crewmux-leap` (or `npm unlink -g crewmux-leap` for a source install).

---

## 2. Use it in a project

```bash
cd ~/projects/<your-repo>
crewmux-leap
```

That one command:
1. creates `.agents/` from the template if it is missing (project name = folder name) and runs `doctor`;
2. opens every role with `autostart: true` (by default: planner = Claude, coder = Codex) with the sidebar;
3. attaches you to tmux. If the session is already running, it just attaches.

Recommended:
- If the project is not a git repo yet, `git init` and commit first — then `git diff` shows what the agents changed.
- To keep `.agents/` out of your team's git: `echo ".agents/" >> .git/info/exclude`.

### All commands

| Command | What it does |
|---|---|
| `crewmux-leap` | create `.agents/` if missing, then `up` (the one you normally use) |
| `crewmux-leap up` | open every `autostart: true` role; attach if already running |
| `crewmux-leap up planner coder reviewer` | open only these roles (only when the session is not running yet) |
| `crewmux-leap up --no-attach` | start in the background |
| `crewmux-leap up --fresh` | start every role with a new conversation instead of resuming |
| `crewmux-leap down` | stop the session, every agent, and revoke all tokens |
| `crewmux-leap open <role>` / `close <role>` / `status` | add / remove / list agents while running (see "Add agents / roles") |
| `crewmux-leap board [name] [--no-open]` | print a board's URL (default `progress` once the coordinator wrote it, else `team`) and open it in a browser (see "Boards") |
| `crewmux-leap board export <name> [--out <file>]` | save a board as one self-contained HTML file (snapshot) |
| `crewmux-leap init [--force]` | only create `.agents/`; `--force` overwrites template files |
| `crewmux-leap doctor` | check the config, tmux, and every agent binary the roles use |
| `CREWMUX_DEBUG=1 crewmux-leap up` | log every MCP call in the harness window (troubleshooting) |

`crewmux-leap` looks for `.agents/` from the current folder upwards (like git), so subfolders work.

### The screen (sidebar layout)

- **Top bar:** project + one tab per role (`●` running · `○` stopped · `✉N` unread messages) and
  `? N question(s)` when an agent is waiting for you.
- **Left, 32 columns:** the harness sidebar — AGENTS / ASKING YOU / MESSAGES, built from events,
  never from the agents' screens.
- **Right:** the agent's real CLI. Type to it as usual; messages from other agents are pasted here.
- **Terminal title:** `crewmux-leap · <project> · <agent>`. (Windows Terminal: turn off
  "Suppress title changes" in the profile if it does not change.)
- Window `0:harness` is the full harness log (also in `.agents/state/harness.log`). It **ignores
  keys** — Ctrl-C there stops nothing; only `crewmux-leap down` stops the harness.
- Attaching always lands on the first agent, not on the log.

| Key | Action |
|---|---|
| `Alt-1` … `Alt-9` | go to that agent (no prefix needed) |
| `Ctrl-b m` (or `Ctrl-b Ctrl-m`) | popup with all messages; close with `q` or `Esc` |
| `Ctrl-b a` (or `Ctrl-b Ctrl-a`) | jump to the agent that asked you something, answer in its own UI |
| `Ctrl-b n` (or `Ctrl-b Ctrl-n`) | add an agent: an `open role:` prompt appears in the **top bar**; type the role, Enter |
| `Ctrl-b X` (capital X) | remove this tab's agent (confirm with `y` in the top bar). Lower-case `Ctrl-b x` is tmux's own kill-pane |
| `Ctrl-b C` (capital C) | compact this tab's agent — saves tokens on the following turns (confirm with `y`) |
| `Ctrl-b R` (capital R) | restart this tab's agent — picks up config changes, continues the same conversation (confirm with `y`) |
| `Ctrl-b B` (capital B) | open the `progress` board (or `team` before there is one) in the browser; the URL also shows in the top bar (see "Boards") |
| `Ctrl-b z` | zoom the selected pane (hides the sidebar) — again to restore |
| `Ctrl-b d` | leave; agents keep running. Come back with `crewmux-leap` |
| `q` in the sidebar or the harness window | leave, like `Ctrl-b d` — works even when the terminal steals `Ctrl-b` |
| mouse | click panes and tabs (`mouse on`) |

**VS Code terminal:** VS Code uses `Ctrl+B` for its own sidebar, so it never reaches tmux. Add this to
your User Settings (JSON) to send shortcuts to the terminal (remove the line to undo):
```json
"terminal.integrated.sendKeybindingsToShell": true
```
Without it you can still click tabs/panes, use `Alt-1..9`, and press `q` in the sidebar to leave.

**Your tmux is untouched:** each project runs its own tmux server (`tmux -L crewmux-leap-<project>`), so
these bindings exist only there. Running `crewmux-leap` inside your own tmux nests them: `Alt-` keys work,
`Ctrl-b` must be pressed twice (the outer tmux takes the first).

### Getting agents to work together

Just tell one agent, e.g. in the planner window:

> Analyse the login bug, send the fix to coder, and ask reviewer to check it.

The agent calls `send_message(to: "coder")` itself and the message appears in the coder's window.

---

### Resume: close, reopen, continue

Each role **continues its own last conversation automatically** when it opens, so `crewmux-leap down`
loses nothing.

| Vendor | How |
|---|---|
| Claude | crewmux-leap sets `--session-id` on first start, then uses `--resume <id>` |
| Codex | on exit crewmux-leap finds the id in `~/.codex/sessions`, then uses `codex resume <id>` |
| Grok | `--session-id` on first start, then `--resume <id>` (if `~/.grok/sessions/<path>/<id>/chat_history.jsonl` exists) |
| custom | resumes when `cli.session` is configured (section 5.1); otherwise never |

- Only with the same vendor and the same folder. Switching vendor, or `isolation: worktree`
  (a new folder every run), starts a new conversation.
- If you opened an agent but never typed anything, there is nothing to resume yet.
- Start everything fresh: `crewmux-leap down && crewmux-leap up --fresh`.
- The harness MCP server is injected on every start, so messaging works after a resume.

### Ask the agents (the `guide` tool)

Every agent has an MCP tool `guide` that searches this manual and `agent-guide.md`. Ask in plain
language in any agent window — "how do I add grok?", "how do I bypass permissions?", "Ctrl-b does
nothing" — and it will look it up and walk you through it, or do it if you ask.

### Let an agent configure crewmux-leap

Every agent's system prompt points at [agent-guide.md](agent-guide.md). Say "add a tester role on
codex and open it" or "add the Grok CLI as a new role", and it edits `.agents/`, runs
`crewmux-leap doctor` and `open`. The guide lives only in the crewmux-leap install, so every project sees the
latest version (an agent that was already running sees it after close + open).

### Compact: save tokens

Every turn resends the whole conversation, so a long, stale context is the biggest token cost.
Compacting makes the CLI summarise its own conversation.

| Who | How |
|---|---|
| you | `crewmux-leap compact coder` / `--all` `--focus "what to keep"`, or `Ctrl-b C` on a tab |
| agents | the MCP tool `compact` (themselves or another role), at task boundaries — e.g. after a task is delivered |
| automatic | `compactAt: 150000` on a role → the CLI compacts itself at that size (Claude 100k–1M, Codex any; Grok only via its own config file) |

- The sidebar shows each agent's context (`74%`, or `312k` when the window is unknown), yellow above 70%, `⟳` after a compaction.
- A CLI writes no context size when it compacts, so right after one the size is **unknown** (the sidebar keeps only `⟳`, `list_agents` and the `team` board say unknown) until that agent takes its next turn — an agent cannot ask for another compaction meanwhile; you always can.
- The compact command is **typed** into the CLI on a line of its own, never pasted (a pasted slash command is not run); Claude's `--focus` is delivered as an ordinary message just before it.
- If the context has not shrunk within `config.yaml → compact.verifySeconds` (default 90), crewmux-leap reports that the compaction did not take effect — in the harness window, on the `team` board and in `list_agents` — and lets the next request through right away.
- Agents may compact the same role at most every `config.yaml → compact.minIntervalMinutes` (default 10); you are never limited.
- Turn agent-initiated compaction off with `compact: { ai: false }` in `config.yaml`.
- Codex's `/compact` takes no instructions, so `--focus` is ignored for Codex.
- Custom CLIs: add `cli.compact` and `cli.usage` in YAML (agent-guide §5.1).

### Boards: a status page in the browser

A board is a read-only web page for the project that you keep open next to tmux: a banner, KPI
tiles, columns of cards, connectors between cards and an "out of scope" list. It refreshes every
2.5 s, follows dark/light mode and works at phone width.

| Board | Written by | Open it with |
|---|---|---|
| `team` | crewmux-leap itself: which agents run / ask you / stopped, context %, open questions, who messaged whom (solid line = delivered · dashed = waiting for a reply) | `Ctrl-b B` or `crewmux-leap board` |
| `plan` | generated from the project's `plan.md` (next section); saving the file updates the page · if an agent writes a board named `plan`, the agent's board is shown instead of the file | `crewmux-leap board plan` |
| `summary`, `progress` | the `coordinator` role (below): what the team discussed, and the plan's items with status and proof | `crewmux-leap board summary`, `crewmux-leap board progress` |
| any other name, e.g. `release-1` | an agent, through the MCP tool `update_board` (just ask, e.g. "make a release board: GO or NO-GO?") | `crewmux-leap board release-1`, or the "all boards" link on any board |

The "all boards" page (`/board`) lists every board with its kind, where it comes from (generated /
plan file / agent), when it was updated and by whom.

- `crewmux-leap board [name]` prints the URL and tries to open a browser (`$BROWSER` → `wslview` / `cmd.exe start` on WSL → `open` on macOS → `xdg-open`); `--no-open` only prints it.
- `Ctrl-b B` does the same and shows the URL in the top bar for 4 s · the sidebar has a short `C-b B board` line · `Ctrl-b m` shows the full URL of the "all boards" page to copy.
- The URL ends in `?t=<token>`; the token is new every time the harness starts, a missing or wrong one gets 401 · it only works on this machine (127.0.0.1) — do not share it.
- Card status: `done` · `active` · `blocked` · `todo` · `info` · proof tier: 🟢 runtime · 🟡 compile · 🟠 static · ⚪ none.
- Boards agents write live in `.agents/state/boards/<name>.json`; `team` is never stored, it is rebuilt from events on every request.
- Board kinds (`kind`) agents use: `plan` · `release` pre-release checks (columns Checks/Tests/Docs/Ship; the banner must start with `GO` or `NO-GO`) · `review` findings (BLOCKER/MAJOR/MINOR) · `debug` a bug hunt (symptom → hypotheses → evidence → fix) · `handoff` before compacting or handing over (done / in progress / next / questions / files) · agents get each layout from `guide("board <kind>")`.

#### Checklist layout and live before/after previews

A board with `layout: "checklist"` shows one column per main topic and one card per subtopic: done ☑ · active ◐ ·
blocked ✕ · todo ☐. The coordinator's `progress` board uses it (plan items, then `Off plan`, then `Decisions`). A card on `progress` can carry a
`preview` (what changed, plus the commits before and after); see "Live before/after previews" in §3.1.

#### The `plan` board from plan.md

Write the plan as plain markdown in the project and open `crewmux-leap board plan`; the page updates
every time you save the file.

```markdown
# Auth refresh                     ← board title
Single-flight refresh for mobile.  ← subtitle (first paragraph under the title)

## Build                           ← each ## heading = one column
- [x] schema 🟢                    ← done · 🟢 = proven by running it
- [~] refresh queue 🟡             ← in progress · 🟡 = compiles
  - retries with backoff           ← indented lines = the card's details
- [!] waiting for API access       ← blocked
- [ ] docs                         ← todo
- a plain bullet                   ← a note (info, not counted as a task)

## Out of scope                    ← not a column: the "out of scope" list
- deploy to production
```

- Markers: `[x]` done · `[ ]` todo · `[~]` in progress · `[!]` blocked · the proof emoji can be anywhere on the line: 🟢 runtime · 🟡 compile · 🟠 static · ⚪ none.
- The KPI tiles (done/total, in progress, blocked, todo) are computed · `###` headings, paragraphs and code blocks are ignored.
- Which file: the first of `plan.md`, `PLAN.md`, `.agents/plan.md`, or set it in `config.yaml` → `boards: { plan: docs/plan.md }` (a path inside the project, no `..` · a symlink pointing outside the project is not read).
- If an agent writes a board named `plan` with `update_board`, that one is shown instead of the file; delete `.agents/state/boards/plan.json` to go back to the file.
- **Plan marks**: put `(ให้เลือก)` or `(options)` on an item to have the coder propose options for it; `(ไม่ต้องถาม)` or `(no options)` to say it needs no choice. The card shows the mark as a tag (in the mark's own language) and the line is shown without it. You can also tell the planner in words ("let me choose the login page"); it writes the mark.

#### Proposals: choose between live options

For a plan item marked `(ให้เลือก)` / `(options)`, the coder builds up to 3 options (each on its own branch), sends them with `ask_user`, and carries on with other work. They appear in a strip on every live board page (and a `⏸` on the item's card):

- Each option is a box with its title, pros and cons and a live preview of the change next to the "before" (a picker proxy in front of your preview program; with no preview configured the box lists the changed files).
- **Pick** one (optionally with a note), **approve** a single finished option, ask for **changes**, or choose **none of these** (a note is required; the coder makes new options).
- **Cancel** (ยกเลิกข้อเสนอนี้, two clicks) drops a proposal that no longer matters, e.g. the work was rolled back: the box goes away, the coder is told to build and propose nothing more for it and to delete its option branches, and committed code is left alone. It works while the coder is closed.
- **Point at things**: turn on pointing, click an element in the "After" frame and write what should change there; the pins (page, element, selector, your note) go to the coder with your answer.
- **Rounds**: when the coder re-proposes the same item, the section shows "round N" (รอบที่ N), what you asked for last time, and a "what changed" list (ที่แก้ไป) with one line per pin or note the coder addressed.
- **Hide an option** (ไม่เอาแบบนี้) to dismiss a box you have ruled out; it is remembered per browser, the last box cannot be hidden, and "show hidden options" brings them back. A new round shows all boxes again.
- **Answered lines**: the last 5 answered proposals from the past 24 hours fold into one "ตอบไปแล้ว N เรื่อง" toggle above the board; click a line to look at the chosen version again, read-only (needs a configured preview).
- **Numbered pins**: while pointing, each pin is drawn as a numbered badge on the page in the "After" frame; hover a pin's row in the list to flash its element.
- Your answer is typed into the coder's terminal. If that role is not running, open it first, then answer. A proposal waits across a harness restart, and answering twice (two tabs) delivers only the first.

After you pick, the coder applies your note and pins and sends the result back as a single option for approval; once you approve, the item is done and the option branches are deleted. Plain `ask_user` questions are unchanged (`Ctrl-b a`).

#### Export to one file

`crewmux-leap board export <name> [--out <file>]` saves a board as one HTML file with the data inside:
it opens without crewmux-leap running, has no token and never refreshes (the corner says
"snapshot <time>"). Without `--out` it goes to `.agents/boards/<name>-<yyyymmdd-hhmm>.html` and the
path is printed · `team` can only be exported while the harness runs; other boards are read from
disk · fine to attach to a PR or send to someone (the file contains only the board).

### Add agents / roles

1. **Existing CLI profile** (claude, codex, grok): just add a role to `.agents/roles.yaml`:
   ```yaml
   roles:
     tester:
       agent: codex          # uses agents/codex.yaml
       prompt: coder.md      # or your own prompts/tester.md
       autostart: true       # also opened by a bare `crewmux-leap`
   ```
2. **New CLI or different flags** (e.g. a Claude with bypassed permissions): create
   `.agents/agents/<id>.yaml` and point the role at that id (sections 3.2 and 5).
3. Open it right away — no restart; `roles.yaml` is re-read on every open:

| Goal | Command | In tmux |
|---|---|---|
| add an agent | `crewmux-leap open tester` (`--fresh` = new conversation) | `Ctrl-b n`, type the role |
| remove an agent | `crewmux-leap close tester` | `Ctrl-b X` on its tab, then `y` |
| restart an agent (apply config changes) | `crewmux-leap restart tester` | `Ctrl-b R` on its tab, then `y` |
| see what runs | `crewmux-leap status` | the sidebar |
| exit from inside the agent | `/exit` in Claude/Codex | the harness notices within ~2 s |

- Closing and reopening continues the same conversation.
- Tabs are renumbered, so `Alt-<n>` always matches.
- These commands reach the running harness through `.agents/state/control.sock` (mode 600, your
  user only). If the harness is not running you get "harness is not running".

---

## 3. Configure `.agents/`

```text
.agents/
├── config.yaml     project settings
├── roles.yaml      role → agent
├── policy.yaml     files agents may not share through the harness
├── agents/*.yaml   one file per CLI profile
├── prompts/*.md    what each role does
├── rules/*.md      rules appended to a role's prompt
└── state/          (not committed) harness.db, logs, artifacts/, worktrees/
```

Run `crewmux-leap doctor` after editing. Role/agent/prompt changes apply when that role is opened
(close + open a running role); `config.yaml` and `policy.yaml` need `crewmux-leap down && crewmux-leap`.

### 3.1 `config.yaml`

```yaml
version: 1
project: my-repo          # tmux session = crewmux-leap-<project> · A-Z a-z 0-9 _ - only
baseBranch: main          # branch worktrees start from
isolation: shared         # shared | worktree
delivery:
  pasteDelayMs: 300       # wait after pasting a message before pressing Enter (ms)
```

| Field | Default | Meaning |
|---|---|---|
| `version` | required: `1` | |
| `project` | required | `crewmux-leap init` sets it from the folder name |
| `baseBranch` | `main` | |
| `isolation` | `shared` | `shared`: every agent works in the repo root · `worktree`: each role gets `.agents/state/worktrees/<runId>/<role>` on branch `agent/<runId>/<role>` |
| `delivery.pasteDelayMs` | `300` | increase it if a message is pasted but not submitted |
| `boards.plan` | unset = `plan.md` → `PLAN.md` → `.agents/plan.md` | markdown file the `plan` board is generated from (relative to the project root, must stay inside it) |

> `worktree` mode: crewmux-leap does not remove or merge worktrees yet — use `git worktree list` /
> `git worktree remove <path>`.

#### Live before/after previews

Click a subtopic on the `progress` board: you see "What changed" as chips, and tabs Before | After | Side by side.
Both versions run live: crewmux-leap checks each commit out into a detached worktree under
`~/.cache/crewmux-leap/previews/<project>-<hash>/` (`$XDG_CACHE_HOME` if set; outside the project, so your test runner,
tsc, file watchers and IDE never see it), starts your app there and shows it in the page (before on `http://localhost:<port>`,
after on `http://127.0.0.1:<port>`, so each keeps its own login). Coders make one commit per plan item to provide the two commits.
Off by default; add a `preview` block to `config.yaml`:

```yaml
preview:
  command: "node_modules/.bin/tsx server/index.ts"  # required; run with sh -c in the worktree
  ready: "/"                    # path polled until HTTP < 500; default "/", timeout 90 s
  env:                          # the ONLY extra env (default none)
    MONGODB_URI: "mongodb://127.0.0.1:{servicePort}"
    MONGODB_DB: "preview_{sha}"
  share: [node_modules]         # default; symlinked from the project root into each worktree
  setup: "npm ci"               # optional; runs once per worktree INSTEAD of share, 10 min timeout
  service:                      # optional; started once per harness run
    command: "node .agents/preview-mongo.mjs {servicePort}"
    ready: "tcp"
  idleMinutes: 10               # default; stop a preview nobody looked at for this long
  maxRunning: 4                 # default; integer >= 2, most programs running at once
```

Placeholders in `command`, `env` and `service.command`: `{port}` (the preview's own port), `{sha}` (12 characters of
the commit) and `{servicePort}`.

**Isolation: what it covers and what it does not.**
- The program runs in a clean environment: only `PATH`, `HOME`, `PORT`, `NODE_ENV=development` and what you list under
  `env`. Nothing else from your shell or the harness is passed on.
- The worktree has no untracked files, and crewmux-leap deletes tracked `.env` / `.env.*` files from it (at any depth; names
  ending in `.example` or `.sample` stay). `crewmux-leap doctor` warns when git tracks such files.
- Not covered: `HOME` is your real home, so credentials the app finds through it (`~/.aws`, gcloud, `~/.npmrc`, …) still
  work, and so do endpoints or keys hardcoded in the code. If that matters, set `HOME` under `env` to a throwaway
  directory (`HOME: "/tmp/preview-home"`).
- The repo's git hooks do not run when crewmux-leap creates a preview worktree.
- `crewmux-leap doctor` warns when `env` points at a non-loopback host, or a name looks like a KEY, TOKEN, SECRET or PASSWORD.

**Example: an app that needs MongoDB.** The `service` is a throwaway in-memory database, started once per run.
crewmux-leap does not ship the script: install `mongodb-memory-server` (`npm i -D mongodb-memory-server`) and create
`.agents/preview-mongo.mjs` yourself with these two lines. Each version uses its own database name, `preview_{sha}`:

```js
// .agents/preview-mongo.mjs
import { MongoMemoryServer } from "mongodb-memory-server";
await MongoMemoryServer.create({ instance: { port: Number(process.argv[2]), ip: "127.0.0.1" } });
```

`mongodb-memory-server` downloads a `mongod` binary the first time it runs, which can take longer than the
service's 90 s start timeout. Run it once beforehand: `node .agents/preview-mongo.mjs 27099`, wait until it stays
up, then stop it with Ctrl-C.

Everything stops after `idleMinutes` unseen, at most `maxRunning` run at once (the oldest idle one is stopped to make
room), and all stop on `crewmux-leap down`. `crewmux-leap board export` shows the chips and short shas with "live preview needs
crewmux-leap running".

**Limits.**
- The first click on a card starts the programs; give it up to `ready`'s 90 s (more with `setup`).
- An old commit may need other dependencies than the project root: with `share` it uses the root's `node_modules`.
  If they differ, use `setup` (slower, once per worktree).
- An app that refuses framing (`X-Frame-Options`, CSP `frame-ancestors`) shows an "open in new tab" link instead.
- crewmux-leap opens the program through `127.0.0.1` / `localhost`, but the program binds where it chooses:
  `app.listen(PORT)` listens on every interface, so other machines on your network can reach the preview. To keep it
  on this machine the app itself must bind to loopback, e.g. `app.listen(process.env.PORT, process.env.HOST)` with
  `HOST: "127.0.0.1"` under `env`; setting `HOST` does nothing for an app that does not read it.
- Opening a card's detail marks its two programs "in use"; closing it (another card, or closing the tab) releases
  them. They keep running until idle, but once `maxRunning` is reached they make room for the next card.
- `crewmux-leap down` stops every preview (SIGKILL after 1 s). If the harness crashed, `crewmux-leap down` or the next start
  stops the programs it left running, and the next start removes the worktrees no board needs.
- With `isolation: shared`, another agent's commit may land between `before` and `after`; the comparison then
  includes that change.

### 3.2 `agents/<id>.yaml`

```yaml
id: codex                 # the name roles.yaml refers to
kind: codex               # claude | codex | grok | custom
model: gpt-5.6-sol        # optional default model
command: codex            # optional binary path · required for kind: custom
args: []                  # optional extra flags, appended last (so they can override)
```

**What crewmux-leap adds by itself per `kind`** (do not repeat these):

| kind | added automatically |
|---|---|
| `claude` | `--mcp-config` (harness MCP), `--allowedTools mcp__harness`, `--append-system-prompt`, `--name <role>`, `--session-id` / `--resume`, `--model` |
| `codex` | `-c mcp_servers.harness.url/bearer_token_env_var/default_tools_approval_mode="approve"`, `-c developer_instructions`, `-m`, `resume <id>` |
| `grok` | `--rules` (role prompt, appended), `--allow MCPTool(*harness*)`, `--session-id` / `--resume`, `-m`, and a `[mcp_servers.harness]` block in the project's `.grok/config.toml` (`${…}` placeholders only, no secrets) |
| `custom` | whatever its `cli:` block says (section 5.1); without `cli:`, env vars only |

Your own MCP servers configured in those CLIs keep loading; crewmux-leap only adds its own.

### 3.3 `roles.yaml`

```yaml
roles:
  planner:
    agent: claude          # id in agents/
    model: opus            # optional, overrides the agent's model
    prompt: planner.md     # optional, file in prompts/
    rules: []              # optional rule files, paths relative to .agents/
    autostart: true        # default true — opened by `crewmux-leap` / `crewmux-leap up`
    watch: { messages: 5, minutes: 10, quietMinutes: 30 }   # optional, see below
    mcp: []                # optional extra MCP servers for this role only, see below
```

- Role names are `a-z 0-9 -` and are the **address** other agents use: `send_message(to: "planner")`.
- One running session per role; several roles may share one agent profile (planner and reviewer can both be claude).
- `rules` may point outside `.agents/`, e.g. `../CONTRIBUTING.md` — read in place, never copied.
- `watch` (optional) lets a role call the MCP tool `read_messages` (every other agent's messages in this run) and wakes it with a `[crewmux]` line: after `messages` new messages (default 5), or after `minutes` (default 10) with at least one new message, or once after `quietMinutes` (default 30) with no message. All values are whole numbers ≥ 1. A role with `watch` always runs in the project root, also with `isolation: worktree`.
- The template role `coordinator` (`autostart: false`; open it with `crewmux-leap open coordinator`) uses `watch` to write the `progress` board: the plan's items with status and proof, plus the team's decisions. It edits no files. Its rules are in `rules/coordination.md` — edit them for your project. Your answers to `ask_user` are not recorded; the board shows such a question as "waiting for you" under `Decisions`.
- `mcp` (optional) lists extra stdio MCP servers that only this role gets, next to the harness tools. An id is either built in (`taskflow`, `database` — the spec-gate auditors, run as `crewmux-leap mcp <id>`) or a file `.agents/mcp/<id>.yaml` with `id`, `command`, `args`, `env`. Each server gets `LEAP_ROLE`, `LEAP_PROJECT_ROOT` and `LEAP_AGENTS_DIR` in its environment. Wired for `claude` and `codex` roles only; a role on another CLI with `mcp:` set fails config validation (so `crewmux-leap doctor` reports it). The template roles `taskflow` (`mcp: [taskflow]`) and `dba` (`mcp: [database]`) are `autostart: false`; open them with `crewmux-leap open taskflow` / `open dba` (see "Spec gate" in the README and `docs/spec-format.md`).
- An agent's system prompt = harness preamble + `prompts/<prompt>` + each `rules` file, in order.

#### Add the coordinator to an existing project

`crewmux-leap init` copies the templates only into a new `.agents/`, so a project set up before the
coordinator existed does not have it. Add it by hand:

1. Copy the two template files from the installed package into your `.agents/`:
   ```bash
   T="$(npm root -g)/crewmux-leap/templates/.agents"
   cp "$T/prompts/coordinator.md" .agents/prompts/
   mkdir -p .agents/rules && cp "$T/rules/coordination.md" .agents/rules/
   ```
2. Add the role to `.agents/roles.yaml` (use any agent profile you have):
   ```yaml
     coordinator:
       agent: claude
       prompt: coordinator.md
       autostart: false
       rules:
         - rules/coordination.md
       watch: { messages: 5, minutes: 10, quietMinutes: 30 }
   ```
3. `crewmux-leap doctor`, then `crewmux-leap open coordinator` (it re-reads `roles.yaml`; no restart of the run needed).

### 3.4 `policy.yaml`

```yaml
paths:
  deny: ["*.env", "*.env.*", "*.pem", "*.key", "*creds-*", "id_rsa*", "id_ed25519*"]
```

Only guards **`report_artifact`** (files an agent asks the harness to copy and share), matching the
path and the file name. It does not restrict an agent's own shell — that is each vendor's
permission system (section 4).

---

## 4. Permissions and bypass

By default **each CLI asks for approval as usual**. Only the harness's own tools are pre-approved,
so agents can message each other without you clicking every time.

To change that, add the vendor's flags to `args` (checked against `--help` of Claude Code 2.1,
Codex 0.154 and Grok 1.0):

| Want | Claude (`agents/claude.yaml`) | Codex (`agents/codex.yaml`) | Grok (`agents/grok.yaml`) |
|---|---|---|---|
| ask as usual | nothing | nothing | nothing |
| edit files without asking | `["--permission-mode", "acceptEdits"]` | `["-a", "never", "-s", "workspace-write"]` | `["--permission-mode", "acceptEdits"]` |
| **bypass everything** | `["--dangerously-skip-permissions"]` | `["--dangerously-bypass-approvals-and-sandbox"]` | `["--always-approve"]` |

### Bypass only some roles

`args` belong to an agent profile, not a role. Create a second profile and point those roles at it:

```yaml
# .agents/agents/codex-yolo.yaml
id: codex-yolo
kind: codex
args: ["--dangerously-bypass-approvals-and-sandbox"]
```
```yaml
# .agents/roles.yaml
roles:
  coder:    { agent: codex-yolo, prompt: coder.md }   # bypass
  reviewer: { agent: claude, prompt: reviewer.md }    # asks as usual
```

### ⚠ Before enabling bypass

1. **Set `isolation: worktree`**, otherwise several unsupervised agents edit the same files.
2. A message from another agent is input to the bypassed one. If any agent reads untrusted content
   (web, issues, files) and gets prompt-injected, it can pass commands on that run unconfirmed.
3. `policy.yaml` does **not** restrict shell commands. See [SECURITY.md](../SECURITY.md).

---

## 5. Add Grok

```yaml
# .agents/agents/grok.yaml
id: grok
kind: grok
# args: ["--always-approve"]   # bypass, if you want it
```
Then add a role in `roles.yaml` and `crewmux-leap open grok`. crewmux-leap wires MCP, the role prompt and
resume. Do not add `--system-prompt-override` — it replaces Grok's own instructions.

## 5.1 Add any other CLI (`kind: custom`)

**No code changes needed.** Describe how to pass the prompt, session/resume and MCP under `cli:`
(Grok support is exactly such a preset). The full reference and a verification checklist are in
[agent-guide.md §4](agent-guide.md) — or ask an agent "add <CLI> as a new role" and it follows it.

```yaml
id: mycli
kind: custom
command: mycli
cli:
  prompt: { flag: "--append-system-prompt" }
  session: { new: ["--session-id", "{id}"], resume: ["--resume", "{id}"] }
  mcp: { args: ["--mcp-url", "{url}"] }
```

With no `cli:` at all, the CLI only gets these env vars:

| env | value |
|---|---|
| `HARNESS_MCP_URL` | `http://127.0.0.1:<port>/mcp` (Streamable HTTP) |
| `HARNESS_MCP_TOKEN` | send as header `Authorization: Bearer <token>` |
| `HARNESS_ROLE` / `HARNESS_SESSION_ID` | its role and session |
| `HARNESS_SYSTEM_PROMPT` | preamble + prompt + rules |

`args` are passed literally, so `$VAR` is **not** expanded. To use env vars in flags, wrap with `sh -c`:

```yaml
id: my-cli
kind: custom
command: sh
args: ["-c", "exec my-cli --mcp-url \"$HARNESS_MCP_URL\" --mcp-header \"Authorization: Bearer $HARNESS_MCP_TOKEN\""]
```

The CLI must support MCP over HTTP with a custom header; otherwise it runs but cannot message anyone.
A working example used by the tests: `test/fixtures/fake-agent.mjs`.

---

## 6. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `crewmux-leap doctor` shows ✗ on an agent line | binary not on PATH — set `command: /full/path` in the agent file |
| an agent window is stuck on a trust / update question | that is the CLI's own screen — switch to it and answer; MCP connects afterwards |
| an agent says it has no `harness` tools | run `CREWMUX_DEBUG=1 crewmux-leap up` and look for `mcp <role> tools/list` in window 0; if missing, the CLI is still waiting on a question (row above) |
| a message is pasted but not submitted | raise `delivery.pasteDelayMs`, e.g. to 800 |
| `no running agent with role "x"` | that role is not open (or was closed) — check `roles.yaml` and the tabs |
| a config change has no effect | `Ctrl-b R` on that tab (or `crewmux-leap restart <role>`); `crewmux-leap down && crewmux-leap` for config.yaml/policy.yaml (conversations resume) |
| a Codex agent says it has no harness tools / messages never arrive | it used Codex's built-in `collaboration.send_message`. crewmux-leap ≥ 0.1.2 disables those (`features.multi_agent=false`); restart that agent with `Ctrl-b R` |
| see the message history | `Ctrl-b m`, or table `events` in `.agents/state/harness.db` (JSON per event) |
| `✗ the harness did not start` | the next lines are the reason (from `.agents/state/harness.log`); fix it and run `crewmux-leap` again |
| `tmux ls` shows no crewmux-leap session | it runs on its own server: `tmux -L crewmux-leap-<project> ls` |
| `Ctrl-b` does nothing (or VS Code's sidebar toggles) | VS Code takes the key — set `terminal.integrated.sendKeybindingsToShell`, or press `q` in the sidebar to leave |
| `Ctrl-b m` / `Ctrl-b a` do nothing inside another tmux | press `Ctrl-b` twice |
| `Ctrl-b m` does nothing in VS Code | VS Code takes `Ctrl+M` ("Toggle Tab Key Moves Focus"): release Ctrl after `Ctrl-b`, then press `m` |
| `Ctrl-b a` shows "no agent is waiting for your answer" | nobody asked; the top bar shows `? N question(s)` when someone does |
| ⚠ "started by an older crewmux-leap" | the session predates your upgrade — `crewmux-leap down && crewmux-leap` once (conversations resume); key bindings are re-applied on every attach |
| a (y/n) confirmation is not visible | it is shown in the **top** bar |
