# crewmux-leap — fork + pre-coding spec gate (phases 1–2) — design

Status: draft 2026-12-11 · builder-checked · waivers decided (A) · awaiting approval · repo `D:\GitHubwork\leadmcp` (becomes crewmux-leap)

## 1. Intent

The human runs crewmux (`D:\GitHubwork\crewmux\crewmux`, origin `github.com/wasuza12345/crewmux`)
with several agent CLIs side by side (planner/reviewer on Claude, coder on Codex, gemini-coder on agy),
all talking through one HTTP harness MCP. They want a next version, **crewmux-leap**, built on the
principle of **separation of powers**: the role that plans and implements (lead) never certifies its
own work. Two auditor roles do, each with its own MCP server:

- **taskflow** — workflow architect / gatekeeper (flow structure, ordering, gates)
- **database** — senior DBA / read-only auditor (data model, relations, later the live DB)

Checks are made by **deterministic code**, not by an LLM eyeballing files. Agents exchange evidence
through files under `.agents/`.

The full vision has four phases. This document covers only the first two:

1. **Fork** crewmux into crewmux-leap and let a role have its own MCP servers.
2. **Pre-coding spec gate**: before any `PLAN.md` is written, `flow.md` (flow + API contract) and
   `db-relationship.md` (MongoDB data model) are compared field by field; any BLOCKER stops planning.

Later, separate designs: (3) runtime workflow state machine, receipts during implementation, stale
checks against git diffs, knowledge/handoff tools; (4) live read-only MongoDB auditor.

Why phase 2 first: it is the earliest point where a mismatch (API sends `namev2`, the DB has no
such field) is cheapest to fix, it needs no live database, and it delivers value on the very next
feature of the target project.

Target project used for examples: `D:\GitHubwork\TaskManagementSystem-main` — Express 5 + the native
`mongodb` driver (no Mongoose, no `$jsonSchema` validators; indexes created in code, e.g.
`server/mongoChatStore.ts:49`, `server/inviteCodeStore.ts:57`). The spec is therefore the **only**
source of truth for which fields are required.

## 2. Goals, non-goals, anti-goals

Goals
- crewmux-leap runs exactly like crewmux today (all existing tests pass) with `.agents/` as its project folder.
- `roles.yaml` can give a role extra MCP servers; only that role's CLI gets them.
- Two built-in stdio MCP servers ship in the package: `taskflow` and `database`.
- A fenced-block spec format (decided: Markdown + YAML blocks) that humans read as prose and code parses exactly.
- Field-level conflict detection between `flow.md` and `db-relationship.md`, with stable codes and severities.
- Two-signature gate: planning unlocks only when **both** auditor roles have issued a clean receipt for the
  **current** content hashes of both spec files.
- Conflicts reach the human as one decision (A/B/C options) through the existing `ask_user`.

Non-goals (this design)
- Runtime workflow state machine, DAG of plan tasks, `workflow_advance`, git-diff stale checks (phase 3).
- Connecting to a real MongoDB (phase 4).
- SQL databases. MongoDB only.
- `knowledge_*`, `handoff_*`, `skill_use`, `safe_trash` tools (phase 3).
- Pulling every future upstream crewmux change automatically.

Anti-goals (failure even if it "works")
- An LLM decides whether two field lists match.
- The coder or the lead can call auditor tools or write receipts.
- A spec that fails to parse is treated as "no conflicts".
- Editing `flow.md` after a clean receipt still lets planning proceed on the old receipt.
- Auditor servers write anywhere outside their allowed folders.
- Logging to stdout from a stdio MCP server (breaks JSON-RPC).

## 3. Constraints (what exists today)

- crewmux: TypeScript, Node ≥ 22, ESM, `@modelcontextprotocol/sdk`, zod 4, vitest, better-sqlite3.
  Project folder `.crewmux/` (config.yaml, roles.yaml, policy.yaml, agents/, prompts/, rules/, state/).
- Harness MCP tools today: `list_agents, send_message, submit_review, report_artifact, ask_user
  (with 1–3 options + preview), compact, update_board, read_messages, guide` (`src/bridge/tools.ts`).
- `RoleBinding` (`src/config/schema.ts`) has agent, model, prompt, rules, autostart, compactAt, watch — no MCP list.
- Launchers: Claude gets the harness via `--mcp-config` (user's own MCP servers stay loaded,
  `src/agents/launchers/claude.ts:9`); Codex via `-c mcp_servers.harness.*`; custom CLIs via `cli.mcp`.
- Layer rule: `src/bridge` must not import `src/runtime`. `CLEAN-CODE.md` rules apply.
- `D:\GitHubwork\leadmcp` currently holds an older copy of a `.crewmux/` project folder (from the
  TaskManagementSystem run, including `state/harness.db`), not source code. No git repo yet.

## 4. Approaches considered

**Packaging** (human picked: crewmux-leap as the next version of crewmux)
- A. Add-on package next to an unchanged crewmux — keeps upstream clean, but crewmux still needs per-role MCP wiring, so it is a fork either way.
- B. **Fork into crewmux-leap, auditors as built-in stdio servers inside the same package** — chosen.
- C. Standalone 3-server system with no crewmux — loses separate agents per role, which is what gives real separation of powers.

**Spec format** (human picked option 1)
- 1. **Markdown prose + fenced ```` ```api ````/```` ```collection ```` YAML blocks** — chosen: readable and exactly parseable, handles nesting.
- 2. Strict Markdown tables — fragile, cannot express nested objects/arrays.
- 3. OpenAPI + JSON Schema files — two sources of truth, too heavy while drafting a flow.

## 5. Design — phase 1: fork

1. **Repo**: clone the local crewmux repo into `D:\GitHubwork\leadmcp` keeping history (so upstream fixes can be
   cherry-picked); add `upstream` remote → crewmux. *(my call)*
2. **Existing files** in `leadmcp` (old `.crewmux` copy): move them unchanged to `docs/reference/old-crewmux-config/`,
   excluding `state/` (runtime DB/log — moved to the scratch/trash area, not committed). *(my call)*
3. **Rename**: package `crewmux-leap`, binary `crewmux-leap`, tmux session prefix and MCP server name adjusted so
   crewmux and crewmux-leap can run on the same machine. Project folder becomes **`.agents/`**. If only `.crewmux/`
   exists, the CLI stops with a message telling the user to rename it (no silent fallback). *(my call)*
4. **Per-role MCP servers**: `RoleBinding.mcp: string[]` — ids of built-in servers (`taskflow`, `database`) or of
   files `.agents/mcp/<id>.yaml` (`command`, `args`, `env`). The launcher adds them, as stdio entries, to that role's
   CLI only (Claude: same `--mcp-config` JSON; Codex: `-c mcp_servers.<id>.command/args`; custom: via `cli.mcp`).
   Each server gets env `LEAP_ROLE`, `LEAP_PROJECT_ROOT`, `LEAP_AGENTS_DIR`. A built-in server refuses to start if
   `LEAP_ROLE` is not a role allowed for it in `.agents/roles.yaml` (`taskflow` → roles listing `taskflow`, etc.).
5. **Template roles** added to the `.agents/roles.yaml` template: `taskflow` (agent claude, `mcp: [taskflow]`) and
   `dba` (agent codex, `mcp: [database]`) — different vendors so the two auditors do not share blind spots. The user
   can change agents. *(my call)*
6. Built-in servers run as `crewmux-leap mcp <id>` (stdio). All logs → stderr or `.agents/state/logs/`.

## 6. Design — phase 2: spec gate

### 6.1 Files

```
.agents/knowledge/specs/<feature>/flow.md             written by lead (planner role)
.agents/knowledge/specs/<feature>/db-relationship.md  written by lead
.agents/artifacts/negotiations/<feature>.json         conflict tickets (taskflow + dba)
.agents/state/spec-receipts/<feature>.<role>.json     receipts (auditor servers only)
.agents/knowledge/reviews/<feature>-spec.md           final review summary (taskflow)
```
One folder per feature. `.agents/state/` and `.agents/artifacts/` are git-ignored; `knowledge/` is committed.

### 6.2 Block grammar

Only fenced blocks with info string `api`, `step`, `collection` are parsed; everything else is prose.
Each block is YAML. Unknown keys → `SPEC_PARSE_ERROR`.

Field types (mini-language, shared by both files):
`string number int bool date objectId decimal any` · `ref(<collection>)` · `T[]` · `{ a: T, b: T }` ·
suffix `!` = required · `?` = nullable. In API responses only: `computed(<expr>)`, `joined(<coll>.<field>)`,
`transient` (not stored, explained in prose).

```api
id: createTask
method: POST
path: /api/tasks/:projectId
collection: tasks          # primary collection: request/response fields are compared against it
op: create                 # create | read | update | delete | list
params:   { projectId: ref(projects)! }   # path params, compared like request fields
query:    {}                              # query-string filters (read/list); must name existing fields
request:  { title: string!, assigneeId: ref(users)!, tags: string[] }
response: { _id: objectId, title: string, assigneeName: joined(users.name) }
sideEffects:               # other collections touched; checked for UNKNOWN_COLLECTION, DANGLING_REF, ORPHAN_ON_DELETE
  - { collection: users, op: update, fields: [taskCount] }
```

Path params and request body together form the written fields for create/update. One primary collection per
API is a deliberate phase-2 limit; `sideEffects` covers counters and cascades without full field contracts. *(my call)*

```step
id: assign-task
after: [create-task]       # graph edges
uses: [createTask]         # api ids; empty allowed only with `touchesData: false`
```

```collection
name: tasks
fields:
  _id: objectId!
  title: string!
  assigneeId: ref(users)! onDelete=restrict   # cascade | restrict | nullify | keep
  tags: string[]
  createdAt: date! default=now
indexes:
  - { keys: { assigneeId: 1 } }
```

`flow.md` ends with an **API summary table** with fixed columns `| id | method | path |`.

### 6.3 Checks (pure functions in `src/spec/`, shared by both servers)

| Code | Owner | Severity | Rule |
|---|---|---|---|
| `SPEC_PARSE_ERROR` | both | BLOCKER | block not YAML, unknown key, unknown type, duplicate id |
| `STEP_WITHOUT_API` | taskflow | MAJOR | step with empty `uses` and no `touchesData: false` |
| `UNKNOWN_API_REF` | taskflow | BLOCKER | step uses an api id that has no block |
| `FLOW_CYCLE` / `UNREACHABLE_STEP` | taskflow | BLOCKER / MAJOR | Kahn's algorithm over `after` |
| `API_SUMMARY_DRIFT` | taskflow | MAJOR | summary table ≠ set of api blocks (missing, extra, method/path differ) |
| `UNKNOWN_COLLECTION` | both | BLOCKER | api `collection` not in db-relationship.md |
| `EXTRA_PAYLOAD_FIELD` | cross | BLOCKER | request field (create/update) not in collection |
| `MISSING_REQUIRED_DB_FIELD` | cross | BLOCKER | collection field `!` with no default, absent from create request |
| `UNBACKED_RESPONSE_FIELD` | cross | MAJOR | response field not in collection and not computed/joined/transient |
| `TYPE_OR_CARDINALITY_MISMATCH` | cross | BLOCKER | type differs (incl. `T` vs `T[]`, `decimal` vs `number`, `ref(a)` vs `ref(b)`) |
| `DANGLING_REF` | database | BLOCKER | `ref(x)` / `joined(x.f)` where x or f does not exist |
| `ORPHAN_ON_DELETE` | cross | BLOCKER | api `op: delete` on X while some collection has `ref(X)` without `onDelete` |
| `REF_WITHOUT_INDEX` | database | MINOR | ref field not the first key of any index |
| `MISSING_ID` | database | BLOCKER | collection without `_id` |

Field comparison is by **dotted path** (`address.city`, `items[].sku`). Nested objects and arrays recurse.
Every finding carries both sides' `file:line` as evidence and, for conflict codes, a templated option list
(the options in the human's original conflict table, e.g. EXTRA_PAYLOAD_FIELD → add field to collection /
drop from API / mark transient).

"cross" checks are run by **both** servers from the same code; independence comes from two different
agents reviewing and signing, not from two implementations. *(my call)*

### 6.4 MCP tools

taskflow server: `spec_parse_flow(feature)` → structured flow + API field contract ·
`spec_check(feature)` → findings (taskflow + cross) · `spec_receipt(feature)` · `spec_negotiation_respond(feature, ticket, choice, note)` ·
`spec_synthesize_for_user(feature)` → one question with ≤3 options for the lead.

database server: `db_spec_audit(feature)` → findings (database + cross) · `db_spec_receipt(feature)` ·
`db_negotiation_respond(feature, ticket, choice, note)`.

harness (lead side) gains: `spec_status(feature)` (read-only: receipts present, fresh, clean?) and
`plan_add(feature, title, items)` which writes `.agents/plans/<feature>/PLAN.md` **only** if `spec_status` is clean,
recording the two receipt ids and file hashes in the PLAN.md header.

Plan board: `plan_add` makes that PLAN.md the current plan board (it sets the plan path the board reads); the board
stays single-plan. The "spec not signed" banner applies to any `.agents/plans/<feature>/PLAN.md`; a root `plan.md`
with no feature (the old crewmux way) shows no banner. *(my call)*

Asking the human: today `ask_user` options are git commits with previews, which spec choices are not. The lead
therefore asks a **plain-text** `ask_user` question listing every ticket as `1A/1B/1C …` with the auditors'
recommendation marked; the human answers in the terminal (e.g. "1A 2C"). No harness schema change. *(my call)*

### 6.5 Receipts and staleness

A receipt = `{ feature, role, flowSha256, dbSha256, findings, verdict: clean|blocked, issuedAt }`.
Hashes are over file bytes with line endings normalised to `\n`. `clean` = no BLOCKER and no MAJOR, apart from findings covered by an active waiver (§6.7).
`spec_status` is clean only if both receipts exist, both are `clean`, and both hashes equal the files now.
A receipt tool writes a receipt only from a fresh run of its own checks in the same call (never from input).

### 6.6 Conflict loop

1. Lead writes both files, sends `taskflow` a message "spec ready: <feature>".
2. taskflow runs `spec_check`; dba runs `db_spec_audit` (taskflow messages dba). Any BLOCKER/MAJOR → the finding
   becomes a ticket in `negotiations/<feature>.json`.
3. Each auditor answers each ticket once per round with a preferred option + evidence. **At most 2 rounds**;
   if they agree, that becomes the recommended option; if not, both views go to the human.
4. taskflow `spec_synthesize_for_user` → messages the lead → lead calls `ask_user` with the options
   (one question per feature, all tickets listed).
5. Lead edits the files per the answer; any edit changes the hashes, so both auditors must re-run and re-sign.
6. Both receipts clean → lead calls `plan_add`. taskflow writes `knowledge/reviews/<feature>-spec.md`.

### 6.7 Waivers (decided: A — any severity, only by the human)

The human may answer a ticket with "keep it as is" (a waiver), for any severity including BLOCKER.

- The lead records it with a harness tool `spec_waive(feature, code, path, reason, answerQuote)` right after the
  human's `ask_user` answer. One waiver = `{ code, path (dotted field path or step/api id), flowSha256, dbSha256,
  reason, answerQuote, by: "user", at }`, appended to `.agents/knowledge/decisions/<feature>-waivers.md`
  (committed, human-readable) and mirrored as JSON in `.agents/state/spec-waivers/<feature>.json`.
- A waiver matches a finding by `code + path` **and** the current hashes of both files. Any edit to either file
  expires every waiver for that feature; the auditors re-raise the finding and the human must confirm again.
- Checks, receipts and `spec_status` treat a matched finding as `waived`: still listed, not counted toward
  `blocked`. The PLAN.md header lists active waivers. The final review (`knowledge/reviews/<feature>-spec.md`) lists them too.
- Auditors cannot create waivers; only the harness tool, called by the lead role, can. A waiver the human never
  gave (a lead acting alone) is the same forgery class as §6.8 — out of scope, but visible in the decisions file.

### 6.8 Enforcement limits (stated, not hidden)

Agents have file tools, so a lead could write PLAN.md by hand. The gate is enforced by: `plan_add` refusing;
the plan board showing a red "spec not signed" banner when a PLAN.md has no matching receipts; the planner
prompt. Receipt files are written only by auditor servers. `spec_status` does not trust a receipt's verdict:
it **re-runs all deterministic checks itself** on the current files, so a hand-written "clean" receipt over a
conflicting spec still fails. What a receipt adds is proof that each auditor role ran; forging that by hand
(same user, same machine) is out of scope — no signing keys. *(my call)*

Per-role servers are wired for Claude and Codex CLIs in phase 1. A role on a custom/preset CLI (agy, grok) with
`mcp:` set fails config validation with a clear message; auditors are expected on Claude/Codex. *(my call)*

`.agents/` is kept as the project folder (human's design) even though Codex also reads `.agents/skills/`; the
design's own `skills/` folder there is compatible with that.

## 7. Testing

vitest, same style as crewmux. Fixtures in `test/fixtures/specs/` — one clean feature and one per conflict code
(e.g. the `namev2` example). Unit tests for parser, type comparison, Kahn, every check; server tests over the MCP
SDK in-memory transport; launcher tests that only the bound role gets the auditor servers. Existing crewmux tests
must still pass after the rename.

## 8. Left to the builder

Exact rename list (strings, paths, session prefix); error message wording; internal module layout under
`src/spec/` and `src/mcp-servers/`; YAML parse details (use the existing `yaml` package); how `plan_add` items
map to the existing plan board format; prompt text for the `taskflow` and `dba` roles.
