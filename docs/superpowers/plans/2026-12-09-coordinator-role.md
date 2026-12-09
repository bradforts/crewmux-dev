# Coordinator Role Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `coordinator` role that the harness wakes in rounds. Each round it reads the whole team's messages through a new `read_messages` MCP tool and keeps two boards up to date: `summary` (topics → subtopics) and `progress` (checklist against `plan.md`).

**Architecture:** `roles.yaml` gets an opt-in `watch` block. A pure `WatchScheduler` (runtime) decides when to wake. A `MessageFeed` (runtime) keeps this run's messages in memory, plus one read cursor per role. The bridge exposes the feed as `read_messages` through a narrow `MessageAccess` dependency, so the bridge never owns state. The harness wires bus → feed + scheduler and types the wake line through the existing per-pane delivery queue.

**Tech Stack:** TypeScript (ESM, Node ≥ 22), zod 4, vitest, `@modelcontextprotocol/sdk`, tmux.

**Spec:** `docs/superpowers/specs/2026-12-09-coordinator-role-design.md`. Read it before starting.

## Global Constraints

- Work on the local branch `feat/coordinator-role`. **Never `git push`**: commit locally only.
- Layer rules in `test/architecture.test.ts`: `bridge` must not import `runtime`. New runtime files may import protocol/config/core/bridge.
- Defaults: `watch.messages` = 5, `watch.minutes` = 10, `watch.quietMinutes` = 30 (all integers ≥ 1). Retry after 30 min with no read. Tick every 30 s.
- `read_messages`: `limit` default 100, max 200. `content` is clipped to 4000 chars followed by the marker `…[clipped]`. Current run only. The caller's own messages are excluded.
- A role with `watch` always runs in the project root, even with `isolation: worktree`.
- The coordinator never edits `plan.md`. Its boards are named `summary` (kind `custom`) and `progress` (kind `plan`).
- After every task, `pnpm typecheck && pnpm test` passes. The e2e suite is skipped where tmux is missing (Windows), so run it in WSL/Linux before Task 5 is marked done.

## Review Focus

1. **Coordinator closed and reopened in the same run.** Its cursor survives: it gets only unread messages, not a replay. Test in Task 3.
2. **Burst of 250 messages.** Paging gives 100 + 100 + 50 with `more` true/true/false, and nothing is lost or duplicated. Test in Task 3.
3. **`roles.yaml` re-read while running (`crewmux open` with reload).** A role keeps its counters when its `watch` is unchanged. A role whose `watch` was removed stops waking, and the tool refuses it. Tests in Tasks 2 and 5.
4. **The coordinator's own `send_message`/`ask_user`.** These never count toward its wake and never re-arm the quiet wake, so it cannot wake itself. Test in Task 2.
5. **The coordinator is not running when thresholds are met.** It is not woken while stopped, and is woken on the first tick after it starts. Test in Task 2.

---

### Task 1: `watch` in roles.yaml

**Files:**
- Modify: `src/config/schema.ts:99-106` (`RoleBinding`)
- Test: `test/config.test.ts`

**Interfaces:**
- Produces: `export const WatchConfig` (zod) and `export type WatchConfig = { messages: number; minutes: number; quietMinutes: number }`. `RoleBinding.watch?: WatchConfig`.

- [ ] **Step 1: Write the failing tests** in `test/config.test.ts`. Use a new `describe("roles.yaml watch")` that writes a roles.yaml into a `scaffold()` copy:

```ts
it("watch: {} gets defaults 5 / 10 / 30", () => {
  // roles.yaml: coordinator: { agent: claude, watch: {} }
  expect(cfg.roles.coordinator!.watch).toEqual({ messages: 5, minutes: 10, quietMinutes: 30 });
});
it("no watch → undefined", () => { expect(cfg.roles.planner!.watch).toBeUndefined(); });
it("rejects watch.messages: 0 and minutes: 1.5", () => {
  expect(() => loadConfig(root)).toThrow(/messages/);   // messages: 0
  expect(() => loadConfig(root2)).toThrow(/minutes/);   // minutes: 1.5
});
```

- [ ] **Step 2: Run** `pnpm vitest run test/config.test.ts`. Expected: the 3 new tests FAIL.
- [ ] **Step 3: Implement** `WatchConfig = z.object({ messages: z.number().int().min(1).default(5), minutes: z.number().int().min(1).default(10), quietMinutes: z.number().int().min(1).default(30) })` and `watch: WatchConfig.optional()` on `RoleBinding`, with a one-line comment in the file's style.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm vitest run test/config.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(config): watch block on roles`.

---

### Task 2: Wake scheduler (pure) + `watch.wake` event

**Files:**
- Create: `src/runtime/watch.ts`
- Modify: `src/protocol/events.ts` (union), `src/runtime/harness.ts` `describe()` (one case)
- Test: `test/watch.test.ts`

**Interfaces:**
- Consumes: `WatchConfig` (Task 1).
- Produces:

```ts
export type WakeReason = "messages" | "minutes" | "quiet" | "retry";
export interface Wake { role: string; reason: WakeReason; pending: number }
export const RETRY_AFTER_MS = 30 * 60_000;
export class WatchScheduler {
  setWatchers(watchers: Record<string, WatchConfig>): void; // keeps state of roles still present with an equal config
  isWatcher(role: string): boolean;
  onMessage(from: string, at: number): void;                // every message event
  onRead(role: string, remaining: number, oldestRemainingAt: number | undefined): void;
  due(now: number, isRunning: (role: string) => boolean): Wake[]; // returns AND records the wakes
}
export function wakeLine(w: Wake, cfg: WatchConfig): string;
export function launchCwd(root: string, isolation: "shared" | "worktree", binding: { watch?: unknown }): "root" | "worktree";
```

- Event: `z.object({ ...base, type: z.literal("watch.wake"), role: z.string(), reason: z.enum(["messages","minutes","quiet","retry"]), pending: z.number() })`. `describe()` → `` `${t}  ${role} woken (${reason}, ${pending} new)` ``.

State per watcher: `pending`, `oldestPendingAt?`, `lastOtherMessageAt?`, `quietArmed`, `awaitingReadSince?`. Rules, in the order `due` checks them for each watcher that `isRunning`:
1. `awaitingReadSince` set and `now - awaitingReadSince < RETRY_AFTER_MS` → no wake. Set and ≥ RETRY_AFTER_MS → wake `retry`.
2. `pending >= messages` → `messages`.
3. `pending >= 1 && now - oldestPendingAt >= minutes*60_000` → `minutes`.
4. `quietArmed && now - lastOtherMessageAt >= quietMinutes*60_000` → `quiet`, and set `quietArmed = false`.
A wake sets `awaitingReadSince = now`. `onMessage` ignores the watcher's own messages. Otherwise it does `pending++`, sets `oldestPendingAt ??= at`, `lastOtherMessageAt = at`, `quietArmed = true`. `onRead` clears `awaitingReadSince` and sets `pending = remaining`, `oldestPendingAt = oldestRemainingAt`.

Wake lines (exact):
- messages/minutes/retry: `` `[crewmux] coordination round: ${pending} new message(s) — call read_messages until "more" is false, then update the summary and progress boards.` ``
- quiet: `` `[crewmux] the team has been quiet for ${quietMinutes} min — call read_messages, then check the progress board for stuck items.` ``

- [ ] **Step 1: Write the failing tests** in `test/watch.test.ts`. Use `cfg = { messages: 5, minutes: 10, quietMinutes: 30 }`, `M = 60_000`, start at `t0 = 1_000_000`, and `running = () => true` unless noted:
  - `4 messages → no wake; 5th → [{ role: "coordinator", reason: "messages", pending: 5 }]`
  - `1 message at t0 → due(t0 + 10*M - 1) = []; due(t0 + 10*M) → reason "minutes", pending 1`
  - `after a wake, 20 more messages → [] until onRead; after onRead(…, 0, undefined) and 5 more → wakes again`
  - `no onRead for 30 min after a wake → reason "retry" once, then [] again`
  - `own messages: 10 onMessage("coordinator", …) → due(t0 + 60*M) = []` (no count, no quiet)
  - `quiet: 1 message at t0, onRead(…,0,undefined) → due(t0 + 30*M) gives reason "quiet"; due(t0 + 90*M) = []; a new message re-arms it`
  - `not running: thresholds met while isRunning → false gives []; the next due with true gives the wake`
  - `setWatchers with the same config keeps pending; removing the role → isWatcher false and due never returns it`
  - `launchCwd("/p", "worktree", { watch: {} }) === "root"`, `launchCwd("/p","worktree",{}) === "worktree"`, `launchCwd("/p","shared",{}) === "root"`
  - `wakeLine` returns exactly the two strings above
- [ ] **Step 2: Run** `pnpm vitest run test/watch.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `src/runtime/watch.ts`, the event, and the `describe` case.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test`. Expected: PASS. `describe()`'s exhaustive switch compiles only with the new case.
- [ ] **Step 5: Commit** `feat(runtime): watch scheduler decides coordinator wakes`.

---

### Task 3: Message feed (cursor, paging, clipping)

**Files:**
- Create: `src/runtime/message-feed.ts`
- Modify: `src/bridge/tools.ts` (types only: `MessageView`, `MessagePage`, `MessageAccess`)
- Test: `test/message-feed.test.ts`

**Interfaces:**
- Consumes: `WatchScheduler.onRead` (Task 2).
- Produces, in `src/bridge/tools.ts` (bridge owns the contract, runtime implements it):

```ts
export interface MessageView {
  seq: number; ts: number; from: string; to: string; type: AgentEnvelope["type"]; content: string;
  replyTo?: string; verdict?: ReviewVerdict; artifacts: { id: string; kind: string; path: string; summary: string }[];
}
export interface MessagePage { messages: MessageView[]; more: boolean; plan: string | null }
export interface MessageAccess { canRead(role: string): boolean; read(role: string, limit: number): MessagePage }
```

- And in runtime: `export class MessageFeed implements MessageAccess { constructor(opts: { scheduler: WatchScheduler; artifacts: (id: string) => ArtifactRef | undefined; planFile: () => string | undefined }); add(e: Extract<HarnessEvent, {type:"message"}>): void; }`. `seq` is the feed's own 1-based counter. `canRead` = `scheduler.isWatcher(role)`. `read` reports `remaining` and the oldest remaining message's `ts` to `scheduler.onRead`. The artifact `path` is the artifact file path as `formatDelivery` shows it today, and `kind`/`summary` come from the `ArtifactRef`.

- [ ] **Step 1: Write the failing tests:**
  - `own messages excluded: coordinator sends 1, planner sends 2 → read gives 2 (from planner)`
  - `paging: 250 messages, limit 100 → lengths 100/100/50, more true/true/false, seqs strictly increasing with no gaps or repeats across pages`
  - `limit is capped by the tool (Task 4), feed honours any limit given`
  - `clipping: content of 5000 "a" → length 4000 + "…[clipped]".length, ends with "…[clipped]"; content of exactly 4000 is untouched`
  - `cursor survives: read 3, add 2 more → next read gives exactly the 2 new ones` (the "closed and reopened" case: the feed has no session concept)
  - `artifacts resolved: message with artifacts ["a_1"] → [{ id:"a_1", kind:"diff", path:…, summary:"…" }]; unknown id → omitted`
  - `plan: planFile() → "plan.md" gives plan "plan.md"; undefined gives null`
  - `onRead is told remaining=150 and the ts of message 101 after the first page of 250`
- [ ] **Step 2: Run** `pnpm vitest run test/message-feed.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the types and `MessageFeed` (in-memory array, `Map<role, lastSeq>`).
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test`. Expected: PASS, including `architecture.test.ts`.
- [ ] **Step 5: Commit** `feat(runtime): message feed with per-role cursor for read_messages`.

---

### Task 4: `read_messages` MCP tool

**Files:**
- Modify: `src/bridge/tools.ts` (`BridgeDeps.messages?: MessageAccess`, `TOOL_INPUTS`, `TOOL_DESCRIPTIONS`, handler)
- Test: `test/bridge.test.ts`

**Interfaces:**
- Consumes: `MessageAccess` (Task 3).
- Produces: tool `read_messages`, input `{ limit: z.number().int().min(1).max(200).default(100) }`. It returns the `MessagePage` unchanged. Errors:
  - `deps.messages` missing → `"read_messages is not available in this harness"`
  - `!canRead(caller.role)` → `"read_messages is only for roles with watch in roles.yaml"`
- Description (exact): `"Read the whole team's messages since your last call (this run only, oldest first, your own excluded). Only roles with watch in roles.yaml. Call again while more is true."`

- [ ] **Step 1: Write the failing tests.** Give the test server a fake `MessageAccess` with `canRead: (r) => r === "coordinator"`, and add a session `s_coord`/`coordinator`:
  - Update `"exposes the 8 harness tools"` to 9, with `"read_messages"` in the sorted list.
  - `planner calling read_messages → isError, text "read_messages is only for roles with watch in roles.yaml"`
  - `coordinator → JSON equal to the fake page; fake saw (role "coordinator", limit 100)`. Role comes from the token. Passing `{ role: "x" }` is rejected or ignored.
  - `limit: 500 → isError (schema)`
- [ ] **Step 2: Run** `pnpm vitest run test/bridge.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the handler.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(bridge): read_messages tool for watch roles`.

---

### Task 5: Harness wiring + e2e

**Files:**
- Modify: `src/runtime/harness.ts` (constructor, `start`, `stop`, `launch` cwd + reload, `onEvent`)
- Modify: `src/runtime/project-boards.ts`: add a public `planFile(): string | undefined`, the relative path of the first existing candidate. Reuse the candidate list from `planFromFile`, don't duplicate it.
- Test: `test/e2e-tmux.test.ts`

**Interfaces:**
- Consumes: `WatchScheduler`, `wakeLine`, `launchCwd` (Task 2); `MessageFeed` (Task 3); `BridgeDeps.messages` (Task 4).
- Produces: `HarnessOptions.wakeIntervalMs?: number` (default 30_000).

Wiring decisions:
- The scheduler is built from `config.roles` entries that have `watch`. `launch({reload:true})` calls `setWatchers` after re-reading.
- `onEvent`: on `message`, call `feed.add(e)` and `scheduler.onMessage(e.envelope.from, e.ts)`, then run `tick(e.ts)`.
- `tick(now)`: for each wake from `scheduler.due(now, role => sessions.byRole(role)?.status === "running")`, call `typeInto(pane, wakeLine(w, cfg))` and then publish `watch.wake`. A delivery failure goes to `warn("wake", err)`.
- A separate `setInterval` runs `tick(Date.now())`; clear it in `stop()`.
- `launch`: create the worktree only when `launchCwd(...) === "worktree"`.
- `MessageFeed.artifacts` reads the existing `this.artifacts` map. `planFile` comes from `this.boards.planFile()`.

- [ ] **Step 1: Write the failing e2e test** (runs in WSL/Linux). Add `coordinator: { agent: fake, watch: { messages: 2, minutes: 10, quietMinutes: 30 } }` to the e2e roles.yaml. Build the harness with `wakeIntervalMs: 200`. Extend `test/fixtures/fake-agent.mjs` with `/read`, which calls `read_messages` and prints `read <n> more=<bool>`. Then:
  - `it("watch: after 2 messages the coordinator pane gets the wake line; read_messages drains them; no second wake until new messages")`. Launch coordinator. Planner sends 2 to coder. `waitFor` a pane capture containing `[crewmux] coordination round: 2 new message(s)` and one `watch.wake` event. Type `/read` in the coordinator → the pane shows `read 2 more=false`. Wait 1 s → still exactly one `watch.wake`.
  - `it("watch removed on reload → read_messages refused")`. Rewrite roles.yaml without `watch`, then `restart("coordinator")`. `/read` → the pane shows the refusal text.
- [ ] **Step 2: Run** `pnpm vitest run test/e2e-tmux.test.ts` in WSL. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** the wiring.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test` (Windows: e2e skipped), then `pnpm vitest run test/e2e-tmux.test.ts` in WSL. Expected: all PASS.
- [ ] **Step 5: Commit** `feat(runtime): wake watch roles in rounds and serve read_messages`.

---

### Task 6: Coordinator role files + docs

**Files:**
- Create: `templates/.crewmux/prompts/coordinator.md`, `templates/.crewmux/rules/coordination.md`
- Modify: `templates/.crewmux/roles.yaml`, `test/config.test.ts`, `docs/agent-guide.md` (§2 roles.yaml `watch` lines; §5.3 recipes `summary` and `progress`; tool list), `docs/usage.md` (roles field table, boards list), `README.md` (tools line, one feature bullet), `SECURITY.md` (one paragraph)

Content is fixed by the spec §4–§6. Copy its rules verbatim into `rules/coordination.md`: the definitions of done, off plan and stuck, and the escalation defaults. The prompt has the 4-step round, "never edit files except through update_board", "never instruct coder roles; escalate to planner or ask_user". It also covers human questions shown as `blocked` "waiting for you", and, in worktree mode, inspecting `agent/<run>/<role>` branches. Template role:

```yaml
  coordinator:
    # Reads every agent's messages (watch) and keeps the summary + progress boards. Edits no files.
    agent: claude
    prompt: coordinator.md
    autostart: false
    rules:
      - rules/coordination.md
    watch: { messages: 5, minutes: 10, quietMinutes: 30 }
```

- [ ] **Step 1: Update the failing tests** in `test/config.test.ts`:
  - `"loads and cross-validates"`: the roles list becomes `["clean-code", "coder", "coordinator", "planner", "reviewer"]` and autostart stays `["planner", "coder"]`.
  - New: `coordinator prompt starts with "# Role: coordinator", contains '<rules source="rules/coordination.md">' and "ask_user"; its watch equals { messages: 5, minutes: 10, quietMinutes: 30 }`.
  - New: `guide("board summary") and guide("board progress") each return a section` (via `loadSections`/`searchSections` from `src/bridge/guide.js`).
- [ ] **Step 2: Run** `pnpm vitest run test/config.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write** the template files and doc edits.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(templates): coordinator role, coordination rules and docs`.

---

### Task 7: Try it in the real project (manual, no commit)

- [ ] In WSL, run `pnpm build && npm link`. In a test project, copy the template `coordinator` entry, prompt and rules into its `.crewmux/`, then run `crewmux open coordinator`.
- [ ] Exchange ≥ 5 messages between planner and coder → the coordinator is woken within 30 s. `crewmux board summary` and `crewmux board progress` show content, and `plan.md` is unchanged (`git diff plan.md` is empty).
- [ ] Report to the human what was seen and with which proof (runtime 🟢 / compile 🟡). Do not push.
