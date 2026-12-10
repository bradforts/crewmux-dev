# Proposals polish Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rounds and "what changed" on revised proposals, an answered history, three board UI fixes, numbered pins drawn on the live page, and a built-in `crewmux demo`.

**Architecture:** Structured answers ride on the answer envelope; the runtime derives round / previous / answered from the in-memory proposal log; the board page renders them; picker.js draws badges on postMessage; the demo is a CLI command that builds a throw-away project and runs a bundled stand-in coder.

**Tech Stack:** TypeScript ESM, Node ≥22, zod 4, vitest, happy-dom, tmux.

**Spec:** docs/superpowers/specs/2026-12-10-proposals-polish-design.md

## Global Constraints

- Layer rule: `src/bridge` never imports `src/runtime`.
- templates/board.html: no innerHTML; build DOM with `h()`; agent and picker text is untrusted.
- Board/picker messages: the page accepts only `event.source` = After frame and `event.origin` = its origin; posts with an explicit target origin, never `"*"`.
- Repo docs in English; UI strings in Thai exactly as the spec gives them.
- Tests run in WSL: `MSYS_NO_PATHCONV=1 wsl.exe -d Ubuntu -- bash /mnt/c/Users/User/AppData/Local/Temp/claude/s/217753387753/scratchpad/wsl-test.sh [cmd]` (no cmd = typecheck + full suite). A tmux "watch" e2e test is known flaky; rerun once.
- Commit locally only, never push; every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; never add `.superpowers/`.

## Review Focus

- A revised proposal whose previous answer was "pick-with-changes" on a multi-option proposal: `previous` must still carry the pins.
- `answered` must not grow unbounded in the payload (5) nor include proposals superseded without an answer.
- Hiding options is per browser and per proposal id: a new round (new id) shows all boxes again.
- Badges for a selector that no longer matches (page navigated) must disappear, not stick at 0,0.
- `crewmux demo` run twice: the second run replaces the first cleanly (stops the old harness first).

---

### Task 1: Structured answers, changes, rounds, answered history

**Files:** `src/protocol/messages.ts`, `src/protocol/proposals.ts`, `src/bridge/tools.ts` (ask_user input + description, `ProposalView`, new `AnsweredView`, `ProposalAccess.answered()`), `src/runtime/proposals.ts`, `src/bridge/board-http.ts` (proposals.json body; option preview lookup over open + answered), `templates/.crewmux/prompts/coder.md`, `docs/agent-guide.md`; tests in `test/proposals.test.ts`, `test/bridge.test.ts`.

**Interfaces (produced):**
- `AgentEnvelope.answer?: ProposalAnswer`; `Proposal.changes?: string[]` (max 5 × 200).
- `ProposalView` += `round: number`, `changes?: string[]`, `previous?: { kind; option?; note?; pins? }`.
- `AnsweredView = { id, from, item?, question, path, base, answeredTs, answer: { kind, option? }, chosen?: { id, title, commit } }`.
- `ProposalAccess.answered(): AnsweredView[]` (5, newest first); `ProposalBook` implements it; `answer()` publishes `envelope.answer`.
- `GET /board/proposals.json` → `{ proposals, answered }`.

- [ ] Tests first: round 1 then 2 for the same item; `previous` carries kind/option/note/pins of the last answer to that item; `changes` passes through ask_user → view; `answered` has at most 5, newest first, excludes superseded-unanswered, `chosen` for pick (picked option) and approve (single option), none for redo/changes; answer envelope carries `answer`; proposals.json has both lists; option preview of an answered proposal works, of an unknown id 404.
- [ ] Run → fail. Implement. Run full suite → pass. Commit `feat(proposals): rounds, what changed, answered history`.

### Task 2: Board UI — round header, hide one option, warning placement, answered lines

**Files:** `templates/board.html`, `test/board-page.test.ts`.

- [ ] Tests: header shows `รอบที่ 2` only when round > 1, the previous note and pins under "คุณขอไว้รอบก่อน", changes under "ที่แก้ไป"; "ไม่เอาแบบนี้" hides a box, persists across reload for the same proposal id (localStorage), "แสดงแบบที่ซ่อน (1)" restores, the last visible box has no hide button, nothing is POSTed; empty redo shows the warning only under the redo textarea (pstate and pin box unchanged); answered lines render with the spec's prefixes, older than 24 h hidden, clicking one with `chosen` opens the preview read-only (no pin box, no answer buttons) using the option preview route.
- [ ] Run → fail. Implement. Run → pass. Commit `feat(board): rounds, hide one option, answered history`.

### Task 3: Numbered pins drawn on the live page

**Files:** `templates/picker.js`, `templates/board.html`, `test/board-page.test.ts`, `test/preview-proxy.test.ts` (or a new `test/picker.test.ts` running picker.js in happy-dom).

- [ ] Tests: board posts `{crewmux:"pins", pins:[{n,selector}]}` to the After frame (explicit origin) after a pick, after removing a pin, and on frame load; hovering a pin row posts `{crewmux:"flash", n}`; picker.js (in happy-dom, parent = a stub) draws one badge per matching selector with the number as text, removes badges dropped from the list and for selectors that no longer match, badges have `pointer-events:none`; it ignores these messages from a non-parent source.
- [ ] Run → fail. Implement. Run → pass. Commit `feat(picker): numbered pins on the page; hover a pin row to flash its element`.

### Task 4: `crewmux demo`

**Files:** `src/cli.ts` (command + help), `src/runtime/demo.ts` (new: build the demo project), `templates/demo/` (web app, option variants, `demo-coder.mjs`, plan.md, roles/config), `docs/usage.md`, `README.md`; tests `test/demo.test.ts` (+ e2e only if cheap).

- [ ] Tests: `buildDemo(dir)` creates a git repo with `main`, `option/signup/a`, `option/signup/b`, `.crewmux/` (config with preview, roles with one `coder` on the bundled stand-in, policy), `plan.md` with the `(ให้เลือก)` item; running it twice recreates it; the stand-in, driven over a fake MCP endpoint or through the real harness in an e2e, proposes 2 options at start, re-proposes the picked one alone, on changes commits a notice listing the pin notes and re-proposes with `changes`, on approve deletes `option/*`.
- [ ] Run → fail. Implement (`crewmux demo` = build, `up` there, open the board; `crewmux demo stop` = `down` there; stop an old demo before rebuilding). Run full suite → pass. Commit `feat(cli): crewmux demo — a throw-away project to try proposals`.
