import { OPTIONS } from "./options.js";
import type { ApiBlock, CollectionBlock, DbSpec, Evidence, Field, FieldType, Finding, FindingCode, FlowSpec, Owner, Severity, StepBlock } from "./types.js";

/**
 * Paths must be unique per problem (waivers match on code+path). Formats: api:<id>.<section>.<dotted>, api:<id>.collection,
 * api:<id>.sideEffects.<coll>[.<field>], step:<id>[.uses.<apiId>], summary:<id>, collection:<name>.<dotted>,
 * ORPHAN_ON_DELETE api:<id>.delete(<deletedCollection>)-><referencer>.<dotted> (one per deleting api/sideEffect and referencing field),
 * MISSING_REQUIRED_DB_FIELD api:<id>.request.<field> (the api that omits it).
 */
const QUERY_OPTIONS = ["remove the filter from the query", "add the field to the collection"];
const RULES: Record<FindingCode, { owner: Owner; severity: Severity }> = {
  SPEC_PARSE_ERROR: { owner: "both", severity: "BLOCKER" },
  STEP_WITHOUT_API: { owner: "taskflow", severity: "MAJOR" },
  UNKNOWN_API_REF: { owner: "taskflow", severity: "BLOCKER" },
  FLOW_CYCLE: { owner: "taskflow", severity: "BLOCKER" },
  UNREACHABLE_STEP: { owner: "taskflow", severity: "MAJOR" },
  API_SUMMARY_DRIFT: { owner: "taskflow", severity: "MAJOR" },
  UNKNOWN_COLLECTION: { owner: "both", severity: "BLOCKER" },
  EXTRA_PAYLOAD_FIELD: { owner: "cross", severity: "BLOCKER" },
  MISSING_REQUIRED_DB_FIELD: { owner: "cross", severity: "BLOCKER" },
  UNBACKED_RESPONSE_FIELD: { owner: "cross", severity: "MAJOR" },
  TYPE_OR_CARDINALITY_MISMATCH: { owner: "cross", severity: "BLOCKER" },
  DANGLING_REF: { owner: "database", severity: "BLOCKER" },
  ORPHAN_ON_DELETE: { owner: "cross", severity: "BLOCKER" },
  REF_WITHOUT_INDEX: { owner: "database", severity: "MINOR" },
  MISSING_ID: { owner: "database", severity: "BLOCKER" },
};

const finding = (code: FindingCode, path: string, message: string, evidence: Evidence[], options: string[] = OPTIONS[code]): Finding => ({
  code,
  ...RULES[code],
  path,
  message,
  evidence,
  options,
});

type Fields = Record<string, Field>;
type Base = Exclude<FieldType, { kind: "array" }>;

/** Strip array wrappers: `T[][]` → depth 2, base T. */
function unwrap(t: FieldType): { depth: number; base: Base } {
  let depth = 0;
  while (t.kind === "array") {
    depth++;
    t = t.of;
  }
  return { depth, base: t };
}

/** Comparable signature of a base type; undefined for response-only kinds that are never compared. */
function signature(b: Base): string | undefined {
  switch (b.kind) {
    case "scalar":
      return b.name;
    case "ref":
      return `ref(${b.collection})`;
    case "object":
      return "object";
    default:
      return undefined;
  }
}

/** Visit every field (recursing into objects, `[]` marking array hops) with its dotted path. */
function walkFields(fields: Fields, prefix: string, visit: (path: string, field: Field, base: Base) => void): void {
  for (const [name, field] of Object.entries(fields)) {
    const { depth, base } = unwrap(field.type);
    const path = prefix + name;
    visit(path, field, base);
    if (base.kind === "object") walkFields(base.fields, `${path}${"[]".repeat(depth)}.`, visit);
  }
}

// ---------------------------------------------------------------- flow

function findCycleMembers(steps: StepBlock[], next: Map<string, string[]>): Set<string> {
  const indegree = new Map(steps.map((s) => [s.id, 0]));
  for (const targets of next.values()) for (const t of targets) indegree.set(t, indegree.get(t)! + 1);
  const queue = steps.filter((s) => indegree.get(s.id) === 0).map((s) => s.id);
  while (queue.length > 0) {
    for (const t of next.get(queue.pop()!)!) {
      indegree.set(t, indegree.get(t)! - 1);
      if (indegree.get(t) === 0) queue.push(t);
    }
  }
  const remaining = new Set(steps.filter((s) => indegree.get(s.id)! > 0).map((s) => s.id));
  // Kahn leftovers also include steps merely downstream of a cycle: keep those that can reach themselves.
  const reachesSelf = (start: string): boolean => {
    const seen = new Set<string>();
    const stack = [...next.get(start)!];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (n === start) return true;
      if (seen.has(n) || !remaining.has(n)) continue;
      seen.add(n);
      stack.push(...next.get(n)!);
    }
    return false;
  };
  return new Set([...remaining].filter(reachesSelf));
}

function checkSteps(flow: FlowSpec): Finding[] {
  const out: Finding[] = [];
  const apiIds = new Set(flow.apis.map((a) => a.id));
  const at = (line: number): Evidence[] => [{ file: flow.file, line }];
  for (const s of flow.steps) {
    if (s.uses.length === 0 && s.touchesData) out.push(finding("STEP_WITHOUT_API", `step:${s.id}`, `step "${s.id}" uses no api and does not declare touchesData: false`, at(s.line)));
    for (const u of s.uses.filter((x) => !apiIds.has(x))) out.push(finding("UNKNOWN_API_REF", `step:${s.id}.uses.${u}`, `step "${s.id}" uses api "${u}" which has no api block`, at(s.line)));
  }
  const ids = new Set(flow.steps.map((s) => s.id));
  const next = new Map(flow.steps.map((s) => [s.id, [] as string[]]));
  for (const s of flow.steps) for (const a of s.after) if (ids.has(a)) next.get(a)!.push(s.id);
  const cyclic = findCycleMembers(flow.steps, next);
  for (const s of flow.steps.filter((x) => cyclic.has(x.id))) out.push(finding("FLOW_CYCLE", `step:${s.id}`, `step "${s.id}" is part of a cycle in "after"`, at(s.line)));
  const seen = new Set<string>();
  const queue = flow.steps.filter((s) => s.after.length === 0).map((s) => s.id);
  while (queue.length > 0) {
    const n = queue.pop()!;
    if (seen.has(n)) continue;
    seen.add(n);
    queue.push(...next.get(n)!);
  }
  for (const s of flow.steps.filter((x) => !seen.has(x.id))) out.push(finding("UNREACHABLE_STEP", `step:${s.id}`, `step "${s.id}" cannot be reached from any step without "after"`, at(s.line)));
  return out;
}

function checkSummary(flow: FlowSpec): Finding[] {
  const out: Finding[] = [];
  const rows = new Map((flow.summary ?? []).map((r) => [r.id, r]));
  const apis = new Map(flow.apis.map((a) => [a.id, a]));
  for (const a of flow.apis) {
    const r = rows.get(a.id);
    if (!r) {
      out.push(finding("API_SUMMARY_DRIFT", `summary:${a.id}`, `api "${a.id}" is missing from the API summary table`, [{ file: flow.file, line: a.line }]));
    } else if (r.method !== a.method || r.path !== a.path) {
      out.push(finding("API_SUMMARY_DRIFT", `summary:${a.id}`, `summary row for "${a.id}" says ${r.method} ${r.path}, api block says ${a.method} ${a.path}`, [{ file: flow.file, line: a.line }, { file: flow.file, line: r.line }]));
    }
  }
  for (const r of rows.values()) {
    if (!apis.has(r.id)) out.push(finding("API_SUMMARY_DRIFT", `summary:${r.id}`, `summary row "${r.id}" has no api block`, [{ file: flow.file, line: r.line }]));
  }
  return out;
}

export function checkFlow(flow: FlowSpec): Finding[] {
  return [...checkSteps(flow), ...checkSummary(flow)];
}

// ---------------------------------------------------------------- db

export function checkDb(db: DbSpec): Finding[] {
  const out: Finding[] = [];
  const names = new Set(db.collections.map((c) => c.name));
  for (const c of db.collections) {
    const evidence = (line: number): Evidence[] => [{ file: db.file, line }];
    if (!c.fields._id) out.push(finding("MISSING_ID", `collection:${c.name}._id`, `collection "${c.name}" has no _id field`, evidence(c.line)));
    const indexed = new Set(c.indexes.map((i) => Object.keys(i.keys)[0]));
    walkFields(c.fields, "", (path, field, base) => {
      if (base.kind !== "ref") return;
      if (!names.has(base.collection)) out.push(finding("DANGLING_REF", `collection:${c.name}.${path}`, `${c.name}.${path} references unknown collection "${base.collection}"`, evidence(field.line)));
      if (!indexed.has(path.replace(/\[\]/g, ""))) out.push(finding("REF_WITHOUT_INDEX", `collection:${c.name}.${path}`, `ref field ${c.name}.${path} is not the first key of any index`, evidence(field.line)));
    });
  }
  return out;
}

// ---------------------------------------------------------------- cross

type Section = "params" | "query" | "request" | "response";

interface Side {
  flow: FlowSpec;
  db: DbSpec;
  api: ApiBlock;
  coll: CollectionBlock;
  out: Finding[];
}

function compareFields(s: Side, section: Section, apiFields: Fields, dbFields: Fields, apiPrefix: string, dbLine: number, top: boolean): void {
  const { api, coll } = s;
  const written = api.op === "create" || api.op === "update";
  for (const [name, field] of Object.entries(apiFields)) {
    const { depth, base } = unwrap(field.type);
    const sig = signature(base);
    if (sig === undefined) continue; // computed / joined / transient
    const path = apiPrefix + name;
    const apiPath = `api:${api.id}.${section}.${path}`;
    const dbName = top && section === "params" && name === "id" && !dbFields.id ? "_id" : name;
    const dbField = dbFields[dbName];
    const evidence = (extra?: Field): Evidence[] => [{ file: s.flow.file, line: field.line }, { file: s.db.file, line: extra?.line ?? dbLine }];
    if (!dbField) {
      if (section === "response") s.out.push(finding("UNBACKED_RESPONSE_FIELD", apiPath, `response field ${path} of ${api.id} is not in collection "${coll.name}" and not computed/joined/transient`, evidence()));
      else if (section === "query") s.out.push(finding("EXTRA_PAYLOAD_FIELD", apiPath, `query field ${path} of ${api.id} is not in collection "${coll.name}"`, evidence(), QUERY_OPTIONS));
      else if (written && (section === "request" || section === "params")) s.out.push(finding("EXTRA_PAYLOAD_FIELD", apiPath, `${section} field ${path} of ${api.id} is not in collection "${coll.name}"`, evidence()));
      continue;
    }
    const d = unwrap(dbField.type);
    if (depth !== d.depth || sig !== signature(d.base)) {
      s.out.push(finding("TYPE_OR_CARDINALITY_MISMATCH", apiPath, `${api.id} ${section} field ${path} is ${show(field.type)} but ${coll.name}.${dbName} is ${show(dbField.type)}`, evidence(dbField)));
    } else if (base.kind === "object" && d.base.kind === "object") {
      compareFields(s, section, base.fields, d.base.fields, `${path}${"[]".repeat(depth)}.`, dbField.line, false);
    }
  }
}

function show(t: FieldType): string {
  const { depth, base } = unwrap(t);
  return `${signature(base) ?? base.kind}${"[]".repeat(depth)}`;
}

function checkApiRefs(flow: FlowSpec, db: DbSpec, api: ApiBlock, out: Finding[]): void {
  for (const section of ["params", "query", "request", "response"] as const) {
    walkFields(api[section], "", (path, field, base) => {
      const where = `api:${api.id}.${section}.${path}`;
      const ev = [{ file: flow.file, line: field.line }];
      if (base.kind === "ref" && !db.collections.some((c) => c.name === base.collection)) out.push(finding("DANGLING_REF", where, `${path} references unknown collection "${base.collection}"`, ev));
      if (base.kind === "joined") {
        const target = db.collections.find((c) => c.name === base.collection);
        if (!target?.fields[base.field]) out.push(finding("DANGLING_REF", where, `joined(${base.collection}.${base.field}) does not exist`, target ? [...ev, { file: db.file, line: target.line }] : ev));
      }
    });
  }
}

function checkSideEffects(flow: FlowSpec, db: DbSpec, api: ApiBlock, out: Finding[]): void {
  for (const se of api.sideEffects) {
    const target = db.collections.find((c) => c.name === se.collection);
    const ev = [{ file: flow.file, line: api.line }];
    if (!target) {
      out.push(finding("UNKNOWN_COLLECTION", `api:${api.id}.sideEffects.${se.collection}`, `sideEffect collection "${se.collection}" is not in ${db.file}`, ev));
      continue;
    }
    for (const f of se.fields.filter((x) => !target.fields[x])) {
      out.push(finding("DANGLING_REF", `api:${api.id}.sideEffects.${se.collection}.${f}`, `sideEffect field ${se.collection}.${f} does not exist`, [...ev, { file: db.file, line: target.line }]));
    }
  }
}

function checkMissingRequired(s: Side): void {
  const { api, coll } = s;
  if (api.op !== "create") return;
  const supplied = new Set([...Object.keys(api.params), ...Object.keys(api.request)].map((n) => (n === "id" && !coll.fields.id ? "_id" : n)));
  for (const [name, f] of Object.entries(coll.fields)) {
    if (!f.required || f.default !== undefined || name === "_id" || supplied.has(name)) continue;
    s.out.push(finding("MISSING_REQUIRED_DB_FIELD", `api:${api.id}.request.${name}`, `required field ${coll.name}.${name} has no default and is absent from the request of ${api.id}`, [{ file: s.db.file, line: f.line }, { file: s.flow.file, line: api.line }]));
  }
}

/** Deleting X (the api's own op or a `sideEffects` delete) orphans every `ref(X)` field lacking onDelete. */
function checkOrphans(flow: FlowSpec, db: DbSpec, api: ApiBlock, out: Finding[]): void {
  const targets = new Set(api.sideEffects.filter((se) => se.op === "delete").map((se) => se.collection));
  if (api.op === "delete") targets.add(api.collection);
  for (const target of [...targets].filter((t) => db.collections.some((c) => c.name === t))) {
    for (const c of db.collections) {
      walkFields(c.fields, "", (path, field, base) => {
        if (base.kind !== "ref" || base.collection !== target || field.onDelete) return;
        out.push(finding("ORPHAN_ON_DELETE", `api:${api.id}.delete(${target})->${c.name}.${path}`, `${api.id} deletes ${target} but ${c.name}.${path} references it without onDelete`, [{ file: flow.file, line: api.line }, { file: db.file, line: field.line }]));
      });
    }
  }
}

export function checkCross(flow: FlowSpec, db: DbSpec): Finding[] {
  const out: Finding[] = [];
  for (const api of flow.apis) {
    checkApiRefs(flow, db, api, out);
    checkSideEffects(flow, db, api, out);
    checkOrphans(flow, db, api, out);
    const coll = db.collections.find((c) => c.name === api.collection);
    if (!coll) {
      out.push(finding("UNKNOWN_COLLECTION", `api:${api.id}.collection`, `api ${api.id} uses collection "${api.collection}" which is not in ${db.file}`, [{ file: flow.file, line: api.line }]));
      continue;
    }
    const side: Side = { flow, db, api, coll, out };
    for (const section of ["params", "query", "request", "response"] as const) compareFields(side, section, api[section], coll.fields, "", coll.line, true);
    checkMissingRequired(side);
  }
  return out;
}

// ---------------------------------------------------------------- entry

const RANK: Record<Severity, number> = { BLOCKER: 0, MAJOR: 1, MINOR: 2 };
const OWNERS: Record<"taskflow" | "database", Owner[]> = { taskflow: ["taskflow", "cross", "both"], database: ["database", "cross", "both"] };

/** Parse errors first, then findings by severity and path; `scope` keeps one server's share of the checks. */
export function runChecks(flow: FlowSpec, db: DbSpec, scope: "taskflow" | "database" | "all"): Finding[] {
  const keep = (f: Finding): boolean => scope === "all" || OWNERS[scope].includes(f.owner);
  const errors = [...flow.errors, ...db.errors].filter(keep);
  const findings = [...checkFlow(flow), ...checkDb(db), ...checkCross(flow, db)].filter(keep);
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return [...errors, ...findings];
}
