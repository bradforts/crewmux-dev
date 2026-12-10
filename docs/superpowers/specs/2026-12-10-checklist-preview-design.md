# Checklist board with live before/after previews — design

Status: draft for approval · 2026-12-10 · builds on the coordinator role (branch `feat/coordinator-role`)

## Intent

The human tried the coordinator on a real project. Its `progress` board came out as columns of
cards (kanban), which did not read as a checklist, and clicking a card showed only text.

What the human wants instead was confirmed step by step against clickable mockups and one live
spike (`.superpowers/brainstorm/…/content/`):

1. **A checklist.** Main topics → subtopics with ☑ / ◐ / ☐. Each main topic shows a done count and
   a progress bar, and folds and unfolds.
2. **Click a subtopic → try the real program, old vs. new.** Tabs **Before | After | Side by side**.
   Each one is the project's real program running at that version, embedded and fully usable.
   The human clicks around both to find out what changed.
3. **What changed is stated plainly.** A "What changed" strip of chips sits above the frames
   (+ new, ~ changed, − removed), written by the agent who did the work.
4. **Real, not simulated (the human chose this — option "ก").** The human accepted that there are
   no coloured outlines on the page: a real app cannot mark its own changes. The chips carry that.
5. **No code diff and no story.** The detail has no diff tab and no "who did what" timeline. Both
   were shown and rejected.
6. **Real data is never touched.** Each version runs against its own throwaway test data, with
   none of the project's secret env files. This is Claude's call, made in the spike and stated to
   the human.

## Goals

- A board layout `checklist` in the existing board page (`templates/board.html`). Columns =
  main topics and cards = subtopics, so no new data hierarchy is needed.
- A per-card `preview` on boards:
  - `changes`: chips;
  - `before` and `after`: git commits;
  - `path`: the page to open.
- A per-project `preview` block in `config.yaml`. It is set once and tells crewmux how to run the
  program in isolation.
- A preview manager in the harness. On demand it checks out a commit into its own worktree, starts
  the program on a free port with isolated data, waits until it answers, and stops it when idle.
- The coordinator uses `layout: "checklist"` for `progress` and `summary` and attaches the
  coder's preview info to cards.
- The coder reports, for each finished plan item:
  - its before/after commits;
  - the path to open;
  - the change chips.

## Non-goals

- Simulated mock pages, screenshots, or pixel diffs.
- Marking changes on the live page.
- Code diffs and timelines in the detail.
- Editing the checklist from the browser. The board stays read-only apart from starting and
  stopping previews.
- Previews for projects with no `preview` block. Their cards show chips plus "live preview not
  configured — see docs".
- Part B (proposing 2–3 options before building). It may later reuse the preview manager.

## Anti-goals

- A preview that reads or writes the project's real data or calls real external services (sheets,
  chat, email, payment). Isolation must be the default, not something each project remembers.
- A preview that can read the board's view token or reach the MCP server with a credential.
- Previews that pile up: dozens of servers left running, or worktrees left on disk.
- A checklist that hides failure: an item without a passing test or approval is not ☑ (the
  coordination rules' "done").

## Approaches considered

- **Mock pages made by the coder, with outlines.** Designed first. The human then chose the real
  program instead (option ก).
- **Real + a mock "what changed" tab (option ข).** Offered and not chosen.
- **Screenshots of the real program.** Real, but not clickable. The human wants to try it.
- **Live before/after builds in iframes (chosen).** It was spiked on TaskManagementSystem
  (commits 94fa36d → 97a9c93) with an in-memory MongoDB and no `.env.local`, and both versions
  ran and framed fine.
  - Cost: per-project setup, process management, and the time to start two servers on first
    click.

## Design

### 1. Project config — `config.yaml` → `preview` (`src/config/schema.ts`)

```yaml
preview:
  command: "node_modules/.bin/tsx server/index.ts"   # run in the version's worktree; REQUIRED to enable previews
  ready: "/"                    # path polled until HTTP < 500 (default "/"), timeout 90 s
  env:                          # the ONLY env the program gets, besides PATH, HOME, PORT
    MONGODB_URI: "mongodb://127.0.0.1:{servicePort}"
    MONGODB_DB: "preview_{sha}"
  share: [node_modules]         # paths symlinked from the project root into each worktree (default [node_modules])
  setup: "npm ci"               # optional, run once per worktree INSTEAD of share (old commits with other deps / a build step), timeout 10 min
  service:                      # optional throwaway backing service, started once per harness run
    command: "node .crewmux/preview-mongo.mjs {servicePort}"
    ready: "tcp"                # wait until {servicePort} accepts connections
  idleMinutes: 10               # stop a preview nobody looked at for this long (default 10)
  maxRunning: 4                 # most programs running at once; oldest idle one is stopped first (default 4)
```

- Placeholders: `{port}` (assigned per version), `{sha}` (12 chars) and `{servicePort}`.
  - There is no `{side}`: one program runs per commit, and the same commit can be one card's "after"
    and another card's "before". *(Claude's call.)*
- **Dependencies (Claude's call):**
  - By default the `share` paths are symlinked from the current checkout. A `before` commit whose
    dependencies differ may fail to start; that failure shows the log.
  - `setup` (e.g. `npm ci`, or a build step) runs once per worktree instead, slower but exact.
- **Isolation by construction.**
  - The child process gets a clean environment: `PATH`, `HOME`, `PORT={port}`, `NODE_ENV=development`
    and `preview.env`.
  - Nothing is inherited from the harness environment. Worktrees don't contain untracked files,
    and tracked `.env` / `.env.*` files at any depth (except names ending in `.example` or
    `.sample`) are deleted from each preview worktree right after `git worktree add`.
  - Not isolated: `HOME` is passed, so credentials found through it (`~/.aws`, gcloud, …) and
    endpoints hardcoded in the code still work. Override `HOME` in `preview.env` if needed. The
    program also binds where it chooses (`app.listen(PORT)` listens on every interface).
  - A project that needs a test database must provide it via `service` or `env`.
  - `crewmux doctor` warns when `preview.env` contains values that look like real hosts or
    credentials (a non-loopback URI, `KEY`/`TOKEN`/`SECRET` names), and when git tracks
    `.env*` files. It warns only; the human decides.
- A template `preview-mongo.mjs` (in-memory MongoDB, as spiked) is **not** shipped. The docs show
  it as an example. *(Claude's call: crewmux stays stack-neutral.)*

### 2. Data — `src/protocol/board.ts`

- `BoardContent.layout?: "columns" | "checklist"`. Default `columns`, so current boards are
  unchanged.
- `BoardCard.preview?`:

```jsonc
{
  "changes": [ { "kind": "new", "text": "Sign-up page" }, { "kind": "removed", "text": "\"Ask an admin\" text" } ], // 1..12, ≤120 chars
  "before": "94fa36d",          // commit-ish; optional (absent = "did not exist before")
  "after":  "97a9c93",          // commit-ish; optional (absent = not built yet)
  "path":   "/register"         // page to open, default "/"
}
```

- `update_board` checks that `before`/`after` resolve to commits in the project repo
  (`git rev-parse --verify <x>^{commit}`). If not, it is a ToolError naming the ref. It stores the
  full sha so a moving branch name can't change a finished item.

### 3. Preview manager — new `src/runtime/previews.ts`, wired in the harness

- Key = full sha. One running program per sha, shared by every card that references it.
- **Start (on request):**
  1. `git -c core.hooksPath=/dev/null worktree add --detach <previews>/<sha12> <sha>` (reused if
     present; no repo hook runs with the harness environment), then delete its tracked `.env*`
     files. `<previews>` is `${XDG_CACHE_HOME:-~/.cache}/crewmux/previews/<project>-<first 12 hex of
     sha256(realpath root)>/`: outside the project, so test runners, tsc, watchers and the IDE
     never pick the worktrees up. Logs, pid files and setup markers live there too.
  2. Symlink the `share` paths from the root.
  3. Start `service` once if configured.
  4. Spawn `command` with the clean env on a free port from `127.0.0.1`.
  5. Poll `ready` until it answers.
  6. Status goes `starting` → `ready` (url) or `failed` (last 40 log lines, kept in
     `<previews>/<sha12>.log`).
- **Stop (Claude's call):**
  - **Idle.** While a card's detail is open in a board tab, the page sends a heartbeat every
    30 s, so a preview is "in use". A preview with no heartbeat for `idleMinutes` is stopped.
    When the page closes a card's detail (another card, or the tab goes away: `pagehide`), it
    sends `DELETE` and the card's previews stop counting as in use. They keep running until idle.
  - **Full.** When starting a preview would exceed `maxRunning`, the least recently viewed
    programs that are not in use are stopped first. If all are in use, the start fails with
    "too many previews open — close a tab or raise preview.maxRunning"; the page tries again at
    its next heartbeat.
  - **On `crewmux down`.** A child is killed by process group: SIGTERM, then SIGKILL after 1 s,
    programs first, then the service. From then on a start fails with "crewmux is stopping".
    Worktrees are removed on `crewmux down` and when their sha is no longer referenced by any
    board.
  - **After a crash.** Each program, setup and service writes `<sha12>.pid` / `service.pid`
    (pid and cwd). At harness start, and on `crewmux down` when no harness answers, the recorded
    groups are killed if `/proc/<pid>/cwd` is still the recorded directory (guards pid reuse);
    the harness then prunes worktrees no board references.
- Events `preview.started`, `preview.stopped` and `preview.failed` (sha, side-agnostic) appear in
  the harness log.

### 4. Board HTTP — `src/bridge/board-http.ts` (bridge gets a `previews` dependency; never imports runtime)

- `POST /board/<name>/preview/<cardId>?t=<viewToken>` starts both versions of that card. It
  returns `{ before: Status, after: Status }`, where
  `Status = { state: "starting" | "ready" | "failed" | "none", url?, log? }`.
  - Only cards on that board, with that board's commits, can be started. The board page can never
    run an arbitrary sha.
- `GET` on the same path returns the status (polled every 1 s while starting) and counts as
  "being looked at" for idle tracking.
- `DELETE` on the same path (204) releases both commits: no longer in use, so they may make room
  for another card. Same token and card checks.
- The program is framed by its own URL. This is a different origin from the board, and the URL
  carries no token, so the program cannot read the board's token or storage.
  - **Separate logins (Claude's call).** Cookies are per host, not per port. So *before* is framed
    as `http://localhost:<port>` and *after* as `http://127.0.0.1:<port>`, and logging into one
    side does not log you into the other.
  - The board page's CSP gets `frame-src http://127.0.0.1:* http://localhost:*`.
  - **Programs that refuse framing (Claude's call).** The manager checks the ready response for
    `X-Frame-Options` / `frame-ancestors`. If framing is refused, the side shows an
    **"open in new tab"** button instead of the frame. There is no header-stripping proxy, because
    it would put the program next to the token.
  - The iframe has no `sandbox`, because it is the user's own program and must work fully
    (logins, storage). *(Claude's call.)*

### 5. Board page — `templates/board.html`

When `layout === "checklist"`:
- **Left: the tree.**
  - Each main topic shows ☑ when all its cards are `done`, else ☐, then `done/total` and a bar.
    It folds and unfolds on click.
  - Each subtopic shows ☑ (`done`), ◐ (`active`), ✕ (`blocked`) or ☐ (`todo`/`info`), then its title.
  - A folded topic with blocked subtopics shows ✕ and their count in its header: folding must not
    hide a failure.
  - Folded state survives the 2.5 s refresh.
- **Right, on click: the detail.**
  - The title and status.
  - The "What changed" chips.
  - The segmented control Before | After | Side by side.
  - The frames. Clicking a card POSTs start and polls. While starting, each frame shows
    "starting the old/new version…". On failure it shows the log tail.
- **Missing versions:**
  - no `before` → "did not exist before";
  - no `after` → "not built yet".
- A card without `preview` shows its `body` as text.
- A project without `config.preview` shows the chips and a one-line hint.
- `kpis`, `banner` and `outOfScope` render as today. `edges` are not drawn in checklist layout.
  `layout: "columns"` keeps the current page unchanged.
- **Export (`crewmux board export`)** cannot run programs. The snapshot shows the tree, the chips,
  the two commit shas and "live preview needs crewmux running".

### 6. Agents — templates and docs

- **One commit per finished plan item (decided by the human, option 1).** `prompts/coder.md`
  adds the rule. Before starting an item, note `HEAD` as `before`. When the item is done and its
  tests pass, commit **only the files of that item** (`git commit -m "…" -- <those paths>`, never
  `git add -A` in shared mode, and not a plain `git commit`, which would also take what other
  agents staged). That commit is `after`. This works in the default `isolation: shared` and in
  worktree mode alike.
  - If another agent committed in between, `before` stays the noted commit. The "before" view
    then also lacks the other agent's work. This is accepted and documented.
- `prompts/coder.md`: when a plan item is done, the report message includes a `preview` block:
  - `before` = the commit your work started from;
  - `after` = your commit;
  - `path` = the page where the change shows;
  - `changes` = 1–12 chips in plain words a user would understand ("Sign-up page", not
    "RegisterPage.tsx").

  For system work with no page, pick the page where the effect is visible.
- `prompts/coordinator.md` and the `### Board recipe: progress`:
  - `layout: "checklist"`;
  - copy the coder's `preview` block onto the item's card;
  - never invent commits or chips.
- `### Board recipe: summary`: also `layout: "checklist"`, with no previews.
- `docs/usage.md`: a "Live before/after previews" section. It covers the `preview` block, the
  isolation rules, and the TaskManagementSystem-style example with an in-memory MongoDB service.

## Code touch list (expected)

| File | Change |
|---|---|
| `src/config/schema.ts` | `preview` block |
| `src/protocol/board.ts` | `layout`, `BoardCard.preview` + limits |
| `src/protocol/events.ts` | `preview.*` events |
| `src/bridge/tools.ts` | `update_board` resolves/validates commits (via an injected resolver) |
| `src/bridge/board-http.ts` | start/status routes, CSP `frame-src` |
| `src/runtime/previews.ts` (new) | worktrees, clean-env spawn, ports, readiness, idle/max stop, cleanup |
| `src/runtime/harness.ts` | wire manager; stop all on `down`; doctor warning |
| `templates/board.html` | checklist layout, detail, frames, status polling |
| `src/runtime/board-export.ts` | checklist snapshot without live frames |
| `templates/.crewmux/prompts/coder.md`, `coordinator.md`, `docs/agent-guide.md`, `docs/usage.md` | as §6 |
| tests | schema; commit validation; previews manager with a fake HTTP program (start, ready, fail+log, idle stop, maxRunning, clean env has no inherited vars, worktree cleanup); HTTP routes (token, card-only, status); board render; e2e: click-equivalent POST starts two fake servers and they answer |

## Left to the builder

- Exact styling, within the mockup's look (`before-after-diff.html` minus outlines).
- The free-port strategy, the process-group kill details, and the poll intervals.
- How doctor detects "looks real" values, as long as it only warns.
