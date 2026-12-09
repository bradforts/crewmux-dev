# Coordinator role — design

Status: draft for approval · 2026-12-09

## Intent

Today every agent sees only the messages addressed to it, and the human has to read each
agent's terminal to know what the team discussed and whether the work still follows the plan.
The human wants one place that answers, without reading every message:

1. **What has the team talked about?** Main topics and subtopics, decisions, open questions.
2. **Is the work following the plan?** A checklist against `plan.md`: done (with proof),
   in progress, stuck, and work that is not in the plan.

A new role, `coordinator`, produces both as boards. The harness wakes it in rounds; a summary up
to 5–10 minutes stale is acceptable.

This is part A of a larger wish. Part B — the team proposes 2–3 clickable design options at
decision points and the human picks one — comes later and will build on the `progress` board
(a chosen option becomes / updates a plan item). Nothing in part A may block that.

## Goals

- A `coordinator` role that runs on any CLI kind (claude, codex, custom), shipped in `templates/`.
- A new MCP tool `read_messages` so a permitted role can read the whole team's message history.
- The harness wakes the coordinator in rounds: when N new messages have accumulated, or when
  M minutes have passed with at least one new message — whichever comes first.
- Two boards written by the coordinator with the existing `update_board`:
  - `summary` — columns = main topics, cards = subtopics (who, what was decided, what is open).
  - `progress` — the plan's items with status and proof tier, plus an "off plan" column.
- Escalation per the rules file (defaults below).

## Non-goals

- The coordinator does not write code, does not edit `plan.md`, does not add or remove plan items.
  The planner owns the plan; the coordinator only reports status against it.
- No new board UI; existing board rendering is used as-is.
- No cross-run history: `read_messages` reads the current run only.
- Part B (design options) is out of scope.

## Anti-goals (failure even if it "works")

- The coordinator interrupts the human often. `ask_user` only when scope changes.
- The coordinator burns tokens while the team is idle (no wake without new messages).
- The coordinator triggers itself: its own messages and its wake notices never count.
- Any role can read everyone's messages. Only roles that opted in can (see Security).
- "Done" based only on an agent saying so.

## Approaches considered

- **A. Harness wakes the coordinator (chosen).** New `read_messages` tool + a wake scheduler in
  the harness, configured per role in `roles.yaml`. Works with every CLI kind, costs nothing while
  the team is quiet, survives restarts (config, not a session-local timer). Costs a moderate
  harness change.
- **B. The coordinator schedules itself** (e.g. Claude Code's own loop) and polls `read_messages`.
  Smallest code change, but Claude-only, polls even when idle, and the schedule dies with the
  session. Rejected: the crew mixes vendors and the role must be portable.
- Rejected early: CC every message to the coordinator (contradicts batched updates, token cost);
  a non-LLM summarizer in the harness (cannot group content into topics).

## Design

### 1. Config — `roles.yaml`

`RoleBinding` (`src/config/schema.ts:99`) gains an optional `watch` block:

```yaml
roles:
  coordinator:
    agent: claude
    prompt: coordinator.md
    rules: [rules/coordination.md]
    watch:
      messages: 5      # wake after this many new messages (default 5, min 1)
      minutes: 10      # …or after this long with at least one new message (default 10, min 1)
      quietMinutes: 30 # one extra wake after this long with no message at all (default 30)
```

`watch` present = the role may call `read_messages` **and** is woken in rounds. Absent = neither.
More than one role may have `watch`; each has its own cursor and counters.

**Working directory (decided by Claude).** A role with `watch` always runs in the project root,
even with `isolation: worktree` — it edits nothing, and it needs the planner's `plan.md` and every
branch. In worktree mode the prompt tells it to inspect the role branches `agent/<run>/<role>`
(`git log`/`git diff baseBranch...agent/<run>/<role>`), which share the root's object store.
`read_messages` returns `plan` relative to the project root.

### 2. MCP tool — `read_messages` (`src/bridge/tools.ts`)

Input: `{ limit?: number (default 100, max 200) }`.
Returns the messages of the current run after this role's cursor, oldest first, and advances the
cursor past what it returned:

```jsonc
{
  "messages": [
    { "seq": 41, "ts": 1765270000000, "from": "coder", "to": "planner", "type": "request",
      "content": "…",            // clipped to 4000 chars, with "…[clipped]" marker
      "replyTo": "m_…", "verdict": "approve",
      "artifacts": [{ "id": "a_…", "kind": "diff", "path": "…", "summary": "…" }] }
  ],
  "more": false,                  // true = call again for the rest
  "plan": "plan.md",              // the plan file the harness uses, or null if none
  "runId": "r_…",                 // this run; worktree branches are agent/<runId>/<role>
  "baseBranch": "main"            // config.yaml → baseBranch
}
```

- Source: `message` events (`src/protocol/events.ts:12`) from the event store, current run.
  Messages to `user` (`ask_user` questions) are included. **The human's answers are not recorded**
  — they are typed straight into the asking agent's CLI and produce no event. Decided by the human:
  accept this. The summary shows such a question as `blocked` "waiting for you" and infers the
  decision from what the agents do next. A recorded reply path (e.g. `crewmux reply`) is out of scope.
- Excluded: messages the caller itself sent.
- Artifacts are resolved to kind/path/summary from `artifact.created` events; file contents are
  not included — the coordinator reads files itself (path policy still applies to `report_artifact`).
- Calling it without `watch` → `ToolError("read_messages is only for roles with watch in roles.yaml")`.
- The cursor lives in the harness (in memory, per role). A new run starts at the run's beginning.

### 3. Wake scheduler (new `src/runtime/watch.ts`, wired in `harness.ts`)

A pure state machine plus a thin timer, so the decision logic is testable without tmux:

- State per watching role: `pending` (count of new messages since the cursor, excluding its own),
  `oldestPendingAt`, `lastWakeAt`, `awaitingRead` (a wake was sent and `read_messages` has not been
  called since).
- On every `message` event (bus subscription, like `onEvent` at `harness.ts:240`): bump `pending`
  for each watching role that did not send it.
- Every 30 s (and on each message): wake if the role is running AND not `awaitingRead` AND
  (`pending >= messages` OR (`pending >= 1` AND now − `oldestPendingAt` >= `minutes`)).
- Wake = type a short line into the role's pane through the existing delivery queue
  (`typeInto`/`enqueue`, so it never interleaves with a message paste), e.g.
  `[crewmux] coordination round: 7 new messages — call read_messages, then update the summary and progress boards.`
  and publish a new event `watch.wake { role, pending }` (shown in the harness log and team board activity).
- `read_messages` clears `awaitingRead` and resets `pending`/`oldestPendingAt` to what is still unread.
- **Busy / idle.** crewmux has no reliable "agent is idle" signal (session status is only
  starting/running/exited, `src/protocol/sessions.ts:3`). "Not busy" is therefore defined as
  "has consumed the previous wake" (`awaitingRead` false). A wake typed while the CLI is mid-turn
  is queued by the CLI itself, as ordinary messages already are. Safety valve: if `awaitingRead`
  stays true for 30 min, allow one more wake and log it (the CLI may have lost the input) — at
  most one retry per awaiting period, and none while nothing is pending (fix wave, item 2).
- **Ready / reset (fix wave, item 1).** A wake is held until the role's CLI is ready: its first
  authenticated MCP request on its session token, or 60 s after launch. `awaitingRead` is cleared
  when the role is launched, when it exits, and when typing the wake fails.
- A watcher added mid-run (or whose `watch` changed on reload) starts with `pending` /
  `oldestPendingAt` taken from its unread messages in the feed (fix wave, item 3).
- **Quiet-team wake (decided by the human).** When at least one message arrived since the
  previous quiet wake and no message at all has arrived for `quietMinutes` (default 30, a field of
  `watch`), wake **once** with a line saying the team has been quiet, so stuck items get flagged.
  No further quiet wake until a new message arrives. It still respects `awaitingRead`.
- Role not running (closed/exited): counting continues, no wake; when it is opened again it is
  woken on the next tick if the thresholds are met.

### 4. Role files (in `templates/.crewmux/`, also documented in `docs/agent-guide.md`)

- `prompts/coordinator.md` — the procedure for one round:
  1. `read_messages` until `more` is false.
  2. Update `summary`: group into main topics → subtopics; each card says who, what was decided,
     what is open; status `done` (settled) / `active` / `blocked` (waiting on someone).
  3. Read the plan file; check claims against evidence (attached `test_report`/`diff` artifacts,
     `submit_review` verdicts, `git log`/`git diff` it runs itself). Update `progress`.
  4. Apply `rules/coordination.md` for escalation. End the turn.
  - Never edit files other than through `update_board`; never message coder roles directly with
    instructions — escalation goes to the planner or the human.
- `rules/coordination.md` — the defaults, editable per project:
  - **Done** = a passing `test_report` or an `approve` review covers it (🟢/🟡 per proof tier); an
    agent saying "done" alone stays `active` with a note.
  - **Off plan** = changed files or work not traceable to any plan item.
  - **Stuck** = an item `active` with no related message for 30 min, or a `request_changes` with no
    follow-up.
  - **Escalation:** always shown on the board; off-plan and stuck → one `send_message` to `planner`
    (type `info`), not repeated for the same item; `ask_user` only when the scope changes (work that
    adds/removes a plan item, or the planner and another role disagree on scope).
- `roles.yaml` template: add `coordinator` with `autostart: false` and the `watch` block above.

### 5. Boards

- `summary`: kind `custom`. Banner = one line on the state of the team. Columns = main topics
  (max 12, per `BOARD_LIMITS`), cards = subtopics.
- `progress`: kind `plan`. Columns mirror the plan's `##` sections plus `Off plan`; cards keep the
  plan item's text, status, proof tier. It does **not** use the name `plan`, so the file-generated
  `plan` board stays the planner's view.
- Recipes for both go into `docs/agent-guide.md` §5.3 so `guide("board summary")` returns them.

### 6. Security

`read_messages` exposes every agent's messages to the caller. Agents can prompt-inject each other
(SECURITY.md), so reading is opt-in per role (`watch`) and decided by the human in `roles.yaml`,
never by a tool argument. Identity for the cursor and the exclusion of own messages comes from
the bearer token, as for every other tool. Add a line to SECURITY.md.

**This is a convention, not an enforced boundary (decided by Claude).** Agents have a shell and
may edit `.crewmux/` (agent-guide §2), and could already read `.crewmux/state/harness.db`
directly. Any open or restart of any role re-reads `roles.yaml`, so editing it is enough for a
role to gain `watch`. Enforcing it would also
break adding roles at runtime (`roles.yaml` is re-read on open). SECURITY.md states plainly that
`watch` limits what the MCP tool hands out, not what a shell-capable agent can read.

## Code touch list (expected)

| File | Change |
|---|---|
| `src/config/schema.ts` | `watch` on `RoleBinding` |
| `src/protocol/events.ts` | `watch.wake` event |
| `src/bridge/tools.ts` | `read_messages` input, description, handler; a `messages` dep in `BridgeDeps` |
| `src/runtime/watch.ts` (new) | pure wake decision + per-role state |
| `src/runtime/harness.ts` | wire bus → watch, timer, wake delivery, provide `messages` dep |
| `src/persistence/events.ts` | query message/artifact events of a run after a seq (reuse `since`) |
| `templates/.crewmux/…` | `prompts/coordinator.md`, `rules/coordination.md`, roles.yaml entry |
| `docs/agent-guide.md`, `docs/usage.md`, `README.md`, `SECURITY.md` | role, tool, `watch`, board recipes |
| `test/watch.test.ts` (new) | thresholds, self-exclusion, awaitingRead, safety valve, quiet wake once, not-running |
| `test/bridge.test.ts` | `read_messages`: permission, cursor, clipping, `more`, own messages excluded; tool count 8 → 9 |
| `test/config.test.ts` | `watch` defaults and validation |
| `test/e2e-tmux.test.ts` | one end-to-end: messages → wake line appears in the coordinator pane |

## Left to the builder

- Exact wording of the wake line and the prompt/rules prose.
- Whether the 30 s tick reuses the existing watcher interval (`harness.ts:89`) or its own timer.
- How `read_messages` gets events (in-memory list vs. `EventStore` query) as long as it is per run
  and survives the coordinator being closed and reopened within the run.
