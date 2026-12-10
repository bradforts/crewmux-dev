# Propose options, wait for the human's pick — design

Status: approved 2026-12-10 · 2026-12-10 · branch `feat/coordinator-role` · local commits only, never pushed.

## 1. Intent

Today the coder commits each plan item, the coordinator puts the before/after commits on the
`progress` board, and the human can only look **after** the work is done; the team never waits.
The human wants a say **before** work is settled, on items where there is a real choice:

- the team **proposes 2–3 working versions** of an item (real code, each runnable live), shown as
  boxes on the progress page: name, pros, cons, "view", "pick";
- the human **picks one**, or **picks one but asks for changes**, or **rejects all and asks for new
  ones** with a note;
- when asking for changes the human can **point at a spot on the live page** (an element) and say
  what they want there;
- the team revises and **proposes again** (one box) until the human **approves**.

Why: the human wants to steer the result (look, flow, approach) instead of fixing it afterwards,
without having to describe every option up front.

## 2. Goals, non-goals, anti-goals

Goals
- Option proposals with live previews of every option (decided: "ข — real versions of every option").
- Which items get options: **the planner decides** (items with a visible choice: look, flow, approach);
  the human can force it with `(ให้เลือก)` / `(options)` on a plan item and forbid it with
  `(ไม่ต้องถาม)` / `(no options)` — words, not symbols (decided) — or just tell the planner in words.
- Answering from the board page; the answer reaches the asking agent at once.
- Pointing at elements of the live preview (decided: "ข — a picker inside the preview").
- The team keeps working on unrelated items while a proposal waits.

Non-goals
- Options for every plan item. Internal work (DB wiring, tests, refactors) proceeds as today.
- Pointing at anything other than the HTML page of a preview (no pointing in native apps, PDFs, …).
- Remote or multi-user access: the board stays on 127.0.0.1 with its token.
- Merging/branch management for the human: the coder does all git work.

Anti-goals (a failure even if it "works")
- The team stops dead on every proposal while the human is away.
- The picker script ends up in the project's code, commits or previews it does not proxy.
- A page other than the board (e.g. the preview app itself, or any website) can send answers.
- Existing `ask_user` questions (plain text, answered in the terminal with Ctrl-b a) break or change.

## 3. Constraints (what exists today)

- `ask_user {question}` routes a `question` envelope to `user`; the harness flags `? N question(s)` in
  tmux and Ctrl-b a jumps to the asker's window, where the human types the answer into the agent CLI.
  The harness never sees that answer. The team board treats a question as open "until the asker says
  anything after it".
- Boards are served at `/board/<name>?t=<viewToken>` by the bridge's HTTP server on 127.0.0.1.
  The token is read-only today. CSP: inline only, `connect-src 'self'`, `frame-src` 127.0.0.1/localhost.
- Previews: `PreviewManager` runs one worktree + program per commit (`start/status/release`),
  maxRunning 4, idle 10 min; the board page frames the "before" side on `localhost:<port>` and the
  "after" side on `127.0.0.1:<port>` (two origins). Routes `POST/GET/DELETE /board/<name>/preview/<card>`.
- The harness types text into an agent's pane with `typeInto` (used for message delivery and wakes).
- Layer rule: `src/bridge` must not import `src/runtime`.

## 4. Approaches considered

1. **Extend `ask_user` (chosen).** A question may carry options with commits; the board shows open
   proposals as boxes and answers through the harness straight into the asker's terminal, like a
   message from the user. Pros: answer reaches the coder at once, no middleman, Ctrl-b a still works
   for plain questions. Cons: touches a tool every role uses; must stay backward compatible.
2. Coordinator relays everything through the board. Rejected: the coordinator wakes in rounds
   (5 messages / 10 min) so an answer could take 10 min to reach the coder, plus its token cost.

Pointing: (a) click coordinates — rejected, an agent cannot see the screen; (c) text only — kept as
the fallback; **(b) a picker injected by a crewmux proxy in front of each preview — chosen.**

## 5. Design

### 5.1 `ask_user` with options (bridge)

`ask_user` gains optional fields; without them it is exactly today's tool.

```
ask_user {
  question: string                       // what to decide, one or two lines
  item?: string                          // the plan item this is about (its text, as in plan.md)
  base?: commit ref                      // what the options start from (the "before")
  path?: string                          // page to open, default "/"
  options?: [ { id: "a"|"b"|"c", title ≤60, pros: string[] ≤3, cons: string[] ≤3, commit: ref } ]  // 1..3
}
```

- `options` requires `base`. 1 option = a revision to approve; 2–3 = a choice.
- Refs are resolved to full shas like `update_board` does (`resolveCommit`); an unknown ref is an error.
- The envelope stores the structured part (new optional field `proposal` on `AgentEnvelope`, so the
  message log, `read_messages` and the team board keep working).
- A proposal is **open** until: answered from the board; or superseded by a newer proposal from the
  same role with the same `item`; or the asker's session ends. (Not "the asker said anything": the
  coder keeps talking while it waits.) Plain questions keep today's rule.
- Tool description and `docs/agent-guide.md` explain: send a proposal, then continue with work that
  does not depend on it; do not ask the same item twice unless it replaces the old proposal.

### 5.2 Answering from the board (bridge HTTP + harness)

- `GET /board/proposals.json?t=` → open proposals: `{id, from, item, question, base, path, options, ts}`.
- `POST /board/proposals/<id>/answer?t=` with JSON:
  ```
  { kind: "pick", option: "b" }
  { kind: "pick-with-changes", option: "b", note?: string, pins: Pin[] }
  { kind: "approve" }                                  // 1-option proposals
  { kind: "changes", note?: string, pins: Pin[] }      // 1-option proposals
  { kind: "redo", note: string }                       // none of these; make new ones
  Pin = { side: "option id" , path, selector ≤300, text ≤200, tag, note ≤500 }   // at most 8
  ```
- The harness turns the answer into an `answer` envelope from `user` to the asker (`replyTo` = the
  question id), records it like any message (so the coordinator's `read_messages` sees decisions), and
  types it into the asker's pane, e.g.
  ```
  [crewmux] the user answered your proposal q_123 (sign-up page): option B, with changes:
    1. /register · button "สมัครสมาชิก" (form > button[type=submit]): "make it green and move it to the top"
  ```
- The proposal closes on answer; a second answer to the same id is refused (409).
- Write access: the view token now also answers proposals. It stays 127.0.0.1-only and unguessable;
  answer requests must be `POST` with `content-type: application/json` and an `Origin` equal to the
  board's own origin (a framed preview or any other page cannot answer).

### 5.3 Option previews (runtime + bridge)

- `POST/GET/DELETE /board/proposals/<id>/preview/<optionId>?t=` start / poll / release the pair
  (base, option commit) with the existing PreviewManager, same states and heartbeat as card previews.
  Up to 3 options + base = 4 programs = `maxRunning`; the page shows one option at a time (plus
  "before" if asked), so normally 2 run.

### 5.4 Picker proxy (runtime)

- For every preview program the harness also opens a **proxy port** on 127.0.0.1 that forwards HTTP
  and WebSocket traffic (Vite HMR keeps working) to the program, and injects one small script into
  `text/html` responses (before `</body>`, or appended). The board frames the proxy, not the program.
  The "before"/"after" sides keep different hosts (localhost vs 127.0.0.1) as today.
- The script does nothing until the board page sends `{crewmux:"pick", on:true}` via `postMessage`.
  Then hovering outlines elements; a click is swallowed and answers the parent with
  `{crewmux:"picked", path, selector, text, tag}` (selector: id, else a short CSS path; text: the
  element's visible text, trimmed). Esc / `on:false` stops picking.
- The script only answers its parent window and only messages carrying `crewmux`; the board page
  accepts `message` events only from the origins of the frames it created.
- If the program refuses framing, the "open in new tab" fallback stays and pointing is not available
  there (text note only).
- No change to the project: nothing is written into the worktree; the script exists only in proxied
  responses. Compressed HTML is requested uncompressed from the program (`accept-encoding: identity`).

### 5.5 Board page

- A strip at the top of the **progress** page: "⏸ N waiting for you". Each open proposal is a section:
  the question, the boxes (title, pros ✓, cons ✗, **ดูตัวอย่าง**, **เลือก**, **เลือก แต่ขอแก้…**),
  and **ไม่เอาสักแบบ — คิดใหม่** with a text box. A 1-option proposal shows **อนุมัติ** /
  **ขอแก้…**.
- **ดูตัวอย่าง** opens the option in the detail panel with the existing Before | After | Side by side tabs.
- **ขอแก้…** turns on pointing in the visible frame: click an element → a small note field pinned to
  it; several pins allowed; plus one general note; **ส่ง** sends the answer.
- After sending: the section shows "sent — waiting for the team's next version" until the proposal
  disappears from the list.
- Snapshot exports show proposals read-only (no buttons).

### 5.6 Roles and prompts

- **Planner**: when writing `plan.md`, mark items that have a visible choice with `(ให้เลือก)`; never mark one
  that has `(ไม่ต้องถาม)` / `(no options)`. When the human says in words which items to propose or not, write
  the mark for them; marks that came from the human are never changed by the planner. The plan board shows
  the mark as a tag. Both Thai and English marks are recognised everywhere.
- **Coder**: for an item marked `(ให้เลือก)` / `(options)`:
  1. note `base` = `git rev-parse HEAD`; build each option on its own branch
     `option/<item-slug>/<a|b|c>` from `base`, one commit each; return to the working branch;
  2. `ask_user` with the options; continue with items that do not depend on this one;
  3. on the answer: pick → merge or cherry-pick that option onto the working branch; apply requested
     changes (pins tell where); commit; send a 1-option proposal of the result; redo → build new options;
  4. on approve: the item is done; delete its `option/…` branches.
  Items without the mark work as today.
- **Coordinator**: an item with an open proposal is `blocked` "⏸ waiting for you" on `progress`;
  decisions (picked option, approval) go into the `Decisions` column.

### 5.7 Settled after the builder check

- **No preview, or nothing to see** (no `preview` block in config.yaml, or a CLI/library project):
  proposals still work. Boxes show title, pros, cons and the option's changed files
  (`git diff --stat base..commit`); the view button is hidden. `ask_user` does not require a preview config.
- **State and restarts.** No new store: a proposal is the `question` envelope with its `proposal` field;
  it is closed by an `answer` envelope from `user` whose `replyTo` is its id, by a newer proposal from
  the same role with the same normalised `item`, or when the asker is not running. All of these come
  from the persisted message log, so open proposals survive a harness restart / resume. An answer to a
  proposal whose asker is not running is refused (409 "the coder is not running — open it, then answer").
- **Delivery** reuses `deliver`/`typeInto`, exactly like a message from another agent (same queueing,
  same risks as today). The `ask_user` description changes: plain question → end your turn;
  proposal → continue with work that does not depend on it.
- **`item` matching** for supersede and for the ⏸ marker: trim, lowercase, collapse spaces, drop
  emoji, the marks `(ให้เลือก)` `(options)` `(ไม่ต้องถาม)` `(no options)`, backticks and a leading checkbox. A miss only leaves an older proposal open;
  the human can still answer or ignore it.
- **Building options** without disturbing the coder's own checkout (or its `agent/<runId>/<role>`
  worktree): per option, `git worktree add -b option/<slug>/<id> <tmp> <base>`, build, commit, then
  `git worktree remove <tmp>`. The coder never switches its own branch.
- **Revisions** (1-option proposals) keep the **original `base`**, so "Before" is always the state
  before the item was touched.
- **Pins** only on the option's frame ("After"); picking is off in "Before".
- **⏸ on the progress page is computed by the page**, not written by the coordinator: a progress card
  whose normalised title matches an open proposal's `item` gets a ⏸ marker and links to it. The
  coordinator's rules still say to show it as `blocked` "waiting for you"; the page does not depend on it.
- **Proxy lifecycle**: one proxy per running preview program, opened and closed with it; its port is
  what the preview status reports as the URL, so the page frames the proxy.

## 6. What is left to the builder

- Exact selector algorithm, script size/styling, and pin UI details.
- Proxy implementation details (header rewriting, chunked bodies, HMR socket paths).
- Exact wording of tool descriptions, prompts and the typed answer line (keep it short and parseable).
- How the strip lays out on narrow screens.

## 7. Calls I made (not discussed with the human)

- 2–3 options per proposal; at most 8 pins per answer.
- Planner marks its own `(ให้เลือก)` and does not touch the human's; how it tells them apart is the builder's
  call (e.g. the planner records which marks it was told to write).
- Proposals close on answer / supersede / asker exit, not on "asker said anything".
- The view token gains the right to answer proposals (local only, same-origin POST).
- Option branches named `option/<item-slug>/<id>`, deleted after approval.
- Proposals appear on the progress page (not a separate tab).
