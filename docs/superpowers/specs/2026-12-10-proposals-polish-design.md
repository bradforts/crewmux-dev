# Proposals polish: rounds, answered history, UI fixes, built-in demo — design

Status: approved 2026-12-10 ("what changed + round 2" and the pending UI fixes; the built-in demo was dropped).
Builds on `2026-12-10-propose-options-design.md`.

## Why

Trying the feature on a real project showed:
- after "ขอแก้", the new version comes back looking the same as the old one: nothing says it is round 2, what the human asked for, or what the coder changed;
- after approving, the box vanishes with no trace;
- there is no way to drop one option ("ไม่เอาแบบนี้"), only "none of these";
- the empty-redo warning shows in two places (under the strip and under the pin box);
- a pin is only a row in a list: nothing on the page marks where pin ② is;
- showing the feature needs a hand-built demo project and a scripted stand-in coder.

## Decisions

1. **Structured answers.** The answer message carries the structured answer next to its text: `AgentEnvelope.answer?: ProposalAnswer` (set by ProposalBook). Text delivery is unchanged.
2. **What changed.** `ask_user` takes optional `changes: string[]` (≤ 5 items, ≤ 200 chars each), stored in `proposal.changes`. The coder prompt says: when sending a revised version, list what you changed (one line per pin/note).
3. **Rounds.** `ProposalView` gains `round` (1 + the number of earlier proposals from the same role for the same normalised item, any state) and `previous?` = the human's last answer to that item before this proposal (`{kind, option?, note?, pins?}`, from `envelope.answer`). Item-less proposals: round 1, no previous.
4. **Answered history.** `GET /board/proposals.json` returns `{proposals, answered}`; `answered` = the 5 most recently answered proposals, newest first: `{id, from, item?, question, path, base, answeredTs, answer: {kind, option?}, chosen?: {id, title, commit}}` (`chosen` = the picked option, or the single option when approved). Option previews (`/board/proposals/<id>/preview/<opt>`) also work for these 5 so "ดูอีกครั้ง" shows the chosen version.
5. **Board UI.**
   - Open proposal header shows `รอบที่ N` when N > 1; under it "คุณขอไว้รอบก่อน" with the previous note and numbered pins (text only), and "ที่แก้ไป" with `changes`.
   - Each box of a multi-option proposal has "ไม่เอาแบบนี้" (small, left): hides that box for this browser (localStorage key `crewmux.hidden.<proposalId>`), with "แสดงแบบที่ซ่อน (n)" to bring them back. Nothing is sent. The last visible box cannot be hidden.
   - The empty-redo warning shows only under the redo textarea (its own element), never in the proposal state line or the pin box.
   - Answered proposals show below the open ones as one line each: "✓ อนุมัติแล้ว — <title>", "✓ เลือก <title>", "✎ ขอแก้ — <title>", "↻ ขอแบบใหม่"; clicking a line with `chosen` opens its preview (read-only: no pin box, no answer buttons). Lines older than 24 h are not shown.
6. **Pins on the page.** The board posts `{crewmux:"pins", pins:[{n, selector}]}` to the After frame whenever pins change or the frame loads; picker.js draws a numbered badge (same red as the list) at each element's top-left corner, re-placed on scroll/resize, and removes badges not in the latest list. Hovering a pin row posts `{crewmux:"flash", n}`: the element is outlined for 1.5 s and scrolled into view. Badges never take clicks (`pointer-events: none`).
7. **Built-in demo — dropped (user, 2026-12-10).** Not built. Was: `crewmux demo` builds a throw-away project at `$XDG_CACHE_HOME/crewmux/demo` (default `~/.cache/crewmux/demo`; recreated each time), with a tiny Node web page (sign-up form), a `plan.md` whose item carries `(ให้เลือก)`, two option branches, `preview` configured, and one role `coder` run by a bundled stand-in (`templates/demo/demo-coder.mjs`, no AI, no tokens). It starts the harness like `crewmux up` and opens the board. `crewmux demo stop` runs `down` there. The stand-in: proposes 2 options at start; on pick → re-proposes the picked one alone (changes: "เลือกแบบ X"); on changes / pick-with-changes → commits a visible yellow notice on the page listing each pin's note ("แก้ตามหมุด ①: …") and re-proposes it alone with `changes` naming each pin; on redo → two new options (other colours) with changes "แบบใหม่ตามที่ขอ: <note>"; on approve → deletes `option/*` branches and says done. It never touches a real project.

## Non-goals
No server-side dismiss of single options; no proposals in snapshots; no AI in the demo.

## Builder's calls
Badge styling, exact Thai copy beyond the strings above, demo page look.
