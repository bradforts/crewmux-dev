# crewmux

Run **Claude Code, Codex, Grok and other agent CLIs side by side in tmux — each in its own native UI —
and let them hand work to each other** through one small MCP server.

crewmux is a thin wrapper, not a new agent UI: every agent keeps its vendor's own interface,
permissions and conversation history. crewmux only opens them, adds a sidebar and a tab bar, and
delivers messages between them.

> Full manual: [docs/usage.md](docs/usage.md) · guide for AI agents: [docs/agent-guide.md](docs/agent-guide.md)

```text
 crewmux-myrepo  ≡ 0:harness  ● 1:planner claude  ● 2:coder codex ✉1        ? 1 question(s) · C-b a
┌ harness ───────────────────┐┌ planner · claude ──────────────────────────────────────────────────┐
│AGENTS                      ││ Claude Code  (the real CLI, untouched)                             │
│● planner  claude ◀ here    ││                                                                    │
│● coder    codex            ││ ❯                                                                  │
│ASKING YOU (1)              ││                                                                    │
│coder: merge now?           ││                                                                    │
│MESSAGES                    ││                                                                    │
│14:31 planner→coder req ✓   ││                                                                    │
└────────────────────────────┘└────────────────────────────────────────────────────────────────────┘
```

## Features

- **One command per project** — `crewmux` creates `.crewmux/` on first use and opens the team.
- **Agents talk to each other** — MCP tools `send_message`, `submit_review`, `report_artifact`,
  `ask_user`, `list_agents`, `update_board`, `read_messages` (for roles with `watch`); a message is pasted into the recipient's terminal.
- **Resume** — close and reopen, each role continues its own conversation (Claude, Codex, Grok).
- **Add / remove agents while running** — `crewmux open <role>` / `crewmux close <role>`
  (or `Ctrl-b n` / `Ctrl-b X`); `roles.yaml` is re-read on open.
- **Any CLI via YAML** — describe how to pass the prompt, session id, resume and MCP in `cli:`;
  no code change needed. Grok support is just such a preset.
- **Built-in help for agents** — the `guide` MCP tool lets an agent answer "how do I configure…"
  and do it for you.
- **Status boards in the browser** — `Ctrl-b B` / `crewmux board [name]` (127.0.0.1, a new token
  every run): `team` is generated from what the agents do, `plan` follows your `plan.md`
  (`- [x]` / `- [~]` / `- [!]` + 🟢🟡🟠⚪), and agents write `release` (GO / NO-GO), `review`,
  `debug` and `handoff` boards with `update_board`. `crewmux board export <name>` saves one
  self-contained HTML file to attach to a PR. Checklist boards (one column per topic) can run
  live before/after previews of each change; see [live previews](docs/usage.md#live-beforeafter-previews).
- **Choose between live options** — mark a plan item `(ให้เลือก)` / `(options)` and the coder proposes up to 3
  options; you pick, approve or point at elements of the live preview on the board page, and the answer is typed
  into the coder's terminal. See [proposals](docs/usage.md#proposals-choose-between-live-options).
- **Coordinator role** — `crewmux open coordinator` starts a role that reads every agent's messages
  in rounds and keeps one `progress` board: the plan's items with status and proof, plus the team's
  decisions and open questions. Project created before it? See
  [add the coordinator to an existing project](docs/usage.md#add-the-coordinator-to-an-existing-project).
- **Isolated** — one private tmux server per project (`tmux -L crewmux-<project>`); your own tmux
  and your CLIs' global configs are never modified.

## Requirements

Linux or WSL, Node.js ≥ 22, tmux ≥ 3.2, and the agent CLIs you want to use, already logged in
(`agy`, `claude`, `codex`, `grok`, …). pnpm is installed automatically if missing.

## Install

Run inside Linux/WSL (Node.js ≥ 22 installed **inside** Linux, e.g. with nvm — not the Windows one):

```bash
git clone https://github.com/bradforts/crewmux-dev.git ~/.crewmux-dev && bash ~/.crewmux-dev/install.sh
crewmux-dev help
```

The installer checks Node/tmux/build tools, installs pnpm if missing, builds, and links both
`crewmux-dev` and `agy-crewmux` (falling back to `~/.local/bin` if npm's global bin is not writable).
Run `bash ~/.crewmux-dev/install.sh` again to update.
Uninstall: `rm -f "$(npm prefix -g)/bin/crewmux-dev" "$(npm prefix -g)/bin/agy-crewmux" ~/.local/bin/crewmux-dev ~/.local/bin/agy-crewmux && rm -rf ~/.crewmux-dev`.

## Use

```bash
cd ~/projects/<your-repo>
crewmux-dev                               # create .crewmux/ if missing (default agent: agy) → start planner + coder
crewmux-dev init --agent claude           # or initialize .crewmux/ using claude / codex instead of agy
crewmux-dev open reviewer                 # add a role while running
crewmux-dev status                        # who is running
crewmux-dev down                          # stop everything (conversations resume next time)
```

| Key | Action |
|---|---|
| `Alt-1..9` | switch agent |
| `Ctrl-b n` / `Ctrl-b X` | add / remove an agent |
| `Ctrl-b m` | all messages (popup) |
| `Ctrl-b a` | jump to the agent that asked you something |
| `Ctrl-b B` | open the progress board (or the team board before there is one) in the browser |
| `Ctrl-b d` or `q` in the sidebar | leave; agents keep running |

VS Code's terminal takes `Ctrl+B` for its sidebar — set `"terminal.integrated.sendKeybindingsToShell": true`.

## Configure

`.crewmux/` in your project:

```text
config.yaml   roles.yaml   agents/<id>.yaml   prompts/<role>.md   rules/*.md   policy.yaml   state/ (not committed)
```

```yaml
# roles.yaml — a role is an address other agents send messages to
roles:
  planner: { agent: claude, prompt: planner.md }
  coder:   { agent: codex,  prompt: coder.md }
  grok:    { agent: grok,   autostart: false }
```

```yaml
# agents/grok.yaml
id: grok
kind: grok            # claude | codex | grok | custom
# args: ["--always-approve"]
```

Or simply ask any agent: *"add Grok as a new role"* — it calls the `guide` tool and does it.
Every field is documented in [docs/agent-guide.md](docs/agent-guide.md).

## Security

- The MCP server listens on `127.0.0.1` only; each agent session gets its own bearer token, and
  the sender of every message is taken from that token. Board pages are served on the same
  127.0.0.1 port and need a separate per-run view token (stored 0600, never logged).
- Permission prompts stay with each vendor CLI. Bypass flags are opt-in per agent — read
  [SECURITY.md](SECURITY.md) before enabling them (agents can prompt-inject each other).

## Development

```bash
pnpm typecheck && pnpm test     # vitest, including end-to-end tests on a private tmux server
```

Architecture and code rules: [CLEAN-CODE.md](CLEAN-CODE.md).

## Disclaimer

crewmux is an independent project, not affiliated with or endorsed by Anthropic, OpenAI or xAI.
Claude, Codex and Grok are trademarks of their respective owners. crewmux only starts their official
CLIs with your own accounts. It is provided "as is" (see [LICENSE](LICENSE)); agents you run through
it can modify files and execute commands — review what they do.

## License

[MIT](LICENSE)
