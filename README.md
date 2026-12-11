# crewmux-leap

Run **Claude Code, Codex, Grok and other agent CLIs side by side in tmux — each in its own native UI —
and let them hand work to each other** through one small MCP server.

crewmux-leap is a thin wrapper, not a new agent UI: every agent keeps its vendor's own interface,
permissions and conversation history. crewmux-leap only opens them, adds a sidebar and a tab bar, and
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

- **One command per project** — `crewmux-leap` creates `.agents/` on first use and opens the team.
- **Agents talk to each other** — MCP tools `send_message`, `submit_review`, `report_artifact`,
  `ask_user`, `list_agents`, `update_board`, `read_messages` (for roles with `watch`); a message is pasted into the recipient's terminal.
- **Resume** — close and reopen, each role continues its own conversation (Claude, Codex, Grok).
- **Add / remove agents while running** — `crewmux-leap open <role>` / `crewmux-leap close <role>`
  (or `Ctrl-b n` / `Ctrl-b X`); `roles.yaml` is re-read on open.
- **Any CLI via YAML** — describe how to pass the prompt, session id, resume and MCP in `cli:`;
  no code change needed. Grok support is just such a preset.
- **Built-in help for agents** — the `guide` MCP tool lets an agent answer "how do I configure…"
  and do it for you.
- **Status boards in the browser** — `Ctrl-b B` / `crewmux-leap board [name]` (127.0.0.1, a new token
  every run): `team` is generated from what the agents do, `plan` follows your `plan.md`
  (`- [x]` / `- [~]` / `- [!]` + 🟢🟡🟠⚪), and agents write `release` (GO / NO-GO), `review`,
  `debug` and `handoff` boards with `update_board`. `crewmux-leap board export <name>` saves one
  self-contained HTML file to attach to a PR. Checklist boards (one column per topic) can run
  live before/after previews of each change; see [live previews](docs/usage.md#live-beforeafter-previews).
- **Choose between live options** — mark a plan item `(ให้เลือก)` / `(options)` and the coder proposes up to 3
  options; you pick, approve or point at elements of the live preview on the board page, and the answer is typed
  into the coder's terminal. See [proposals](docs/usage.md#proposals-choose-between-live-options).
- **Coordinator role** — `crewmux-leap open coordinator` starts a role that reads every agent's messages
  in rounds and keeps one `progress` board: the plan's items with status and proof, plus the team's
  decisions and open questions. Project created before it? See
  [add the coordinator to an existing project](docs/usage.md#add-the-coordinator-to-an-existing-project).
- **Isolated** — one private tmux server per project (`tmux -L crewmux-leap-<project>`); your own tmux
  and your CLIs' global configs are never modified.

## Requirements

Linux or WSL, Node.js ≥ 22, tmux ≥ 3.2, and the agent CLIs you want to use, already logged in
(`claude`, `codex`, `grok`, …). pnpm is only needed to build from source.

## Install

```bash
npm i -g crewmux-leap
crewmux-leap help
```

From source: `git clone https://github.com/wasuza12345/crewmux && cd crewmux && pnpm install && pnpm build && npm link`.
Uninstall: `npm uninstall -g crewmux-leap`.

## Use

```bash
cd ~/projects/<your-repo>
crewmux-leap                                   # create .agents/ if missing → open planner (claude) + coder (codex)
crewmux-leap open reviewer                     # add a role while running
crewmux-leap status                            # who is running
crewmux-leap down                              # stop everything (conversations resume next time)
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

`.agents/` in your project:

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

## Spec gate: flow and data model before the plan

crewmux-leap adds a gate between "an idea" and "a plan". For a feature, the lead (`planner`) writes two files,
`.agents/knowledge/specs/<feature>/flow.md` (steps and APIs) and `db-relationship.md` (collections), in a small
fenced-YAML format. Two other agents, each with its own MCP server, audit them independently:
`taskflow` (claude, flow) and `dba` (codex, data model). They run the same deterministic checks (unknown
collection, field in the API but not in the DB, type mismatch, missing required field, dangling ref, cycles, ...),
negotiate conflicts (at most 2 rounds) and give the human one plain-text question with options. When both
sign a receipt for the current bytes of both files, `plan_add` writes `.agents/plans/<feature>/PLAN.md`; until then
it refuses, and a hand-written plan shows a red "spec not signed" banner on the plan board. The human can keep a
finding as is (a waiver, recorded with the human's own words); any edit to the spec expires waivers.

```bash
crewmux-leap open taskflow && crewmux-leap open dba   # the auditors are autostart: false
```

Then ask the planner to spec a feature. Grammar, every finding code with an example, the workflow and waivers:
[docs/spec-format.md](docs/spec-format.md).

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

crewmux-leap is an independent project, not affiliated with or endorsed by Anthropic, OpenAI or xAI.
Claude, Codex and Grok are trademarks of their respective owners. crewmux-leap only starts their official
CLIs with your own accounts. It is provided "as is" (see [LICENSE](LICENSE)); agents you run through
it can modify files and execute commands — review what they do.

## License

[MIT](LICENSE)
