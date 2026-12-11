# crewmux-leap — fork + pre-coding spec gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fork crewmux into crewmux-leap (`.agents/` project folder, per-role MCP servers) and add a deterministic spec gate: `flow.md` ↔ `db-relationship.md` field-level checks, two auditor MCP servers (taskflow, database), receipts, waivers, a bounded negotiation loop and a gated `plan_add`.

**Architecture:** A new pure-ish layer `src/spec/` (parser, checks, store, negotiation) is the single implementation of every check. Two stdio MCP servers in `src/servers/` expose it to the auditor roles only; the existing HTTP harness bridge exposes `spec_status`/`spec_waive`/`plan_add` to the lead role. The launcher adds a role's stdio servers to that role's CLI only.

**Tech Stack:** TypeScript (NodeNext, strict), Node ≥ 22, `@modelcontextprotocol/sdk`, zod 4, `yaml`, vitest, pnpm (via corepack), tmux (WSL).

**Spec:** `docs/superpowers/specs/2026-12-11-crewmux-leap-spec-gate-design.md` — read it before any task; section numbers below refer to it.

## Global Constraints

- Repo: `D:\GitHubwork\leadmcp` (WSL: `/mnt/d/GitHubwork/leadmcp`). All Node commands run **inside WSL Ubuntu**, never on Windows (node_modules hold Linux native builds of better-sqlite3).
- Test command, written `T <args>` below: `wsl -d Ubuntu -- bash -lc 'cd /mnt/d/GitHubwork/leadmcp && corepack pnpm <args>'`.
- Repo-local `core.autocrlf=false`; every file LF.
- Package and binary name `crewmux-leap`; project folder `.agents/`; tmux socket/session prefix `crewmux-leap-`; socket env `CREWMUX_LEAP_TMUX_SOCKET`.
- Layer rule (test/architecture.test.ts): add `spec: ["spec"]`, `servers: ["config", "spec", "servers"]`; add `"spec"` to `bridge` and `runtime`. `src/bridge` still never imports `src/runtime`.
- Auditor server env: `LEAP_ROLE`, `LEAP_PROJECT_ROOT`, `LEAP_AGENTS_DIR`. Stdio servers write nothing to stdout except JSON-RPC; logs → stderr.
- Feature names: `^[a-z0-9][a-z0-9-]{0,63}$` (anything else → tool error).
- Severities `BLOCKER | MAJOR | MINOR`; `clean` = no unwaived BLOCKER/MAJOR (§6.5, §6.7).
- Hash = sha256 hex of file bytes with `\r\n` → `\n`.
- Follow `CLEAN-CODE.md`; existing tests must keep passing.

## Review Focus

1. **Windows line endings**: a spec saved with CRLF hashes and parses identically to LF → test in Task 6 (`hash ignores CRLF`) and Task 4 (`parses CRLF file`).
2. **`string[]` / `ref(x)` inside inline braces** (`request: { tags: string[] }`) is not valid YAML flow syntax and must still parse → test in Task 4 (`inline braces with array and ref`).
3. **Only one of the two spec files exists** (lead wrote flow.md first) → checks return `SPEC_PARSE_ERROR` "db-relationship.md missing", status not clean, no crash → test in Task 6.
4. **Auditors signed different versions** (taskflow on v1, dba after an edit) → `spec_status` not clean, reason names the stale receipt → test in Task 6.
5. **Feature name with `../`** given to any tool → refused before touching the filesystem → tests in Task 8 and Task 9.

---

### Task 1: Fork crewmux into the repo, baseline green

**Files:**
- Move: `D:\GitHubwork\leadmcp\{agents,prompts,rules,config.yaml,policy.yaml,roles.yaml,.gitignore}` → `docs/reference/old-crewmux-config/` (`.gitignore` renamed `_gitignore`)
- Move: `D:\GitHubwork\leadmcp\state\` → `C:\Users\User\AppData\Local\Temp\claude\s\762974106607\scratchpad\old-state\` (not committed)
- Keep: `docs/superpowers/specs/…`, `docs/superpowers/plans/…`

- [ ] **Step 1:** Clone without checkout into a temp dir: `git clone --no-checkout --branch feat/coordinator-role D:/GitHubwork/crewmux/crewmux <scratchpad>/leap-clone`; move its `.git` into `D:\GitHubwork\leadmcp`; then in leadmcp: `git config core.autocrlf false`, `git checkout -b main` (at `9793325`), `git reset --hard HEAD` (writes the tracked files; the untracked `docs/superpowers/*/2026-12-11-*` files and `docs/reference/` stay because no tracked path collides with them).
- [ ] **Step 2:** `git remote rename origin upstream`. Verify: `git log --oneline -1` → `9793325 feat(proposals): cancel a proposal…`; `git remote -v` shows only `upstream`.
- [ ] **Step 3:** Install and run baseline: `T install --frozen-lockfile`, then `T typecheck && T test`. Expected: all pass (e2e-tmux runs because WSL has tmux). If anything fails here, stop and report — it is not ours.
- [ ] **Step 4:** Commit: `git add docs && git commit -m "docs: crewmux-leap spec-gate design, plan and old config reference"`.

### Task 2: Rename to crewmux-leap with `.agents/`

**Files:**
- Modify: `package.json` (name, bin `crewmux-leap`, description), `src/config/load.ts:7` (`AGENT_DIR = ".agents"`), `src/cli.ts` (USAGE, `sessionName` prefix), `src/terminal/tmux.ts:11-12`, every other `.crewmux`/`crewmux` user-facing string found by `grep -rn "crewmux" src templates`
- Move: `templates/.crewmux/` → `templates/.agents/`; its `_gitignore` becomes `state/\nartifacts/\n`
- Test: `test/config.test.ts` + existing tests updated for the new names

**Interfaces:**
- Produces: `AGENT_DIR = ".agents"`; `LEGACY_AGENT_DIR = ".crewmux"`; `loadConfig` throws `Error` whose message contains `rename .crewmux/ to .agents/` when walking up finds `.crewmux/` but no `.agents/`.

- [ ] **Step 1: Failing tests** in `test/config.test.ts`:
```ts
it("finds .agents/ walking up", () => { /* tmp/.agents with template files; loadConfig(tmp/sub).dir === tmp/.agents */ });
it("legacy .crewmux/ alone → rename message", () => {
  expect(() => loadConfig(tmpWithOnlyCrewmux)).toThrow(/rename \.crewmux\/ to \.agents\//);
});
```
- [ ] **Step 2:** `T vitest run test/config.test.ts` → FAIL.
- [ ] **Step 3:** Implement the rename (constants, templates move, strings, legacy detection in `findAgentDir`'s caller). Keep `HARNESS_MCP_NAME = "harness"` and `HARNESS_*` env names unchanged (vendor CLIs and the guide reference them). Update tests that assert `crewmux-` names.
- [ ] **Step 4:** `T typecheck && T test` → all PASS; `grep -rn "\.crewmux" src templates` → only `LEGACY_AGENT_DIR`.
- [ ] **Step 5:** Commit `feat!: rename to crewmux-leap, project folder .agents/`.

### Task 3: Per-role MCP servers

**Files:**
- Modify: `src/config/schema.ts` (RoleBinding.mcp, McpServerFile, ProjectConfig.spec), `src/config/load.ts` (read `.agents/mcp/*.yaml`, validate), `src/agents/launcher.ts` (LaunchContext.stdioServers), `src/agents/launchers/claude.ts`, `src/agents/launchers/codex.ts`, `src/runtime/harness.ts:179` (pass servers)
- Create: `src/config/role-mcp.ts`
- Test: `test/config.test.ts`, `test/launchers.test.ts`

**Interfaces:**
- Produces:
  - `RoleBinding.mcp: string[]` (default `[]`, each `^[a-z0-9-]+$`).
  - `McpServerFile = z.object({ id, command: z.string().min(1), args: string[] default [], env: Record<string,string> default {} })` — `.agents/mcp/<id>.yaml`.
  - `ProjectConfig.spec = { leadRole: string default "planner" }`.
  - `BUILTIN_MCP = ["taskflow", "database"] as const`.
  - `interface StdioServer { name: string; command: string; args: string[]; env: Record<string, string> }`
  - `resolveRoleMcp(cfg: LoadedConfig, role: string, self: string[]): StdioServer[]` — built-in id → `{ name: id, command: self[0], args: [...self.slice(1), "mcp", id], env }`; file id → its command/args/env merged; every server's env gets `LEAP_ROLE=<role>`, `LEAP_PROJECT_ROOT=<cfg.root>`, `LEAP_AGENTS_DIR=<cfg.dir>`.
  - `LaunchContext.stdioServers?: StdioServer[]`.
- `loadConfig` errors: unknown mcp id → `roles.yaml: role "x" → unknown mcp server "y"`; `mcp` non-empty on an agent whose kind is `custom` or `grok` → `roles.yaml: role "x": mcp servers are supported only for claude and codex agents`.

- [ ] **Step 1: Failing tests:**
```ts
// launchers.test.ts
it("claude: role stdio servers join mcpServers and allowedTools", () => {
  const s = { name: "taskflow", command: "/usr/bin/node", args: ["/x/cli.js", "mcp", "taskflow"], env: { LEAP_ROLE: "taskflow" } };
  const spec = launcherFor("claude").build(def({ id: "claude", kind: "claude" }), { ...ctx, stdioServers: [s] });
  const mcp = JSON.parse(argAfter(spec.args, "--mcp-config")!);
  expect(mcp.mcpServers.taskflow).toEqual({ type: "stdio", command: s.command, args: s.args, env: s.env });
  expect(argAfter(spec.args, "--allowedTools")).toBe("mcp__harness,mcp__taskflow");
});
it("codex: role stdio servers as -c mcp_servers.<id>.command/args/env", () => {
  // expects 'mcp_servers.database.command="/usr/bin/node"', 'mcp_servers.database.args=["/x/cli.js","mcp","database"]',
  // 'mcp_servers.database.env={LEAP_ROLE="dba"}', 'mcp_servers.database.default_tools_approval_mode="approve"'
});
it("no stdioServers → argv identical to before", () => { /* deep-equal with build() without the field */ });
// config.test.ts
it("unknown mcp id fails", …); it("mcp on custom agent fails", …);
it("resolveRoleMcp builds the built-in command from self argv and sets LEAP_* env", …);
```
- [ ] **Step 2:** `T vitest run test/launchers.test.ts test/config.test.ts` → FAIL.
- [ ] **Step 3:** Implement schema, loader validation, `resolveRoleMcp`, launcher additions; in `harness.ts` pass `stdioServers: resolveRoleMcp(this.config, role, this.opts.self)` where `opts.self` is the CLI's `selfArgv()` (add to Harness options, set in `src/cli.ts`).
- [ ] **Step 4:** `T typecheck && T test` → PASS.
- [ ] **Step 5:** Commit `feat(roles): per-role stdio MCP servers (claude, codex)`.

### Task 4: Spec parser (`src/spec/`)

**Files:**
- Create: `src/spec/types.ts`, `src/spec/type-lang.ts`, `src/spec/blocks.ts`, `src/spec/parse.ts`
- Modify: `test/architecture.test.ts` (layers per Global Constraints)
- Test: `test/spec-parse.test.ts`, fixtures `test/fixtures/specs/clean/{flow.md,db-relationship.md}`

**Interfaces (Produces):**
```ts
// types.ts
export type Scalar = "string" | "number" | "int" | "bool" | "date" | "objectId" | "decimal" | "any";
export type FieldType =
  | { kind: "scalar"; name: Scalar } | { kind: "ref"; collection: string }
  | { kind: "object"; fields: Record<string, Field> } | { kind: "array"; of: FieldType }
  | { kind: "computed"; expr: string } | { kind: "joined"; collection: string; field: string } | { kind: "transient" };
export interface Field { type: FieldType; required: boolean; nullable: boolean; default?: string; onDelete?: "cascade" | "restrict" | "nullify" | "keep"; line: number }
export type Op = "create" | "read" | "update" | "delete" | "list";
export interface SideEffect { collection: string; op: Op; fields: string[] }
export interface ApiBlock { id: string; method: string; path: string; collection: string; op: Op; params: Record<string, Field>; query: Record<string, Field>; request: Record<string, Field>; response: Record<string, Field>; sideEffects: SideEffect[]; line: number }
export interface StepBlock { id: string; after: string[]; uses: string[]; touchesData: boolean; line: number }
export interface SummaryRow { id: string; method: string; path: string; line: number }
export interface IndexDef { keys: Record<string, 1 | -1>; unique?: boolean }
export interface CollectionBlock { name: string; fields: Record<string, Field>; indexes: IndexDef[]; line: number }
export type Severity = "BLOCKER" | "MAJOR" | "MINOR";
export type FindingCode = "SPEC_PARSE_ERROR" | "STEP_WITHOUT_API" | "UNKNOWN_API_REF" | "FLOW_CYCLE" | "UNREACHABLE_STEP" | "API_SUMMARY_DRIFT" | "UNKNOWN_COLLECTION" | "EXTRA_PAYLOAD_FIELD" | "MISSING_REQUIRED_DB_FIELD" | "UNBACKED_RESPONSE_FIELD" | "TYPE_OR_CARDINALITY_MISMATCH" | "DANGLING_REF" | "ORPHAN_ON_DELETE" | "REF_WITHOUT_INDEX" | "MISSING_ID";
export type Owner = "taskflow" | "database" | "cross" | "both";
export interface Evidence { file: string; line: number }
export interface Finding { code: FindingCode; severity: Severity; owner: Owner; path: string; message: string; evidence: Evidence[]; options: string[] }
export interface FlowSpec { file: string; apis: ApiBlock[]; steps: StepBlock[]; summary?: SummaryRow[]; errors: Finding[] }
export interface DbSpec { file: string; collections: CollectionBlock[]; errors: Finding[] }
// type-lang.ts
export function parseField(text: string, where: "api-request" | "api-response" | "db", line: number): Field | { error: string };
// blocks.ts
export function extractBlocks(markdown: string): { lang: "api" | "step" | "collection"; text: string; line: number }[];
// parse.ts
export function parseFlow(markdown: string, file: string): FlowSpec;
export function parseDb(markdown: string, file: string): DbSpec;
```
Rules (from §6.2 + plan decisions):
- Field names: `^[A-Za-z_$][A-Za-z0-9_$]*$`. Type text: base type, then `[]` (repeatable), then `!` or `?`; in db fields optional trailing ` onDelete=<v>` and ` default=<text>` (ref only for onDelete). `computed(...)`, `joined(c.f)`, `transient` allowed only where `where === "api-response"`.
- Inline `{ … }` values (for keys `request`, `response`, `params`, `query` and entries under `fields`) are **not** YAML flow syntax: before YAML parsing, replace each such value (possibly spanning lines until braces balance) with a quoted string; `parseField` parses `{ a: T, b: T }` itself. Nested block YAML mappings under `fields` are also accepted as objects.
- Summary table: the last Markdown table in flow.md whose header cells are exactly `id | method | path` (trimmed, case-insensitive). None → `summary` undefined.
- Every problem → `Finding` with code `SPEC_PARSE_ERROR`, severity BLOCKER, owner `both`, evidence at the block's file:line. Unknown key, duplicate id/name, unknown type, missing required key (`id`, `method`, `path`, `collection`, `op` for api; `id` for step; `name`, `fields` for collection).
- Line numbers: 1-based line of the fence opening; field `line` = its own line in the file.

- [ ] **Step 1: Failing tests** (`test/spec-parse.test.ts`):
```ts
it("parses the clean fixture", () => {
  const f = parseFlow(read("clean/flow.md"), "flow.md");
  expect(f.errors).toEqual([]);
  expect(f.apis.map((a) => a.id)).toEqual(["createTask", "listTasks", "deleteUser"]);
  expect(f.apis[0]!.request.assigneeId).toMatchObject({ type: { kind: "ref", collection: "users" }, required: true });
  expect(f.summary).toHaveLength(3);
});
it("inline braces with array and ref", () => {
  const f = parseFlow(apiBlock("request: { tags: string[], owner: ref(users)!, items: { sku: string!, qty: int! }[] }"), "flow.md");
  expect(f.errors).toEqual([]);
  expect(f.apis[0]!.request.tags!.type).toEqual({ kind: "array", of: { kind: "scalar", name: "string" } });
  expect(f.apis[0]!.request.items!.type.kind).toBe("array");
});
it("parses CRLF file", () => { expect(parseFlow(read("clean/flow.md").replaceAll("\n", "\r\n"), "flow.md").errors).toEqual([]); });
it("unknown key → SPEC_PARSE_ERROR with line", …);   // expect code, severity "BLOCKER", evidence[0].line === fence line
it("computed() in a request → SPEC_PARSE_ERROR", …);
it("db: onDelete and default parsed", …);             // assigneeId: ref(users)! onDelete=restrict ; createdAt: date! default=now
it("Thai prose outside blocks is ignored", …);
```
The `clean` fixture: collections `users` (`_id`, `name: string!`, `email: string!`), `tasks` (`_id`, `title: string!`, `assigneeId: ref(users)! onDelete=restrict`, `tags: string[]`, `createdAt: date! default=now`, index on assigneeId); apis `createTask` (as §6.2 example, without params), `listTasks` (GET, op list, query `{ assigneeId: ref(users) }`), `deleteUser` (DELETE `/api/users/:id`, op delete, collection users, params `{ _id: objectId! }`); steps `create-task` → `assign-task` → `remove-user`; matching summary table.
- [ ] **Step 2:** `T vitest run test/spec-parse.test.ts` → FAIL.
- [ ] **Step 3:** Implement the four files. Use `yaml`'s `parse` after the brace pre-quoting; a small recursive-descent parser in `type-lang.ts` for type text.
- [ ] **Step 4:** `T vitest run test/spec-parse.test.ts test/architecture.test.ts` → PASS.
- [ ] **Step 5:** Commit `feat(spec): parse flow.md and db-relationship.md blocks`.

### Task 5: Checks

**Files:**
- Create: `src/spec/checks.ts`, `src/spec/options.ts`
- Test: `test/spec-checks.test.ts`, fixtures `test/fixtures/specs/<code-in-kebab>/` (one per code, each a copy of `clean` with one change)

**Interfaces:**
- Consumes: Task 4 types and parsers.
- Produces:
  - `OPTIONS: Record<FindingCode, string[]>` — option texts per code; for EXTRA_PAYLOAD_FIELD: `["add the field to the collection", "remove it from the API", "mark it transient (not stored)"]`; MISSING_REQUIRED_DB_FIELD: `["add it to the request", "give it a default in db-relationship.md", "say how the server generates it"]`; UNBACKED_RESPONSE_FIELD: `["add the field to the collection", "mark it computed/joined in flow.md"]`; TYPE_OR_CARDINALITY_MISMATCH: `["change the DB type", "change the API type"]`; API_SUMMARY_DRIFT: `["sync the summary table to the api blocks"]`; ORPHAN_ON_DELETE: `["set onDelete on the referencing field"]`; other codes: `["fix the spec as described"]`.
  - `checkFlow(flow: FlowSpec): Finding[]`, `checkDb(db: DbSpec): Finding[]`, `checkCross(flow: FlowSpec, db: DbSpec): Finding[]`
  - `runChecks(flow: FlowSpec, db: DbSpec, scope: "taskflow" | "database" | "all"): Finding[]` — parse errors first, then findings sorted by severity (BLOCKER, MAJOR, MINOR) then `path`; scope `taskflow` keeps owners taskflow/cross/both, `database` keeps database/cross/both.
- Semantics = §6.3 table exactly, plus:
  - `path` format: `api:<id>.request.<dotted>` / `api:<id>.response.<dotted>` / `api:<id>.params.<x>` / `step:<id>` / `collection:<name>.<dotted>` / `summary:<id>`. Array elements use `[]` (`items[].sku`).
  - Written fields for create/update = params ∪ request. EXTRA_PAYLOAD_FIELD applies to create/update; params named `id` map to `_id`.
  - MISSING_REQUIRED_DB_FIELD only for `op: create`, field required, no `default`, not `_id`.
  - UNREACHABLE_STEP: step not reachable from any root (no `after`) — in a graph with cycles, report FLOW_CYCLE only for steps in a cycle.
  - DANGLING_REF also for `query`/`params` refs and `sideEffects[].fields`.
  - REF_WITHOUT_INDEX: ref field not the first key of any index (MINOR, database).
  - Evidence: flow side and db side `file:line` whenever both exist.

- [ ] **Step 1: Failing tests** — one `it` per code using its fixture, asserting exact `{ code, severity, path }`, e.g.:
```ts
it("EXTRA_PAYLOAD_FIELD — namev2 example", () => {
  const fs = runChecks(flow("extra-payload-field"), db("extra-payload-field"), "all");
  expect(fs).toContainEqual(expect.objectContaining({ code: "EXTRA_PAYLOAD_FIELD", severity: "BLOCKER", path: "api:createUser.request.namev2" }));
  expect(fs.find((f) => f.code === "EXTRA_PAYLOAD_FIELD")!.evidence).toHaveLength(2);
});
it("clean fixture → only MINOR or nothing", () => { expect(runChecks(flow("clean"), db("clean"), "all").filter((f) => f.severity !== "MINOR")).toEqual([]); });
it("scope taskflow excludes database-only codes", …);   // REF_WITHOUT_INDEX absent with scope "taskflow"
it("decimal vs number is a mismatch", …); it("string vs string[] is a mismatch", …);
it("nested items[].sku extra field", …);
it("FLOW_CYCLE reports only steps in the cycle", …);
```
- [ ] **Step 2:** `T vitest run test/spec-checks.test.ts` → FAIL.
- [ ] **Step 3:** Implement. FLOW_CYCLE via Kahn's algorithm (remaining nodes after Kahn = cycle members); reachability by BFS from roots.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(spec): deterministic flow/db/cross checks`.

### Task 6: Spec store — hashes, receipts, waivers, status

**Files:**
- Create: `src/spec/store.ts`, `src/spec/status.ts`
- Test: `test/spec-store.test.ts`

**Interfaces:**
- Produces:
```ts
export const FEATURE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export function assertFeature(feature: string): void;                       // throws Error("invalid feature name …")
export function specPaths(agentsDir: string, feature: string): { flow: string; db: string; dir: string };  // knowledge/specs/<feature>/
export function fileHash(path: string): string | undefined;                // undefined = missing
export interface LoadedSpec { flow: FlowSpec; db: DbSpec; flowSha256?: string; dbSha256?: string }
export function loadSpec(agentsDir: string, feature: string): LoadedSpec;  // missing file → empty spec + SPEC_PARSE_ERROR "<file> missing"
export type Auditor = "taskflow" | "database";
export interface Receipt { id: string; feature: string; auditor: Auditor; role: string; flowSha256: string; dbSha256: string; findings: (Finding & { waived: boolean })[]; verdict: "clean" | "blocked"; issuedAt: number }
export function writeReceipt(agentsDir: string, r: Omit<Receipt, "id" | "issuedAt">, now?: () => number): Receipt;   // state/spec-receipts/<feature>.<auditor>.json
export function readReceipt(agentsDir: string, feature: string, auditor: Auditor): Receipt | undefined;
export interface Waiver { code: FindingCode; path: string; flowSha256: string; dbSha256: string; reason: string; answerQuote: string; by: "user"; at: number }
export function readWaivers(agentsDir: string, feature: string): Waiver[];             // state/spec-waivers/<feature>.json
export function addWaiver(agentsDir: string, feature: string, w: Omit<Waiver, "by" | "at">, now?: () => number): Waiver;  // also appends to knowledge/decisions/<feature>-waivers.md
export function applyWaivers(findings: Finding[], waivers: Waiver[], h: { flowSha256?: string; dbSha256?: string }): (Finding & { waived: boolean })[];
// status.ts
export interface SpecStatus { feature: string; clean: boolean; reasons: string[]; flowSha256?: string; dbSha256?: string; findings: (Finding & { waived: boolean })[]; receipts: Partial<Record<Auditor, Receipt>>; waivers: Waiver[] }
export function specStatus(agentsDir: string, feature: string): SpecStatus;
```
- `specStatus` re-runs `runChecks(…, "all")` itself (§6.8); `clean` iff both files exist, no unwaived BLOCKER/MAJOR, both receipts exist with `verdict: "clean"` and hashes equal the current ones. `reasons` one line each, e.g. `"database receipt is for an older db-relationship.md"`, `"no taskflow receipt"`, `"2 unwaived BLOCKER/MAJOR findings"`.
- Waiver matches only when code, path and both hashes match.
- Decisions markdown line: `- <ISO date> · <code> · <path> · reason: <reason> · user said: "<answerQuote>" · flow <sha8> db <sha8>`.

- [ ] **Step 1: Failing tests:**
```ts
it("hash ignores CRLF", () => { expect(fileHash(lf)).toBe(fileHash(crlf)); });
it("only flow.md exists → SPEC_PARSE_ERROR db-relationship.md missing, not clean", …);
it("both receipts clean and fresh → clean", …);
it("receipts on different versions → not clean, names the stale one", …);   // taskflow receipt v1, edit db, database receipt v2
it("hand-written clean receipt over a conflicting spec → not clean", …);   // writeReceipt with verdict clean, spec has EXTRA_PAYLOAD_FIELD
it("waiver removes a finding from the count until a file changes", …);
it("addWaiver appends the decisions line", …);
```
- [ ] **Step 2:** `T vitest run test/spec-store.test.ts` → FAIL.
- [ ] **Step 3:** Implement (temp dirs in tests; atomic write = write `.tmp` then rename).
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(spec): receipts, waivers and spec status`.

### Task 7: Negotiation logic

**Files:**
- Create: `src/spec/negotiation.ts`
- Test: `test/spec-negotiation.test.ts`

**Interfaces:**
- Consumes: `Finding`, `Auditor`, `applyWaivers` output.
- Produces:
```ts
export const MAX_ROUNDS = 2;
export interface TicketResponse { by: Auditor; round: number; choice: string; note: string }   // choice = "A" | "B" | "C" | "KEEP"
export interface Ticket { id: string; code: FindingCode; severity: Severity; path: string; message: string; evidence: Evidence[]; options: string[]; responses: TicketResponse[] }   // id = `${code}:${path}`
export interface Negotiation { feature: string; flowSha256: string; dbSha256: string; round: number; status: "open" | "ready"; tickets: Ticket[] }
export function syncNegotiation(prev: Negotiation | undefined, feature: string, findings: (Finding & { waived: boolean })[], h: { flowSha256: string; dbSha256: string }): Negotiation | undefined;
export function respond(n: Negotiation, ticketId: string, by: Auditor, choice: string, note: string): Negotiation;
export function recommendation(t: Ticket): string | undefined;
export function synthesize(n: Negotiation): string;
export function readNegotiation(agentsDir: string, feature: string): Negotiation | undefined;   // artifacts/negotiations/<feature>.json
export function writeNegotiation(agentsDir: string, n: Negotiation): void;
```
- `syncNegotiation`: tickets = unwaived BLOCKER/MAJOR; returns `undefined` when there are none. Same hashes as `prev` → keep responses of tickets that still exist; different hashes → fresh, round 1.
- Options shown as letters A, B, C… from `options`, plus always `KEEP` = "keep as is (waiver — needs your confirmation)".
- `respond` throws on unknown ticket, unknown choice, a second answer by the same auditor in the same round, or when `status === "ready"`. When both auditors answered every ticket of the round: if round < MAX_ROUNDS and some ticket has differing choices → round + 1; else status `ready`.
- `recommendation`: the choice both auditors gave in the latest round they both answered, else undefined.
- `synthesize`: one question listing tickets `1.`, `2.` …, each with severity, code, path, message, options `1A) … 1B) … 1KEEP) …`, and `recommended: 1A (taskflow + database agree)` or `taskflow: A · database: B`; ends with `Answer like: 1A 2KEEP`.

- [ ] **Step 1: Failing tests:** agree in round 1 → ready + recommendation; disagree → round 2 → disagree again → ready, no recommendation; double answer throws; edit (new hashes) resets; synthesize contains `1A)`, `1KEEP)`, `Answer like:`; no unwaived findings → undefined.
- [ ] **Step 2:** `T vitest run test/spec-negotiation.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(spec): bounded auditor negotiation`.

### Task 8: Auditor MCP servers + `crewmux-leap mcp <id>`

**Files:**
- Create: `src/servers/common.ts`, `src/servers/taskflow.ts`, `src/servers/database.ts`
- Modify: `src/cli.ts` (case `"mcp"` → `runStdioServer(args[0])`; USAGE line `crewmux-leap mcp <taskflow|database>  (started by the harness for auditor roles)`)
- Test: `test/spec-servers.test.ts` (SDK `InMemoryTransport.createLinkedPair()` + `Client`)

**Interfaces:**
- Consumes: Tasks 3–7.
- Produces:
```ts
export interface ServerEnv { root: string; agentsDir: string; role: string }
export function serverEnvFromProcess(): ServerEnv;                         // reads LEAP_*; throws when missing
export function assertAllowedRole(agentsDir: string, role: string, server: Auditor): void;  // roles.yaml → roles[role].mcp includes server, else throws
export function createTaskflowServer(env: ServerEnv): McpServer;
export function createDatabaseServer(env: ServerEnv): McpServer;
export async function runStdioServer(id: string): Promise<void>;           // unknown id → stderr + exit 2
```
- taskflow tools: `spec_parse_flow{feature}` → `{ apis, steps, summary, fieldContract }` (fieldContract = per api, dotted paths with types) · `spec_check{feature}` → findings (scope taskflow, waivers applied) and refreshes the negotiation file · `spec_receipt{feature}` → runs checks fresh, writes receipt (auditor `taskflow`, role = env.role) · `spec_negotiation_respond{feature, ticket, choice, note}` · `spec_synthesize_for_user{feature}` → `{ question }` (error if status not `ready`).
- database tools: `db_spec_audit{feature}` (scope database, refreshes negotiation) · `db_spec_receipt{feature}` · `db_negotiation_respond{feature, ticket, choice, note}`.
- Every tool: `assertFeature` first; errors returned as `isError` text, never thrown out of the server.
- Files written only under `state/spec-receipts/`, `artifacts/negotiations/` (and taskflow's `knowledge/reviews/<feature>-spec.md` when its receipt is clean, listing findings incl. waived ones).

- [ ] **Step 1: Failing tests:** list tools per server equals the names above; `spec_check` on `extra-payload-field` fixture returns the BLOCKER and creates `artifacts/negotiations/<feature>.json`; `spec_receipt` + `db_spec_receipt` on clean fixture → `specStatus().clean === true`; feature `"../x"` → `isError` and nothing written; `assertAllowedRole` throws for a role without `mcp: [taskflow]`; full round: both respond `A` → `spec_synthesize_for_user` returns a question containing `recommended: 1A`.
- [ ] **Step 2:** `T vitest run test/spec-servers.test.ts` → FAIL.
- [ ] **Step 3:** Implement; `runStdioServer` uses `StdioServerTransport`; all logging via `console.error`.
- [ ] **Step 4:** `T vitest run test/spec-servers.test.ts test/architecture.test.ts` → PASS; manual: `T exec tsx src/cli.ts mcp taskflow < /dev/null` with no LEAP env exits non-zero with a stderr message and empty stdout.
- [ ] **Step 5:** Commit `feat(servers): taskflow and database auditor MCP servers`.

### Task 9: Lead tools in the harness — `spec_status`, `spec_waive`, `plan_add` — and the plan board

**Files:**
- Modify: `src/bridge/tools.ts` (inputs, descriptions, handlers), `src/bridge/mcp-server.ts` if deps wiring needs it, `src/runtime/harness.ts` (pass `leadRole`), `src/runtime/project-boards.ts` (current-plan pointer + banner), `src/bridge/guide.ts`/docs topic `spec`
- Test: `test/bridge.test.ts`, `test/plan-board.test.ts`

**Interfaces:**
- Consumes: `specStatus`, `addWaiver`, `assertFeature`, `specPaths`.
- Produces:
  - `BridgeDeps.leadRole?: string` (from `config.project.spec.leadRole`).
  - `spec_status{feature}` → `SpecStatus` (any role).
  - `spec_waive{feature, code, path, reason, answerQuote}` → `Waiver`; only `caller.role === leadRole`; the finding must currently exist and be unwaived, else ToolError.
  - `plan_add{feature, title, items: string[] (1–100)}` → `{ path, receipts: {taskflow, database}, waivers: number }`; only lead; ToolError listing `reasons` unless `specStatus().clean`. Writes `.agents/plans/<feature>/PLAN.md`:
    ```
    <!-- spec-gate feature=<f> flow=<sha> db=<sha> taskflow=<receiptId> database=<receiptId> waivers=<n> -->
    # <title>
    > Active waivers: <code path> · …        (line omitted when none)
    - [ ] <item>
    ```
    and `.agents/state/current-plan` containing `.agents/plans/<feature>/PLAN.md`.
  - `ProjectBoards`: plan candidates = current-plan pointer (if the file exists and stays inside the project) → `boards.plan` → defaults. If the located plan path matches `^\.agents/plans/([a-z0-9-]+)/PLAN\.md$` and `specStatus(feature).clean` is false, the board keeps its cards and gets `banner: { text: "spec not signed: <reasons joined by '; '>", status: "blocked" }`.

- [ ] **Step 1: Failing tests:** `plan_add` from lead with unclean spec → error text contains `no taskflow receipt`; from non-lead role → error `only the lead role (planner)`; clean spec → PLAN.md exists with the header and the plan board shows its items; `spec_waive` for a non-existent finding → error; after waive + both receipts re-issued → `plan_add` succeeds and header has `waivers=1`; PLAN.md for a feature whose flow.md was edited afterwards → plan board banner starts with `spec not signed:`; feature `"../x"` → error.
- [ ] **Step 2:** `T vitest run test/bridge.test.ts test/plan-board.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `T typecheck && T test` → PASS.
- [ ] **Step 5:** Commit `feat(harness): spec_status, spec_waive, gated plan_add`.

### Task 10: Templates, prompts, docs

**Files:**
- Modify: `templates/.agents/roles.yaml` (add `taskflow` agent claude `mcp: [taskflow]` prompt `taskflow.md`; `dba` agent codex `mcp: [database]` prompt `dba.md`; both `autostart: false`), `templates/.agents/config.yaml` (`spec: { leadRole: planner }` commented), `templates/.agents/prompts/planner.md` (spec-first workflow, §6.6 steps 1, 4–6, "never write PLAN.md by hand, use plan_add"; waivers only after the human's answer, quote it)
- Create: `templates/.agents/prompts/taskflow.md`, `templates/.agents/prompts/dba.md`, `docs/spec-format.md` (grammar §6.2 + all codes §6.3 with one example each)
- Modify: `README.md` (crewmux-leap intro, spec gate section, link to docs/spec-format.md), `docs/usage.md` (`mcp:` in roles.yaml)
- Test: `test/config.test.ts`

Prompt content (taskflow): on "spec ready: <feature>" → `spec_check`, message `dba` "audit <feature>", answer each ticket once per round with `spec_negotiation_respond` (choice + evidence), when ready → `spec_synthesize_for_user` and send the question to the lead; when clean → `spec_receipt`. (dba): `db_spec_audit`, `db_negotiation_respond`, `db_spec_receipt`. Both: never edit spec files; never waive.

- [ ] **Step 1: Failing test:** `loadConfig` on a fresh `crewmux-leap init` folder succeeds and `roles.taskflow.mcp` equals `["taskflow"]`, `roles.dba.mcp` equals `["database"]`.
- [ ] **Step 2:** → FAIL. **Step 3:** write templates/docs. **Step 4:** `T typecheck && T test` → PASS.
- [ ] **Step 5:** Commit `docs(templates): taskflow and dba roles, spec format guide`.

### Task 11: End-to-end scenario (namev2)

**Files:**
- Test: `test/spec-gate-e2e.test.ts` (in-process: harness bridge over HTTP as in `test/bridge.test.ts`, both auditor servers over InMemoryTransport, one temp project from the template)

- [ ] **Step 1: Write the test** — the §6.6 loop with fixture `extra-payload-field` (`createUser` sends `_id, namev1, namev2`; `users` stores `_id, namev1`):
  1. planner `plan_add` → error.
  2. taskflow `spec_check` → BLOCKER `EXTRA_PAYLOAD_FIELD api:createUser.request.namev2`; dba `db_spec_audit` → same ticket.
  3. both respond `A` → `spec_synthesize_for_user` question contains `recommended: 1A`.
  4. "human answers 1A": test edits db-relationship.md to add `namev2: string`.
  5. old receipts (if any) are stale; `spec_check` → no BLOCKER; both receipts → `spec_status.clean`.
  6. planner `plan_add` → PLAN.md written; plan board has no banner.
  7. Variant: answer `1KEEP` → planner `spec_waive` → both receipts → `plan_add` succeeds with `waivers=1`; `knowledge/decisions/<feature>-waivers.md` has one line.
- [ ] **Step 2:** `T vitest run test/spec-gate-e2e.test.ts` → PASS (all pieces exist; a failure here is a real integration bug — fix in the owning task's file).
- [ ] **Step 3:** `T typecheck && T build && T test` → all PASS.
- [ ] **Step 4:** Commit `test: spec gate end-to-end (namev2)`.
