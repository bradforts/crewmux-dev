# Spec format and the spec gate

Before a feature gets a plan, its **flow** and its **data model** are written down in two files and checked by two
independent auditor agents. This page is the format of those files, every finding code, and the workflow.

```
.agents/knowledge/specs/<feature>/flow.md             written by the lead (planner role)
.agents/knowledge/specs/<feature>/db-relationship.md  written by the lead
.agents/artifacts/negotiations/<feature>.json         conflict tickets (taskflow + dba)
.agents/state/spec-receipts/<feature>.<role>.json     receipts (written only by the auditor servers)
.agents/state/spec-waivers/<feature>.json             waivers (mirror)
.agents/knowledge/decisions/<feature>-waivers.md      waivers, human-readable (committed)
.agents/knowledge/reviews/<feature>-spec.md           final review summary (taskflow)
.agents/plans/<feature>/PLAN.md                       the plan, written only by `plan_add`
```

`<feature>` matches `^[a-z0-9][a-z0-9-]{0,63}$`. `.agents/state/` and `.agents/artifacts/` are git-ignored;
`knowledge/` is committed. A working example: `test/fixtures/specs/clean/`.

## 1. Block grammar

Only fenced blocks whose info string is exactly `api`, `step` or `collection` (lowercase) are parsed; other fences
are prose (any language). Each block is YAML. An unknown key is a `SPEC_PARSE_ERROR`. flow.md must have at least one
`api` block and db-relationship.md at least one `collection` block. Close every fence: a fence left open is a
`SPEC_PARSE_ERROR`, never prose.

Field types (one mini-language for both files):

- scalars: `string number int bool date objectId decimal any`
- `ref(<collection>)`, arrays `T[]`, objects `{ a: T, b: T }`
- suffix `!` = required, suffix `?` = nullable
- API responses only: `computed(<expr>)`, `joined(<collection>.<field>)`, `transient` (not stored; explain in prose)
- collection fields may add `default=<value>` and, on a ref, `onDelete=cascade|restrict|nullify|keep`

### `api` (in flow.md)

````
```api
id: createTask
method: POST
path: /api/tasks/:projectId
collection: tasks          # the primary collection: fields are compared against it
op: create                 # create | read | update | delete | list
params:   { projectId: ref(projects)! }   # path params, compared like request fields
query:    {}               # query-string filters (read/list); must name existing fields
request:  { title: string!, assigneeId: ref(users)!, tags: string[] }
response: { _id: objectId, title: string, assigneeName: joined(users.name) }
sideEffects:               # other collections touched
  - { collection: users, op: update, fields: [taskCount] }
```
````

Path params and the request body together are the written fields of a create/update. One primary collection per
API; use `sideEffects` for counters and cascades.

### `step` (in flow.md)

````
```step
id: assign-task
after: [create-task]       # edges of the flow graph
uses: [createTask]         # api ids; empty only with `touchesData: false`
```
````

### `collection` (in db-relationship.md)

````
```collection
name: tasks
fields:
  _id: objectId!
  title: string!
  assigneeId: ref(users)! onDelete=restrict
  tags: string[]
  createdAt: date! default=now
indexes:
  - { keys: { assigneeId: 1 } }
```
````

### API summary table

`flow.md` ends with a table with exactly the columns `| id | method | path |`, one row per `api` block.

Fields are compared by **dotted path** (`address.city`, `items[].sku`); nested objects and arrays recurse.

## 2. Finding codes

Severity: BLOCKER and MAJOR stop the gate; MINOR is reported only. Every finding has a `path` (the key a waiver
matches on), both sides' `file:line` as evidence, and, for conflicts, a list of options for the human.
"cross" codes are run by both auditors from the same code; independence comes from two different agents reviewing and signing.

Each example shows the offending part only.

### SPEC_PARSE_ERROR (both, BLOCKER)
A block is not valid YAML, has an unknown key, an unknown type, or a duplicate id. A fence of any language is not
closed, or is left open before a spec block. A fence is written ```` ```API ```` (any case but lowercase). flow.md has no
`api` block, or db-relationship.md has no `collection` block. Path: `flow.md:<line>` or `db-relationship.md:<line>`.
A parse error cannot be waived (`spec_waive` refuses it): fix the file.
```api
id: broken
bogus: 1
```

### STEP_WITHOUT_API (taskflow, MAJOR)
A step with empty `uses` and no `touchesData: false`. Path: `step:assign-task`.
```step
id: assign-task
after: [create-task]
uses: []
```

### UNKNOWN_API_REF (taskflow, BLOCKER)
A step uses an api id that has no block. Path: `step:assign-task.uses.ghostApi`.
```step
id: assign-task
uses: [listTasks, ghostApi]
```

### FLOW_CYCLE (taskflow, BLOCKER)
Steps depend on each other in a loop (`after`). One finding per step in the cycle. Path: `step:loop-a`.
```step
id: loop-a
after: [loop-b]
uses: [listTasks]
```
```step
id: loop-b
after: [loop-a]
uses: [listTasks]
```

### UNREACHABLE_STEP (taskflow, MAJOR)
A step that cannot be reached from a start step (its `after` names a step that does not exist). Path: `step:lonely`.
```step
id: lonely
after: [ghost-step]
uses: [listTasks]
```

### API_SUMMARY_DRIFT (taskflow, MAJOR)
The summary table differs from the set of `api` blocks: a row missing, an extra row, or a different method/path.
Path: `summary:<id>`. Example: the block says `method: DELETE`, the table says:
```
| deleteUser | GET | /api/users/:id |
```
Option: sync the summary table to the api blocks.

### UNKNOWN_COLLECTION (both, BLOCKER)
An api `collection` is not in db-relationship.md. Path: `api:listTasks.collection`.
```api
id: listTasks
collection: taskz
```

### EXTRA_PAYLOAD_FIELD (cross, BLOCKER)
A request field of a create/update (or a `query` field) is not in the collection. Path: `api:createTask.request.namev2`.
```api
request: { title: string!, namev2: string }
```
Options: add the field to the collection / remove it from the API / mark it transient (not stored).

### MISSING_REQUIRED_DB_FIELD (cross, BLOCKER)
A collection field marked `!` with no default is absent from a create request. Path: `api:createTask.request.title`
(the API that omits it).
```api
request: { assigneeId: ref(users)!, tags: string[] }   # collection tasks requires title
```
Options: add it to the request / give it a default in db-relationship.md / say how the server generates it.

### UNBACKED_RESPONSE_FIELD (cross, MAJOR)
A response field that is not in the collection and is not `computed`, `joined` or `transient`. Path: `api:createTask.response.mood`.
```api
response: { _id: objectId, mood: string }
```
Options: add the field to the collection / mark it computed or joined in flow.md.

### TYPE_OR_CARDINALITY_MISMATCH (cross, BLOCKER)
The API and the collection disagree on a type: `T` vs `T[]`, `decimal` vs `number`, `ref(a)` vs `ref(b)`.
Path: `api:createTask.request.tags`.
```api
request: { tags: string }     # the collection has tags: string[]
```
Options: change the DB type / change the API type.

### DANGLING_REF (database, BLOCKER)
`ref(x)` or `joined(x.f)` where collection `x` or field `f` does not exist. Path: `collection:tasks.ownerId`.
```collection
name: tasks
fields:
  ownerId: ref(ghosts)
```

### ORPHAN_ON_DELETE (cross, BLOCKER)
An api with `op: delete` on X while some collection has `ref(X)` without `onDelete`. Path:
`api:deleteUser.delete(users)->tasks.assigneeId`.
```collection
name: tasks
fields:
  assigneeId: ref(users)!          # no onDelete, and deleteUser deletes users
```
Option: set `onDelete` on the referencing field.

### REF_WITHOUT_INDEX (database, MINOR)
A ref field that is not the first key of any index. Path: `collection:tasks.assigneeId`. Reported, never blocks.
```collection
name: tasks
fields:
  assigneeId: ref(users)! onDelete=restrict
# no indexes
```

### MISSING_ID (database, BLOCKER)
A collection without `_id`. Path: `collection:users._id`.
```collection
name: users
fields:
  name: string!
```

## 3. The workflow

Roles: the **lead** (`planner`, `spec.leadRole` in config.yaml), the **flow auditor** `taskflow` (claude, MCP server
`taskflow`) and the **DB auditor** `dba` (codex, MCP server `database`). The auditors have `autostart: false`:
`crewmux-leap open taskflow` and `crewmux-leap open dba`. Every agent's preamble says who is who.

1. The lead writes both files and sends `taskflow` the message `spec ready: <feature>`.
2. `taskflow` runs `spec_check`, tells `dba` `audit <feature>`, `dba` runs `db_spec_audit`. Every BLOCKER/MAJOR
   finding becomes a ticket in `negotiations/<feature>.json`.
3. Each auditor answers each ticket once per round (`spec_negotiation_respond` / `db_negotiation_respond`:
   a choice plus evidence). At most 2 rounds. If they agree, that is the recommended option; if not, both views go to the human.
4. `taskflow` calls `spec_synthesize_for_user` and sends the question to the lead. The lead asks the human with a
   **plain-text** `ask_user` question: every ticket as `1A/1B/1C ...`, the recommendation marked. The human answers
   in the terminal, e.g. `1A 2C`. (Not commit options: spec choices are not commits.)
5. The lead edits the files as answered. Any edit changes the file hashes, so both auditors re-run and re-sign.
6. Both receipts clean (`spec_receipt` / `db_spec_receipt`) and `spec_status` says clean: the lead calls
   `plan_add(feature, title, items)`, which writes `.agents/plans/<feature>/PLAN.md` and refuses otherwise.
   `taskflow` writes `knowledge/reviews/<feature>-spec.md`.

A receipt is `{ feature, role, flowSha256, dbSha256, findings, verdict: clean|blocked, issuedAt }`; hashes are over the
file bytes with line endings normalised to `\n`. `clean` = no BLOCKER and no MAJOR apart from waived findings.
A receipt only counts while both hashes equal the files now. `spec_status` does not trust a receipt: it re-runs all
checks itself.
The lead never audits its own spec: `roles.yaml` may not give the lead role (`spec.leadRole`) the `taskflow` or
`database` server, nor give one role both, and `spec_status` does not count a receipt signed by the lead role or two
receipts signed by the same role.

### Tools

| Server | Tools |
|---|---|
| `taskflow` | `spec_parse_flow`, `spec_check`, `spec_receipt`, `spec_negotiation_respond`, `spec_synthesize_for_user` |
| `database` | `db_spec_audit`, `db_spec_receipt`, `db_negotiation_respond` |
| harness (lead) | `spec_status`, `spec_waive`, `plan_add` |

## 4. Waivers

The human may answer a ticket with "keep it as is", for any severity including BLOCKER. Only the human decides:
auditors cannot waive; the lead records it right after the answer with
`spec_waive(feature, code, path, reason, answerQuote)`, quoting the human's own words.

- A waiver matches a finding by `code` + `path` **and** the current hashes of both files. Any edit to either file
  expires every waiver of that feature; the findings come back and the human must confirm again.
- A waived finding is still listed but does not count towards `blocked`. The PLAN.md header and the final review list active waivers.
- Waivers are appended to `.agents/knowledge/decisions/<feature>-waivers.md` (committed) and mirrored in `.agents/state/spec-waivers/<feature>.json`.

## 5. Limits

Agents have file tools, so a lead could write PLAN.md by hand. The gate is enforced by `plan_add` refusing, by the
plan board's red "spec not signed" banner on any `.agents/plans/<feature>/PLAN.md` while the spec is not clean, or
whose first-line `spec-gate` header (written by `plan_add`) is missing or names other file hashes or receipts, and by
the planner prompt. Forging an auditor's receipt by hand (same user, same machine) is out of scope: there are no signing keys.
