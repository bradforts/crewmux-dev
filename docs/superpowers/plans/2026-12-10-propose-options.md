# Team Proposals (Options, Pointing, Revise Loop) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agents propose 1–3 live versions of a plan item through `ask_user`; the human picks, asks for changes by pointing at elements of the live preview, or asks for new options from the progress page; the answer is typed into the asker's terminal at once.

**Architecture:** The proposal is structured data on the existing `question` envelope (`AgentEnvelope.proposal`). Runtime derives open proposals from the persisted event log and turns a board answer into an `answer` envelope from `user` (delivered by the existing `deliver`). The bridge serves proposals and option previews over the board HTTP server, now with one write route. Each preview program is fronted by a small proxy that injects a picker script; the board page talks to it with `postMessage`.

**Tech Stack:** TypeScript ESM, Node ≥22, zod 4, vitest, happy-dom (page tests), node:http/net (proxy).

**Spec:** `docs/superpowers/specs/2026-12-10-propose-options-design.md` (approved, 5ca2059).

## Global Constraints

- Local commits only on `feat/coordinator-role`; never push. Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Tests run in the WSL LF mirror: `MSYS_NO_PATHCONV=1 wsl.exe -d Ubuntu -- bash /mnt/c/Users/User/AppData/Local/Temp/claude/s/217753387753/scratchpad/wsl-test.sh [cmd]` (no cmd = typecheck + full suite).
- Layer rule: `src/bridge` must not import `src/runtime`.
- `ask_user {question}` without the new fields behaves exactly as today (plain questions, Ctrl-b a).
- Options: 1..3, ids `a` `b` `c`, `title` ≤60, `pros`/`cons` ≤3 items each ≤120; `options` requires `base`; `path` default `"/"`.
- Answer kinds: `pick`, `pick-with-changes`, `approve`, `changes`, `redo`. Pins ≤8; `selector` ≤300, `text` ≤200, `note` ≤500; `redo` needs a non-empty `note`.
- A proposal is open until: an `answer` from `user` with `replyTo` = its id; or a newer proposal from the same role with the same normalised `item`; or its role is not running. Plain questions keep today's rule.
- Answer route: `POST`, `content-type: application/json`, `Origin` equal to the board's origin, body ≤64 KiB, view token in `?t=`. Second answer → 409; asker not running → 409 with "the coder is not running — open it, then answer" (role name substituted).
- Plan marks (Thai and English, both everywhere): force `(ให้เลือก)` / `(options)`; forbid `(ไม่ต้องถาม)` / `(no options)`.
- Revisions keep the original `base`. Pins only on the option frame ("After"). No preview config → proposals still work, boxes list changed files.
- Option branches `option/<item-slug>/<id>`, built with `git worktree add -b … <tmp> <base>`; deleted after approval (coder's job, prompt-only).
- Rulings against the spec text (recorded so reviewers do not flag them): snapshot exports show no proposals (they are not board data, and a snapshot cannot answer); the proxy drops CSP/X-Frame-Options from HTML so the picker runs and the frame always loads (spec 5.4 kept a new-tab fallback); the proposals strip shows on every live board page, not only progress (it is where the human is).

## Review Focus

1. Two answers racing for the same proposal (double click, two tabs) → exactly one is delivered; the other gets 409. (Task 3)
2. A request from the framed preview (or any other origin) to the answer route → refused even with the right token. (Task 4)
3. An HTML response that is gzip-compressed or chunked by the dev server → still gets the picker, and non-HTML (JS, images, HMR websocket) passes byte-identical. (Task 5)
4. `message` events from a frame origin the page did not create, or without `crewmux` → ignored. (Task 7)
5. Harness restarted while a proposal waits → it is still listed and answerable once the role runs again. (Task 3)

---

### Task 1: Protocol — proposal types, item normalisation, plan marks

**Files:**
- Create: `src/protocol/proposals.ts` (export from `src/protocol/index.ts`)
- Modify: `src/protocol/messages.ts` (optional `proposal` on `AgentEnvelope`)
- Test: `test/proposals.test.ts` (new)

**Interfaces — Produces:**
- `ProposalOption = z.object({ id: z.enum(["a","b","c"]), title: z.string().min(1).max(60), pros: z.array(z.string().max(120)).max(3).default([]), cons: …same, commit: z.string().min(1), files: z.array(z.string()).max(20).optional() })`
- `Proposal = z.object({ item: z.string().max(300).optional(), base: z.string().min(1), path: z.string().default("/"), options: z.array(ProposalOption).min(1).max(3) })` with a refine: option ids unique.
- `Pin = z.object({ path: z.string().max(300), selector: z.string().max(300), text: z.string().max(200).default(""), tag: z.string().max(40), note: z.string().max(500).default("") })`
- `ProposalAnswer = z.discriminatedUnion("kind", [ {kind:"pick", option}, {kind:"pick-with-changes", option, note?, pins ≤8}, {kind:"approve"}, {kind:"changes", note?, pins ≤8}, {kind:"redo", note: min(1)} ])`
- `normalizeItem(text: string): string` — trim, lowercase, drop a leading `- [ ]`/`- [x]`/`- [~]`/`- [!]`, drop backticks, drop the four plan marks, drop emoji (`\p{Extended_Pictographic}` and U+FE0F), collapse whitespace.
- `planMark(text: string): { text: string; mark?: "options" | "no-options" }` — finds and removes one mark (Thai or English, case-insensitive for English).
- `AgentEnvelope.proposal?: Proposal`.

- [ ] **Step 1: Write the failing tests** in `test/proposals.test.ts`:
  - `"Proposal: 1..3 options with unique ids; options need a base"` — `Proposal.safeParse({base:"x", options:[]})` fails; 4 options fail; duplicate ids fail; `{base:"x", options:[{id:"a",title:"A",commit:"c"}]}` parses with `path === "/"`, `pros` `[]`.
  - `"ProposalAnswer: redo needs a note; pins are limited"` — `{kind:"redo", note:""}` fails; 9 pins fail; `{kind:"pick", option:"b"}` parses.
  - `"normalizeItem ignores marks, emoji, checkbox and spacing"` — `normalizeItem("- [ ] หน้าสมัคร  สมาชิก 🎨 (ให้เลือก)") === normalizeItem("หน้าสมัคร สมาชิก")`; ``normalizeItem("Sign-up `page` (Options)") === "sign-up page"``.
  - `"planMark finds Thai and English marks and strips them"` — `planMark("หน้าสมัคร (ให้เลือก)")` → `{text:"หน้าสมัคร", mark:"options"}`; `"x (No Options)"` → `mark:"no-options"`; `"x"` → no mark.
  - `"AgentEnvelope keeps a proposal"` — parse an envelope with `proposal` and without it.
- [ ] **Step 2: Run** `…wsl-test.sh npx vitest run test/proposals.test.ts` → FAIL (module missing).
- [ ] **Step 3: Implement** the schemas and two functions in `src/protocol/proposals.ts`; add `proposal: Proposal.optional()` to `AgentEnvelope` (import from `./proposals.js`; no cycle: proposals.ts imports only zod).
- [ ] **Step 4: Run** the file, then the full suite → PASS.
- [ ] **Step 5: Commit** `feat(protocol): proposal, answer and pin schemas; item normalisation and plan marks`.

### Task 2: Bridge — `ask_user` with options

**Files:**
- Modify: `src/bridge/tools.ts` (`TOOL_INPUTS.ask_user`, `TOOL_DESCRIPTIONS.ask_user`, `BridgeDeps`, handler)
- Modify: `src/bridge/mcp-server.ts` only if the tool schema is registered there by hand
- Modify: `src/runtime/harness.ts` (pass `changedFiles`), `src/workspace/git.ts` (add `changedFiles`)
- Test: `test/bridge.test.ts`

**Interfaces:**
- Consumes: `Proposal`, `ProposalOption` (Task 1); existing `deps.resolveCommit`.
- Produces: `BridgeDeps.changedFiles?: (base: string, commit: string) => Promise<string[]>`; `changedFiles(root: string, base: string, commit: string): Promise<string[]>` in `src/workspace/git.ts` (`git diff --name-only base commit`, at most 20 names); the published `question` envelope carries `proposal` with full shas and per-option `files` when `changedFiles` is given.
- `ask_user` input: `{ question, item?, base?, path?, options? }` where `options` items are `{ id, title, pros?, cons?, commit }`.

- [ ] **Step 1: Write failing tests** in the bridge `describe`:
  - `"ask_user: a plain question is unchanged"` — the envelope has no `proposal` (keep the existing assertion and add this).
  - `"ask_user: options resolve base and commits to full shas and record changed files"` — with `bridgeDeps.resolveCommit` mapping `"b1"`→`"1".repeat(40)`, `"o1"`→`"2".repeat(40)` and `bridgeDeps.changedFiles = async () => ["src/a.ts"]`; the published envelope has `proposal: { base: "1"*40, path: "/register", item: "หน้าสมัคร", options: [{ id: "a", commit: "2"*40, files: ["src/a.ts"], … }] }`.
  - `"ask_user: options without base, an unknown ref, or duplicate ids are refused"` — each `isError` with text matching `/base/`, `/is not a commit in this repository/`, `/unique/`; nothing published.
  - `"ask_user: the description tells a proposer to keep working"` — `TOOL_DESCRIPTIONS.ask_user` contains `"end your turn"` and `"continue"`.
- [ ] **Step 2: Run** `npx vitest run test/bridge.test.ts` → the new tests FAIL.
- [ ] **Step 3: Implement.** Validate with `Proposal` after resolving (dedupe refs as `update_board` does). Description: plain question → "end your turn after asking"; with `options` → "a proposal: the human picks on the progress page; continue with work that does not depend on it; a newer proposal for the same item replaces the old one". Wire `changedFiles: (b, c) => changedFiles(config.root, b, c)` in the harness.
- [ ] **Step 4: Run** the full suite → PASS.
- [ ] **Step 5: Commit** `feat(bridge): ask_user can carry options with commits (proposals)`.

### Task 3: Runtime — open proposals and answering

**Files:**
- Create: `src/runtime/proposals.ts`
- Modify: `src/runtime/harness.ts` (BoardAccess gets `proposals`), `src/bridge/tools.ts` (interfaces only)
- Test: `test/proposals.test.ts`

**Interfaces:**
- Produces (bridge-side types in `src/bridge/tools.ts`):
  ```ts
  export interface ProposalView { id: string; from: string; ts: number; question: string; item?: string; base: string; path: string; options: ProposalOption[] }
  export interface ProposalAccess {
    list(): ProposalView[];
    /** Throws ProposalError(status, message): 404 unknown/closed id, 409 already answered or asker not running, 400 option id not in the proposal / approve|changes on a multi-option proposal / pick on a 1-option proposal. */
    answer(id: string, answer: ProposalAnswer): void;
  }
  export class ProposalError extends Error { constructor(readonly status: 400 | 404 | 409, message: string) }
  BoardAccess.proposals?: ProposalAccess
  ```
- Produces (runtime, pure): `openProposals(events: HarnessEvent[], running: (role: string) => boolean): ProposalView[]` (oldest first) and `formatAnswer(p: ProposalView, a: ProposalAnswer): string`.
- Harness: events = `store.replay(previousRunId)` (the run that was latest before this one started, if any) followed by `store.replay(this.runId)`. `answer` re-checks openness, then publishes `{ type: "message", envelope: { id: newId("msg"), from: USER, to: p.from, type: "answer", replyTo: p.id, content: formatAnswer(p, a), artifacts: [] } }` — the existing `deliver` types it in. Answers are serialised (one at a time) so a racing second answer sees the first.
- `formatAnswer` first line: `[crewmux] the user answered your proposal <id>` + ` (<item>)` when set + `: ` + one of `option B` · `option B, with changes:` · `approved` · `changes requested:` · `none of these — make new options:`; then the note on its own line and pins as `  N. <path> · <tag> "<text>" (<selector>): "<note>"`.

- [ ] **Step 1: Write failing tests:**
  - `"openProposals: a proposal stays open while its asker keeps talking"` — question-with-proposal from coder, then coder → planner request: still open (a plain question would close).
  - `"openProposals: closed by an answer with replyTo, by a newer proposal for the same item, or when the asker is not running"` — three cases; a newer proposal for a *different* item leaves both open; item match uses `normalizeItem` (`"Sign-up page"` vs `"sign-up  page (options)"` supersede).
  - `"openProposals: plain questions are not proposals"` — not listed.
  - `"formatAnswer: every kind"` — exact strings for `pick`, `pick-with-changes` with 2 pins and a note, `approve`, `changes`, `redo`.
  - `"harness proposals: answer publishes one user answer; a second answer is 409"` — use a `Harness` test double if one exists in `test/e2e-tmux.test.ts` helpers; otherwise test a small `ProposalBook` class (`new ProposalBook({ events, running, publish })`) that the harness wraps, and assert one published envelope `{from:"user", to:"coder", type:"answer", replyTo:id}` then `ProposalError` 409.
  - `"harness proposals: 400 for an option not offered, approve on a choice, pick on a revision; 409 when the asker is not running"`.
  - `"proposals survive a restart: the previous run's open proposal is listed"` — `ProposalBook` given events of run r1 (proposal) + run r2 (no answer) lists it.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `openProposals`, `formatAnswer`, `ProposalBook` (holds the event source + `running` + `publish`; `list()`, `answer()`), wire it into `boardAccess()`; previous run id = `store.latestRunId()` read in `start()` before publishing `run.status started`.
- [ ] **Step 4: Run** full suite → PASS.
- [ ] **Step 5: Commit** `feat(runtime): open proposals from the event log; answers go to the asker as a user message`.

### Task 4: Bridge HTTP — proposals list, answer, option previews

**Files:**
- Modify: `src/bridge/board-http.ts`, `src/bridge/mcp-server.ts` (pass the request body / allow async), `src/bridge/tools.ts` (`update_board` refuses the name `proposals`)
- Test: `test/bridge.test.ts` (`describe("board pages over HTTP")`)

**Interfaces:**
- Consumes: `ProposalAccess`, `ProposalError` (Task 3), `PreviewAccess`.
- Routes (all need `?t=`):
  - `GET /board/proposals.json` → `{ proposals: ProposalView[] }` (empty list when `boards.proposals` is absent).
  - `POST /board/proposals/<id>/answer` → 204 on success; 400 bad JSON / schema (`ProposalAnswer`); 403 when `Origin` is missing or ≠ the request's own `http://<host>` (the board origin); 415 when not `application/json`; 413 over 64 KiB; `ProposalError.status` passed through with `{error}`.
  - `GET|POST|DELETE /board/proposals/<id>/preview/<optionId>` → same body shape as card previews: `{ before: side(base, "localhost"), after: side(option.commit, "127.0.0.1") }`, path from the proposal; 404 unknown proposal/option or no previews configured; DELETE releases both, 204.
- `update_board` with name `proposals` → ToolError `"board "proposals" is reserved"`.

- [ ] **Step 1: Write failing tests** (with a `proposalFake: ProposalAccess` in the fixture, settable per test like `previewFake`):
  - `"proposals.json lists open proposals; 401 without the token"`.
  - `"answer: 204 and the answer reaches ProposalAccess.answer once"`.
  - `"answer: refused without the board's Origin, from another origin, without JSON content-type, over 64 KiB, or with a bad body"` — statuses 403, 403, 415, 413, 400; `answer` never called.
  - `"answer: ProposalError statuses pass through"` — fake throws 409 → response 409 with its message.
  - `"option preview: POST starts base and the option's commit; DELETE releases both"` — `previewCalls` equal `["start <base>", "start <commit>"]`, then `release` × 2.
  - `"update_board refuses the reserved name proposals"`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Match `/board/proposals…` routes before the generic board regex. Read the body with a 64 KiB cap. Origin check: `req.headers.origin === \`http://${req.headers.host}\``.
- [ ] **Step 4: Run** full suite → PASS.
- [ ] **Step 5: Commit** `feat(bridge): proposals over the board HTTP server — list, answer (same-origin POST), option previews`.

### Task 5: Runtime — picker proxy in front of each preview

**Files:**
- Create: `src/runtime/preview-proxy.ts`, `templates/picker.js`
- Modify: `src/runtime/previews.ts` (start a proxy when the program is ready; status reports the proxy port; close it in `stop`), `src/runtime/harness.ts` (pass the board origin)
- Test: `test/preview-proxy.test.ts` (new), `test/preview.test.ts`

**Interfaces:**
- Produces: `startPickerProxy(opts: { upstreamPort: number; boardOrigin: string; script?: string }): Promise<{ port: number; close(): Promise<void> }>` — listens on 127.0.0.1:0; forwards every request and `upgrade` (WebSocket) to `127.0.0.1:<upstreamPort>`; for `text/html` responses it requests `accept-encoding: identity`, buffers, injects `<script>` + picker source (with `__CREWMUX_BOARD_ORIGIN__` replaced by `JSON.stringify(boardOrigin)`) before the last `</body>` (or appends), fixes `content-length`, and drops `content-security-policy`, `content-security-policy-report-only` and `x-frame-options` (ruling: the picker must run and the frame must load; local preview of the user's own app). Other responses stream through unchanged.
- `PreviewManagerOptions.boardOrigin?: string` — when set, each ready program gets a proxy; `PreviewStatus.port` is the proxy port and `framable` is `true`; without it behaviour is unchanged.
- `templates/picker.js` (plain browser JS, no imports): idle until `message` from `window.parent` with `data.crewmux === "pick"`; `on:true` → hover outline (2px, `outline-offset:2px`, a fixed colour), click → `preventDefault`+`stopPropagation`, posts `{ crewmux: "picked", path: location.pathname, selector, text, tag }` to `window.parent` with target origin = board origin; `on:false` or Esc stops. Selector: `#id` when the id is unique, else up to 4 levels of `tag:nth-of-type(n)` joined by ` > `. Text: `innerText` trimmed to 200.

- [ ] **Step 1: Write failing tests** in `test/preview-proxy.test.ts` (an upstream `http.createServer` in the test):
  - `"injects the picker into HTML before </body> and fixes content-length"`.
  - `"gzip HTML from upstream is still injected (proxy asks for identity)"` — upstream gzips only when `accept-encoding` includes gzip.
  - `"non-HTML passes byte-identical; CSP and X-Frame-Options are dropped only from HTML"`.
  - `"WebSocket upgrade is forwarded"` — upstream echoes over a raw upgrade (`node:net`), client sends `hello`, gets `hello`.
  - `"the script carries the board origin"` — injected body contains `"http://127.0.0.1:4000"` for `boardOrigin: "http://127.0.0.1:4000"`.
  - in `test/preview.test.ts`: `"with boardOrigin, status reports the proxy port and the page there has the picker"`; existing tests stay as they are (no boardOrigin).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** the proxy, the script, the manager integration (`e.proxy` closed in `stop`), harness passes `boardOrigin: this.mcp.origin` (known after `mcp.start()`; create the manager option lazily or set it via a setter `setBoardOrigin(origin)` called in `start()`).
- [ ] **Step 4: Run** full suite → PASS.
- [ ] **Step 5: Commit** `feat(previews): a picker proxy in front of each preview program`.

### Task 6: Board page — proposals strip, option boxes, answers

**Files:**
- Modify: `templates/board.html`
- Test: `test/board-page.test.ts`

**Interfaces:**
- Consumes: routes of Task 4. Page polls `GET /board/proposals.json` with the board poll (live mode only, any board page shows the strip when the list is non-empty; it sits above the title).
- UI per proposal (`data-proposal="<id>"`): question + `from`; one box per option (`.opt[data-opt]`): title, pros (✓), cons (✗), files (when the option has `files` and no previews are configured, i.e. the option preview POST answers 404), buttons `ดูตัวอย่าง`, `เลือก`, `เลือก แต่ขอแก้…`; below the boxes `ไม่เอาสักแบบ — คิดใหม่` + textarea. A 1-option proposal shows `อนุมัติ` / `ขอแก้…` instead of the choice buttons and no redo.
- `ดูตัวอย่าง` opens the option in the existing detail panel machinery (Before | After | Side by side) using `/board/proposals/<id>/preview/<opt>` instead of the card route; heartbeat/release as for cards.
- Sending: `POST /board/proposals/<id>/answer` with JSON; on 204 the section shows `ส่งแล้ว — รอทีมส่งเวอร์ชันใหม่` and its buttons disable until it leaves the list; on error the section shows the server's `error`.
- ⏸: progress cards whose `normalizeItem(title)` equals an open proposal's `normalizeItem(item)` get a `⏸` marker (`.wait`) in the tree; clicking the marker scrolls to the proposal. The page carries its own copy of `normalizeItem` (same rules as Task 1).
- Snapshot: no strip (proposals are not part of an exported board).

- [ ] **Step 1: Write failing tests** (happy-dom, stubbed fetch):
  - `"proposals strip: one section per open proposal with its option boxes"` — texts of titles, ✓/✗ lines; 1-option shows `อนุมัติ`.
  - `"pick sends {kind:'pick', option} with JSON content-type, then shows sent"`.
  - `"redo needs a note; sends {kind:'redo', note}"` — empty textarea → no request.
  - `"view opens the option in the detail panel with base as Before"` — POST to `/board/proposals/q1/preview/b?t=x`.
  - `"⏸ marks the matching progress card"` — card title `"Sign-up page"`, proposal item `"sign-up page (options)"`.
  - `"no strip in a snapshot; a 404 proposals.json hides it"`.
  - `"server error text is shown"` — answer returns 409 `{error:"the coder is not running — open it, then answer"}`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** in `templates/board.html` (keep `h()`-only DOM building; no innerHTML).
- [ ] **Step 4: Run** full suite → PASS.
- [ ] **Step 5: Commit** `feat(board): proposals on the page — option boxes, pick / redo / approve, ⏸ on the item`.

### Task 7: Board page — pointing and pins

**Files:**
- Modify: `templates/board.html`
- Test: `test/board-page.test.ts`

**Interfaces:**
- Consumes: picker messages of Task 5; answer kinds `pick-with-changes` / `changes` (Task 1).
- `เลือก แต่ขอแก้…` / `ขอแก้…`: opens that option in the detail panel (After only), posts `{crewmux:"pick", on:true}` to the After frame's `contentWindow` with the frame's origin; a `ชี้จุด` toggle turns it off/on.
- On `message`: accept only if `event.source` is the After frame's `contentWindow`, `event.origin` equals that frame URL's origin, and `event.data.crewmux === "picked"`. Each pick adds a pin row (`.pin`): `<tag> "<text>"` + note input + remove; at most 8 (the 9th is ignored with a hint).
- One general note textarea; `ส่ง` posts `{ kind: "pick-with-changes", option, note, pins }` (or `{kind:"changes", note, pins}` for a 1-option proposal). Empty pins and empty note → button disabled.
- Pointing is not offered when the frame is the "open in new tab" fallback; then only the note is available.

- [ ] **Step 1: Write failing tests:**
  - `"ask for changes turns picking on in the After frame only"` — the frame's stub `postMessage` received `{crewmux:"pick", on:true}`; Before frame got nothing.
  - `"a picked element becomes a pin; send posts pick-with-changes with pins and note"` — dispatch a `MessageEvent` with `source` = after frame window, matching origin.
  - `"messages from another origin, another source, or without crewmux are ignored"`.
  - `"at most 8 pins"`.
  - `"1-option proposal sends kind changes"`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** full suite → PASS.
- [ ] **Step 5: Commit** `feat(board): point at elements of the live preview and send changes with pins`.

### Task 8: Plan marks, prompts, docs, end-to-end

**Files:**
- Modify: `src/runtime/plan-board.ts` (use `planMark`; the mark becomes a card tag `ให้เลือก` / `ไม่ต้องถาม`, removed from the title)
- Modify: `templates/.crewmux/prompts/planner.md`, `coder.md`, `coordinator.md`, `templates/.crewmux/rules/coordination.md`
- Modify: `docs/agent-guide.md` (ask_user proposals, coder flow), `docs/usage.md` (proposals on the board, plan marks, pointing), `README.md` (one bullet)
- Modify: `src/runtime/harness.ts` (`flagQuestion` also for proposals — unchanged behaviour is fine; the status line wording may say "question(s)")
- Test: `test/plan-board.test.ts`, `test/config.test.ts` (guide finds "proposal"), `test/e2e-tmux.test.ts`

**Interfaces:**
- Consumes: everything above.
- Prompt content (wording is the builder's; these facts must be in them):
  - planner: mark items with a visible choice (look, flow, approach) `(ให้เลือก)`; never mark an item that has `(ไม่ต้องถาม)` / `(no options)`; when the human says in words which items to propose or not, write the mark; keep a list in the plan's notes of marks the human asked for and never change those.
  - coder: for an item marked `(ให้เลือก)`/`(options)`: `base=$(git rev-parse HEAD)`; per option `git worktree add -b option/<slug>/<id> <tmp> $base`, build, commit there, `git worktree remove <tmp>`; never switch your own branch; `ask_user` with `item` (the plan line's text), `base`, `path`, `options`; continue with independent items. On the answer: pick → merge or cherry-pick that option, apply the note and pins (they name the page, element and selector), commit, send a 1-option proposal with the same `base`; redo → new options; approve → item done, `git branch -D option/<slug>/*`.
  - coordinator: an item with an open proposal is `blocked` "⏸ waiting for you"; the picked option and approvals go into `Decisions`.
- e2e (fake CLIs as the existing e2e uses): a coder session calls `ask_user` with one option (commits created in the test repo) → `GET /board/proposals.json` lists it → `POST …/answer {kind:"approve"}` with the board Origin → the coder pane receives `[crewmux] the user answered your proposal` within the e2e wait → the list is empty.

- [ ] **Step 1: Write failing tests:** plan-board `"plan marks become tags and leave the title"` (Thai and English); config `"guide finds the proposal recipe"` (`searchSections(sections, "proposal options")[0].body` contains `ask_user`); the e2e above.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** plan-board change, prompts, docs.
- [ ] **Step 4: Run** full suite → PASS.
- [ ] **Step 5: Commit** `feat: proposals end to end — plan marks, planner/coder/coordinator prompts, docs`.
