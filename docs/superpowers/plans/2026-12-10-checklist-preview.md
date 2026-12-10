# Checklist Board with Live Before/After Previews — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `checklist` board layout. Clicking a subtopic runs the project's real program at the
item's before and after commits, isolated from real data, and frames both side by side.

**Architecture:**
- A `preview` block in config.yaml says how to run the program.
- A runtime `PreviewManager` owns detached git worktrees and clean-env child processes, keyed by
  commit sha.
- The bridge's board HTTP server gets start/status routes through an injected `PreviewAccess`
  interface. The bridge never imports runtime.
- `templates/board.html` renders the checklist tree and the Before | After | Side by side frames.
- Agents supply the commits through `BoardCard.preview`.

**Tech Stack:** TypeScript ESM, Node ≥22, zod 4, vitest, git worktrees, tmux harness. Adds the
dev-only dependency happy-dom.

**Spec:** `docs/superpowers/specs/2026-12-10-checklist-preview-design.md`. Read it before any task.

## Global Constraints

- Branch `feat/coordinator-role`. Commit locally only. **Never `git push`.**
- Each commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Layer rule (`test/architecture.test.ts`): `src/bridge/**` must not import `src/runtime/**`.
  Runtime may import bridge types.
- Code, comments and docs are written in English.
- Linux/WSL only. Process groups (`detached: true`, `process.kill(-pid)`) and symlinks are fine.
- Run tests in the LF mirror from Git Bash:
  `MSYS_NO_PATHCONV=1 wsl.exe -d Ubuntu -- bash /mnt/c/Users/User/AppData/Local/Temp/claude/s/217753387753/scratchpad/wsl-test.sh <command>`.
  With no command it runs typecheck + the full suite. `<command>` is e.g. `npx vitest run test/preview.test.ts`.
  Do not run tests from `/mnt/d` (CRLF checkout).
- Spec values:
  - ready timeout 90 s;
  - setup timeout 10 min;
  - `idleMinutes` default 10;
  - `maxRunning` default 4;
  - heartbeat every 30 s;
  - status poll every 1 s while starting;
  - log tail is the last 40 lines;
  - `changes` 1..12 items of ≤ 120 chars.
- `before` is framed as `http://localhost:<port><path>` and `after` as
  `http://127.0.0.1:<port><path>`.
- Child env is exactly `PATH`, `HOME`, `PORT`, `NODE_ENV=development` + the expanded
  `preview.env`. Nothing else is inherited.

## Review Focus

1. **A card ref that is not a commit**, such as `--upload-pack=x`, a branch name, or a short sha
   on the HTTP path, must never reach git as an option or a moving ref. The manager accepts only
   a full 40/64-hex sha. *(Task 3 test.)*
2. **A program that exits during or after start** (command not found, crash after ready) → the
   status becomes `failed` with the log tail promptly. It must not wait out 90 s or stay `ready`.
   *(Task 3 test.)*
3. **Two tabs starting the same sha at once** → one worktree and one process. *(Task 3 test.)*
4. **A leftover `.crewmux/state/previews/<sha12>` from a crashed run** → reused, not a
   `git worktree add` failure. *(Task 3 test.)*
5. **A board rewritten while its previews run**, with the card's commits changed or the card
   removed → status/start for an id no longer on the board returns 404. Worktrees of shas no
   board references are pruned. *(Task 5 and Task 6 tests.)*

---

### Task 1: `preview` config block and doctor warning

**Files:**
- Modify: `src/config/schema.ts` (add `PreviewConfig`, `ProjectConfig.preview`, `previewEnvWarnings`)
- Modify: `src/cli.ts` (`doctor()`)
- Modify: `templates/.crewmux/config.yaml` (commented-out example block)
- Test: `test/config.test.ts`

**Interfaces:**
- Produces:
  - `PreviewConfig` (zod) / `type PreviewConfig` with these fields:
    - `command: string` (min 1);
    - `ready: string` (starts with `/`, default `"/"`);
    - `env: Record<string,string>` (keys `^[A-Za-z_][A-Za-z0-9_]*$`, default `{}`);
    - `share: string[]` (relative paths, no `..`, no leading `/`, default `["node_modules"]`);
    - `setup?: string`;
    - `service?: { command: string; ready: "tcp" }` (`ready` defaults to `"tcp"`);
    - `idleMinutes: number` (int ≥ 1, default 10);
    - `maxRunning: number` (int ≥ 2, default 4).
  - `ProjectConfig.preview?: PreviewConfig`.
  - `previewEnvWarnings(env: Record<string,string>): string[]` returns one human-readable line
    per suspicious entry.

- [ ] **Step 1: Write failing tests** in `test/config.test.ts`:
  - `"preview block: defaults"`: parse `{ command: "node server.js" }` →
    `ready "/"`, `env {}`, `share ["node_modules"]`, `idleMinutes 10`, `maxRunning 4`,
    `setup` undefined.
  - `"preview block: rejects share escaping the root and maxRunning < 2"`: `share: ["../x"]`,
    `share: ["/abs"]` and `maxRunning: 1` each fail.
  - `"previewEnvWarnings flags non-loopback hosts and secret-looking names"`:
    - `{ MONGODB_URI: "mongodb://127.0.0.1:{servicePort}", DB: "preview_{sha}" }` → `[]`;
    - `{ MONGODB_URI: "mongodb+srv://prod.example.net/db" }` → length 1, mentions `MONGODB_URI`;
    - `{ API_KEY: "x" }`, `{ LINE_TOKEN: "x" }` and `{ SHEET_SECRET: "x" }` → length 1 each;
    - `localhost` and `[::1]` count as loopback.
- [ ] **Step 2: Run** `… wsl-test.sh npx vitest run test/config.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** in `src/config/schema.ts`.
  - Host detection: find `scheme://host` in a value; anything other than `127.*`, `localhost` or
    `[::1]` warns.
  - Name detection: `/KEY|TOKEN|SECRET|PASSWORD/i`.
- [ ] **Step 4: Wire doctor.**
  - When `cfg.project.preview` is set, print `! preview.env: <line>` for each warning (warn only,
    `ok` unchanged).
  - Otherwise print `✓ preview configured` or nothing when absent.
  - Add a commented example block to `templates/.crewmux/config.yaml`, modelled on spec §1.
- [ ] **Step 5: Run** the config tests again → PASS. Run the full suite → PASS.
- [ ] **Step 6: Commit** `feat(config): preview block for live before/after previews`.

### Task 2: Board `layout` + `BoardCard.preview`, and commit checking in `update_board`

**Files:**
- Modify: `src/protocol/board.ts`
- Modify: `src/bridge/tools.ts` (`BridgeDeps.resolveCommit`, `update_board` becomes async)
- Test: `test/board.test.ts`, `test/bridge.test.ts`

**Interfaces:**
- Produces:
  - `BoardLayout = z.enum(["columns", "checklist"])`, with `BoardContent.layout?: BoardLayout`
    (absent = columns).
  - `PreviewChange = { kind: "new" | "changed" | "removed"; text: string }`, where `text` is
    1–120 chars.
  - `CardPreview` is `{ changes: PreviewChange[]; before?: string; after?: string; path: string }`:
    - `changes`: 1..12 items;
    - `before`/`after`: refs matching `^[A-Za-z0-9][A-Za-z0-9._/~^-]{0,99}$`, so no leading `-`;
    - `path`: starts with `/`, ≤ 300 chars, default `"/"`.
  - `BoardCard.preview?: CardPreview`.
  - `BridgeDeps.resolveCommit?: (ref: string) => Promise<string | undefined>` returns the full
    sha or undefined.
- Consumes: nothing new.

- [ ] **Step 1: Write failing tests.**
  - `board.test.ts` `"checklist layout and card preview"`:
    - a board with `layout: "checklist"` and a card with
      `preview: { changes: [{kind:"new", text:"Sign-up page"}], before: "94fa36d", after: "HEAD~1" }`
      parses, and `path` defaults to `"/"`;
    - `layout: "grid"` fails;
    - 13 changes fails, a 121-char change text fails, `changes: []` fails;
    - `before: "--upload-pack=x"` fails.
  - `bridge.test.ts` `"update_board: preview refs are resolved to full shas; unknown refs are refused"`:
    - with `resolveCommit` mapping `"94fa36d"` → `"94fa36d" + "0".repeat(33)` and others →
      undefined, the stored card has the full sha;
    - `after: "nope"` → ToolError whose message contains `nope`, and nothing is stored;
    - without `resolveCommit`, refs are stored unchanged.
- [ ] **Step 2: Run** both files. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - Add the schemas to `board.ts`.
  - Make `update_board` `async`. Resolve every card's `before`/`after` via `deps.resolveCommit`
    when present, then build the stored board with the shas. Throw
    `ToolError(\`card "<id>": "<ref>" is not a commit in this repository\`)` on the first miss.
  - Check that `mcp-server.ts` awaits tool results already (other tools are async). Adjust it only
    if it does not.
- [ ] **Step 4: Run** the two files, then the full suite → PASS.
- [ ] **Step 5: Commit** `feat(boards): checklist layout and per-card preview commits`.

### Task 3: `PreviewManager` — start one program per sha, isolated

**Files:**
- Create: `src/runtime/previews.ts`
- Modify: `src/bridge/tools.ts` (status types and the `PreviewAccess` interface only)
- Create: `test/fixtures/preview-app.mjs`
- Test: `test/preview.test.ts`

**Interfaces:**
- Produces, in `src/bridge/tools.ts` (types only):
  - `type PreviewState = "starting" | "ready" | "failed"`;
  - `interface PreviewStatus { state: PreviewState; port?: number; log?: string; framable?: boolean }`;
  - `interface PreviewAccess { start(sha: string): PreviewStatus; status(sha: string): PreviewStatus | undefined; touch(sha: string): void }`.
- Produces, in `src/runtime/previews.ts`:
  - `class PreviewManager implements PreviewAccess`;
  - `constructor(opts: PreviewManagerOptions)`;
  - `start(sha)`: idempotent. It throws `Error` when `sha` is not `/^[0-9a-f]{40}([0-9a-f]{24})?$/`.
    It returns the current status and kicks off an async start;
  - `status(sha)`: undefined if never started;
  - `touch(sha)`;
  - `whenSettled(sha): Promise<PreviewStatus>`, a test helper that resolves when the state leaves
    `starting`.
  - `PreviewManagerOptions` = `{ root: string; agentDir: string; config: PreviewConfig; now?: () => number; onEvent?: (e: PreviewEvent) => void }`.
  - `PreviewEvent` is one of:
    - `{ type: "preview.started"; sha: string; port: number }`;
    - `{ type: "preview.stopped"; sha: string; reason: "idle" | "full" | "down" }`;
    - `{ type: "preview.failed"; sha: string; detail: string }`.
- Consumes: `PreviewConfig` (Task 1).

Start sequence (spec §3; the order is fixed):
1. `git worktree add --detach <agentDir>/state/previews/<sha12> <sha>`. If the directory already
   is a worktree at that sha, reuse it.
2. If `setup` is set, run it there via `sh -c` with the clean env (no `PORT`), timeout 10 min.
   Otherwise symlink each `share` path from `root`, skipping missing ones.
3. If `service` is set, start it once per manager on a free port, ready when TCP accepts, within
   90 s.
4. Spawn `sh -c <command>` with `detached: true`, cwd the worktree, and the clean env.
   Placeholders `{port}`, `{sha}` (12 chars) and `{servicePort}` are expanded in `command` and
   `env`; unknown `{x}` stays literal. Stdout and stderr go to
   `<agentDir>/state/previews/<sha12>.log`.
5. Poll `GET http://127.0.0.1:<port><ready>` until the status is < 500.
   - `ready` → `framable` is false when the response has `X-Frame-Options` or a CSP
     `frame-ancestors` other than `*`.
   - The process exiting at any point, or the 90 s timeout → `failed` with the last 40 log lines.
   - Exit after ready → `failed` as well.

- [ ] **Step 1: Write the fixture** `test/fixtures/preview-app.mjs`, a tiny `node:http` server on
  `process.env.PORT`:
  - `GET /` → 200 `"app <SHA marker file contents>"`, read from `marker.txt` in cwd;
  - `GET /env` → JSON of `process.env`;
  - argv flag `--xfo` adds `X-Frame-Options: DENY`;
  - argv `--exit-after-ms=N` exits N ms after listening;
  - argv `--never-listen` just sleeps.
- [ ] **Step 2: Write failing tests** in `test/preview.test.ts`. Use a temp git repo with two
  commits whose `marker.txt` differ, and `command: "node <abs fixture path> <flags>"`.
  - `"starts the program at the given commit on its own port, in a detached worktree"`: two
    shas → both `ready`, different ports, and `GET /` shows each commit's marker. The worktree
    path is under `.crewmux/state/previews/`. `git -C root status --porcelain` is unchanged.
  - `"child env is clean: only PATH, HOME, PORT, NODE_ENV and preview.env"`: set
    `process.env.CREWMUX_TEST_SECRET = "leak"` before starting. `/env` keys ⊆
    `{PATH, HOME, PORT, NODE_ENV, PWD, SHLVL, _, MY_DB}` (the last three are set by `sh`), and
    `MY_DB === "preview_<sha12>"` from `env: { MY_DB: "preview_{sha}" }`.
  - `"rejects anything but a full hex sha"` (Review Focus 1): `start("--upload-pack=x")`,
    `start("HEAD")` and `start("94fa36d")` throw. No git command runs.
  - `"a program that dies fails fast with its log"` (Review Focus 2):
    - command `nonexistent-bin-xyz` → `failed` within 5 s, `log` mentions `not found`;
    - `--exit-after-ms=300` → first `ready`, then `failed` within 2 s.
  - `"same sha started twice at once → one process"` (Review Focus 3): two `start()` calls in the
    same tick; both settle `ready` with the same port. Exactly one `preview.started` event.
  - `"reuses a leftover worktree"` (Review Focus 4): create the worktree dir with
    `git worktree add --detach` beforehand → start succeeds.
  - `"framable is false when the app sends X-Frame-Options"`: `--xfo` → `ready`, `framable: false`.
  - `"setup runs instead of share; share symlinks otherwise"`:
    - `setup: "echo ok > setup.txt"` → `setup.txt` exists and `node_modules` is not linked;
    - without setup, a `node_modules` dir in root is a symlink in the worktree.
  - Every test stops its processes in `afterEach`. Until Task 4 exists, use a test-local cleanup
    that kills by port or pid, read from `status()` and the manager's internal list.
- [ ] **Step 3: Run** `… npx vitest run test/preview.test.ts` → FAIL.
- [ ] **Step 4: Implement** `src/runtime/previews.ts`. The free-port strategy and the poll
  interval (≤ 250 ms) are the builder's choice. Kill with `process.kill(-pid, "SIGTERM")`, then
  SIGKILL after 3 s.
- [ ] **Step 5: Run** the preview tests, then the full suite → PASS.
- [ ] **Step 6: Commit** `feat(runtime): preview manager runs a commit in an isolated worktree`.

### Task 4: `PreviewManager` — idle, full, stop all, prune

**Files:**
- Modify: `src/runtime/previews.ts`
- Test: `test/preview.test.ts`

**Interfaces:**
- Produces, on `PreviewManager`:
  - `sweep(): Promise<void>` stops every program with no `touch`/`start` for
    `idleMinutes * 60_000` ms (reason `idle`);
  - `prune(referenced: Set<string>): Promise<void>` stops and removes the worktree and log of every
    sha not in `referenced`;
  - `stopAll(): Promise<void>` stops all programs (reason `down`) and the service, removes every
    preview worktree, then runs `git worktree prune`.
- Rules:
  - A sha is "in use" when touched within the last `IN_USE_MS = 90_000` ms (three heartbeats).
  - When starting would exceed `maxRunning` running programs, stop the least recently touched ones
    that are not in use (reason `full`).
  - If every running program is in use, the new start goes straight to `failed` with
    `log: "too many previews open — close a tab or raise preview.maxRunning"`.

- [ ] **Step 1: Write failing tests**, using an injected `now`:
  - `"sweep stops previews nobody looked at for idleMinutes; a heartbeat keeps one alive"`:
    - start A and B and advance 9 min;
    - `touch(A)` and advance 2 min more;
    - `sweep()` → B stopped (`preview.stopped` reason `idle`, its port refuses connections), A
      still `ready`.
  - `"maxRunning: least recently viewed idle program makes room; all in use → failed"`:
    - with `maxRunning: 2`, start A and B, advance 2 min, touch B, start C → A stopped with
      reason `full`, C `ready`;
    - then touch B and C, start D → D `failed`, log contains `too many previews open`.
  - `"stopAll stops everything and removes the worktrees"`: after `stopAll()`, no listener
    answers, `.crewmux/state/previews/` has no worktree dirs, and `git worktree list` shows only
    root.
  - `"prune removes previews of shas no board references"` (Review Focus 5, manager half):
    start A and B, `prune(new Set([A]))` → B's worktree dir is gone and B is stopped; A is still
    running.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Replace the test-local cleanup from Task 3 with `stopAll()` in
  `afterEach`.
- [ ] **Step 4: Run** the preview tests, then the full suite → PASS.
- [ ] **Step 5: Commit** `feat(runtime): previews stop when idle, make room, and clean up`.

### Task 5: Board HTTP — preview start/status routes, framing CSP

**Files:**
- Modify: `src/bridge/tools.ts` (`BoardAccess.previews?: PreviewAccess`)
- Modify: `src/bridge/board-http.ts`
- Test: `test/bridge.test.ts` (in `describe("board pages over HTTP")`)

**Interfaces:**
- Consumes: `PreviewAccess` and `PreviewStatus` (Task 3), `CardPreview` (Task 2).
- Produces the HTTP contract for Task 7. Route `/board/<name>/preview/<cardId>?t=<token>`:
  - `POST` = start both sides;
  - `GET` = status, which also `touch`es both shas;
  - Response JSON: `{ before: SideStatus, after: SideStatus }`, where
    `SideStatus = { state: "none" | "starting" | "ready" | "failed"; url?: string; log?: string; framable?: boolean }`.
    `none` = the card has no ref for that side, or GET before any start.
  - `url`:
    - `before` → `http://localhost:<port><path>`;
    - `after` → `http://127.0.0.1:<port><path>`.
  - Errors:
    - 401 bad token;
    - 404 `{error}` when the board or card is unknown, or the card has no `preview`;
    - 404 `{ error: "live preview not configured — add a preview block to .crewmux/config.yaml (docs/usage.md)" }`
      when `previews` is absent;
    - 405 for other methods.
  - A side whose `start()` throws (not a full sha) → `{ state: "failed", log: <message> }`.
- Board page CSP adds `frame-src http://127.0.0.1:* http://localhost:*`. Every other header
  stays.

- [ ] **Step 1: Write failing tests**, with a fake `PreviewAccess` recording calls:
  - `"preview: POST starts both commits of that card, GET reports and touches"`: sides map to the
    correct shas and hosts, `url` ends with the card's `path`, and GET calls `touch` twice.
  - `"preview: only cards on that board; unknown card or board → 404; card removed after a rewrite → 404"`
    (Review Focus 5, HTTP half).
  - `"preview: not configured → 404 with the docs hint; wrong token → 401; PUT → 405"`.
  - `"board page CSP allows framing loopback programs only"`: the CSP contains exactly
    `frame-src http://127.0.0.1:* http://localhost:*` and still `default-src 'none'`. The other
    board routes still answer 405 to POST.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Match the preview path before the existing board regex. Reuse
  `tokenMatches` and the common headers. Keep `x-frame-options: DENY` on board responses.
- [ ] **Step 4: Run** the bridge tests, `test/architecture.test.ts`, then the full suite → PASS.
- [ ] **Step 5: Commit** `feat(bridge): board routes to start and watch live previews`.

### Task 6: Harness wiring — events, sweep, prune, stop on down

**Files:**
- Modify: `src/protocol/events.ts`, `src/runtime/harness.ts`
- Test: `test/preview.test.ts`, `test/bridge.test.ts`, or a new `describe` in an existing harness
  test file. Pick whichever already constructs a `Harness` without tmux; if none does, test the
  pure parts named below.

**Interfaces:**
- Consumes: `PreviewManager` (Tasks 3–4), `BridgeDeps.resolveCommit` (Task 2),
  `BoardAccess.previews` (Task 5).
- Produces:
  - harness events `preview.started {sha, port}`, `preview.stopped {sha, reason}` and
    `preview.failed {sha, detail}`, each with `describe()` lines;
  - `referencedShas(boards: Board[]): Set<string>`, exported from `src/runtime/previews.ts` (pure).

- [ ] **Step 1: Write failing tests.**
  - `"referencedShas collects before/after of every card on every board"`: two boards, one card
    without preview, one with only `after` → exact set.
  - `"describe prints preview events"`: one line each, containing the sha's first 12 chars.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
  - When `config.project.preview` is set, the harness creates a `PreviewManager` with
    `onEvent → bus.publish({... runId})` and passes it as `boardAccess().previews`.
  - `resolveCommit` = `git rev-parse --verify --quiet <ref>^{commit}` in `config.root`;
    undefined on a non-zero exit.
  - Start a 30 s `sweep()` interval.
  - On `board.updated`, call `prune(referencedShas(all boards))`.
  - `stop()` awaits `stopAll()` before closing the MCP server.
- [ ] **Step 4: Run** the full suite → PASS, typecheck clean.
- [ ] **Step 5: Commit** `feat(runtime): wire live previews into the harness`.

### Task 7: Board page — checklist tree, detail, live frames, export

**Files:**
- Modify: `templates/board.html`
- Modify: `package.json` / lockfile (devDependency `happy-dom`)
- Create: `test/board-page.test.ts`

**Interfaces:**
- Consumes: the board JSON (Task 2 fields) and the HTTP contract from Task 5.
- Produces the UI from spec §5. It must match `before-after-diff.html` in
  `.superpowers/brainstorm/2012-1796871253/content/`, minus the outlines and marker toggle:
  - **Tree on the left:**
    - main topic = column: ☑ when every card is `done`, else ☐; `done/total`; a bar; folds
      and unfolds;
    - subtopic glyphs ☑ done, ◐ active, ✕ blocked, ☐ todo/info;
    - fold state survives the 2.5 s refresh.
  - **Detail on the right:**
    - title, status pill;
    - "What changed" chips: `+` green new, `~` amber changed, `−` red removed;
    - segmented Before | After | Side by side.
  - **Frames:**
    - on selecting a card with `preview`, POST start, then GET every 1 s while any side is
      `starting`, and every 30 s while the detail stays open (heartbeat);
    - `ready` + `framable` → `<iframe src=url>`;
    - `ready` + not framable → an "open in new tab" link (`target=_blank`, `rel=noopener noreferrer`);
    - `starting` → "starting the old version…" / "starting the new version…";
    - `failed` → the log in a `<pre>`;
    - `none` → "did not exist before" (before) or "not built yet" (after);
    - 404 from the preview route → the chips plus the error text as the hint.
  - A card without `preview` shows `body` as text.
  - `edges` are not drawn in checklist layout. `columns` layout is unchanged.
  - **Snapshot (export) mode:** no fetches. Show the chips, both short shas and
    `live preview needs crewmux running`.
  - All board text via `textContent`, as today.

- [ ] **Step 1: Add happy-dom** as a devDependency (`npx -y pnpm@11.0.9 add -D happy-dom` inside
  the WSL mirror, then copy `package.json` and `pnpm-lock.yaml` back to the Windows checkout).
  Note the version installed.
- [ ] **Step 2: Write failing tests** in `test/board-page.test.ts`. Load
  `snapshotHtml(template, board, now)` into a happy-dom `Window` with JavaScript evaluation
  enabled, then wait for the script.
  - `"checklist: topics with done/total, subtopic glyphs, folding"`: a 2-column checklist board
    (3 cards: done/active/todo) → texts `1/2`, `☑`, `◐`, `☐`. Clicking a topic header hides its
    subtopics.
  - `"checklist detail: chips and the snapshot notice, no frames"`: click a subtopic with
    preview → three chips with their `+`/`~`/`−` prefixes, text
    `live preview needs crewmux running`, and no `iframe`.
  - `"card text is never parsed as HTML"`: a card title `<img src=x onerror=alert(1)>` → no `img`
    element in the tree.
  - `"columns layout still renders columns"`: an existing-style board → `.col` sections present,
    no tree.
  - `"live mode: frames by side host, new-tab fallback, failed log"`: load the page (not a
    snapshot) with `location` `/board/progress?t=x` and a stubbed `fetch`:
    - board JSON;
    - POST → before `ready` framable at `http://localhost:5001/register`;
    - after `ready` not framable.
    - Expect an `iframe[src="http://localhost:5001/register"]` in Before and an `a[target=_blank]`
      in After. Expect a GET heartbeat after the advanced timers.
- [ ] **Step 3: Run** `… npx vitest run test/board-page.test.ts` → FAIL.
- [ ] **Step 4: Implement** in `templates/board.html`. Keep one file with no external loads.
- [ ] **Step 5: Run** the test file and `test/board.test.ts` (snapshot marker tests), then the
  full suite → PASS.
- [ ] **Step 6: Manual check (controller).** Write a checklist board JSON with previews to a temp
  file and run `snapshotHtml` on it. Copy the result into the visual companion screen dir
  (`D:\GitHubwork\crewmux\crewmux\.superpowers\brainstorm\2012-1796871253\content\`), then ask the
  human to look.
- [ ] **Step 7: Commit** `feat(board): checklist layout with live before/after frames`.

### Task 8: Agents and docs

**Files:**
- Modify: `templates/.crewmux/prompts/coder.md`, `templates/.crewmux/prompts/coordinator.md`,
  `templates/.crewmux/rules/coordination.md` (only where it describes the progress board),
  `docs/agent-guide.md`, `docs/usage.md`, `README.md` (one line in the boards feature list)
- Test: `test/bridge.test.ts` (guide search)

**Interfaces:**
- Consumes: the field names `layout`, `preview.changes/before/after/path` (Task 2) and the config
  block (Task 1).

Content (spec §6):
- **`coder.md`:** a "One commit per plan item" section.
  - Note `git rev-parse HEAD` as `before` when starting an item.
  - When the item is done and its tests pass, `git add <only that item's paths>` (never
    `git add -A` with `isolation: shared`) and commit. That commit is `after`.
  - The report message includes a `preview` block (`before`, `after`, `path`, `changes`), with
    changes in words a user would understand. For system work, the `path` is the page where the
    effect shows.
- **`coordinator.md` and `### Board recipe: progress`:**
  - `layout: "checklist"`, one column per main topic and one card per subtopic;
  - copy the coder's `preview` block onto the card verbatim;
  - never invent commits or changes.
- **`### Board recipe: summary`:** `layout: "checklist"`, no previews.
- **`agent-guide.md`:** document `layout` and `preview` in the board field reference.
- **`usage.md`:** a "Live before/after previews" section.
  - The `preview` block with every field and default.
  - The isolation rules: clean env, no `.env*`, the doctor warning.
  - The TaskManagementSystem-style example: an in-memory MongoDB `service` script shown inline
    (`mongodb-memory-server`), `MONGODB_DB: "preview_{sha}"`.
  - Limits: first-click start time, deps of old commits and `setup`, apps that refuse framing,
    and another agent's commit landing in between.

- [ ] **Step 1: Write failing test** `"guide: finds the preview recipe and the checklist layout"`:
  - `guide({topic: "preview"})` returns a section whose text contains `"before"`, `"after"` and
    `"layout"`;
  - `guide({topic: "board progress"})` text contains `checklist`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Write the prompts and docs.**
- [ ] **Step 4: Run** the full suite → PASS.
- [ ] **Step 5: Commit** `docs: checklist boards, per-item commits and live previews`.
