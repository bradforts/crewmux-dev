import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runChecks } from "../src/spec/checks.js";
import { OPTIONS } from "../src/spec/options.js";
import { parseDb, parseFlow } from "../src/spec/parse.js";
import type { Finding, FindingCode, Severity } from "../src/spec/types.js";

const read = (dir: string, file: string): string => readFileSync(join(import.meta.dirname, "fixtures/specs", dir, file), "utf8");
const flow = (dir: string, edit: (s: string) => string = (s) => s) => parseFlow(edit(read(dir, "flow.md")), "flow.md");
const db = (dir: string, edit: (s: string) => string = (s) => s) => parseDb(edit(read(dir, "db-relationship.md")), "db-relationship.md");
const run = (dir: string): Finding[] => runChecks(flow(dir), db(dir), "all");

const CASES: [FindingCode, string, Severity, string][] = [
  ["SPEC_PARSE_ERROR", "spec-parse-error", "BLOCKER", "flow.md:61"],
  ["STEP_WITHOUT_API", "step-without-api", "MAJOR", "step:assign-task"],
  ["UNKNOWN_API_REF", "unknown-api-ref", "BLOCKER", "step:assign-task.uses.ghostApi"],
  ["FLOW_CYCLE", "flow-cycle", "BLOCKER", "step:loop-a"],
  ["UNREACHABLE_STEP", "unreachable-step", "MAJOR", "step:lonely"],
  ["API_SUMMARY_DRIFT", "api-summary-drift", "MAJOR", "summary:deleteUser"],
  ["UNKNOWN_COLLECTION", "unknown-collection", "BLOCKER", "api:listTasks.collection"],
  ["EXTRA_PAYLOAD_FIELD", "extra-payload-field", "BLOCKER", "api:createTask.request.namev2"],
  ["MISSING_REQUIRED_DB_FIELD", "missing-required-db-field", "BLOCKER", "api:createTask.request.title"],
  ["UNBACKED_RESPONSE_FIELD", "unbacked-response-field", "MAJOR", "api:createTask.response.mood"],
  ["TYPE_OR_CARDINALITY_MISMATCH", "type-or-cardinality-mismatch", "BLOCKER", "api:createTask.request.tags"],
  ["DANGLING_REF", "dangling-ref", "BLOCKER", "collection:tasks.ownerId"],
  ["ORPHAN_ON_DELETE", "orphan-on-delete", "BLOCKER", "api:deleteUser.delete(users)->tasks.assigneeId"],
  ["REF_WITHOUT_INDEX", "ref-without-index", "MINOR", "collection:tasks.assigneeId"],
  ["MISSING_ID", "missing-id", "BLOCKER", "collection:users._id"],
];

describe("spec checks", () => {
  for (const [code, dir, severity, path] of CASES) {
    it(`${code} — ${dir}`, () => {
      const fs = run(dir);
      expect(fs).toContainEqual(expect.objectContaining({ code, severity, path }));
      if (code !== "SPEC_PARSE_ERROR") expect(fs.find((f) => f.code === code)!.options).toEqual(OPTIONS[code]);
    });
  }

  it("EXTRA_PAYLOAD_FIELD carries both sides as evidence", () => {
    const f = run("extra-payload-field").find((x) => x.code === "EXTRA_PAYLOAD_FIELD")!;
    expect(f.evidence).toHaveLength(2);
    expect(f.evidence.map((e) => e.file).sort()).toEqual(["db-relationship.md", "flow.md"]);
    expect(f.options).toEqual(["add the field to the collection", "remove it from the API", "mark it transient (not stored)"]);
  });

  it("clean fixture → only MINOR or nothing", () => {
    expect(run("clean").filter((f) => f.severity !== "MINOR")).toEqual([]);
  });

  // Known co-occurrences: none. Every fixture yields exactly its own non-MINOR code (REF_WITHOUT_INDEX is MINOR).
  const CO_OCCURRING: Partial<Record<FindingCode, FindingCode[]>> = {};
  it("each per-code fixture yields exactly its code among non-MINOR findings", () => {
    for (const [code, dir, severity] of CASES) {
      const codes = new Set(run(dir).filter((f) => f.severity !== "MINOR").map((f) => f.code));
      const expected = new Set<FindingCode>(severity === "MINOR" ? [] : [code, ...(CO_OCCURRING[code] ?? [])]);
      expect(codes, dir).toEqual(expected);
    }
  });

  it("no two findings share code+path in any fixture", () => {
    for (const [, dir] of [...CASES, ["", "clean"]]) {
      const keys = run(dir!).map((f) => `${f.code} ${f.path}`);
      expect(new Set(keys).size, dir).toBe(keys.length);
    }
  });

  it("ORPHAN_ON_DELETE also fires for sideEffects with op delete", () => {
    const fs = runChecks(
      flow("clean", (s) => s.replace("fields: [taskCount] }", "fields: [taskCount] }\n  - { collection: tasks, op: delete, fields: [] }")),
      db("clean", (s) => `${s}\n\`\`\`collection\nname: comments\nfields:\n  _id: objectId!\n  taskId: ref(tasks)!\nindexes:\n  - { keys: { taskId: 1 } }\n\`\`\`\n`),
      "all",
    );
    const o = fs.filter((f) => f.code === "ORPHAN_ON_DELETE");
    expect(o.map((f) => f.path)).toEqual(["api:createTask.delete(tasks)->comments.taskId"]);
    expect(o[0]!.evidence.map((e) => e.file).sort()).toEqual(["db-relationship.md", "flow.md"]);
  });

  it("query fields missing from the collection use query-specific options", () => {
    const fs = runChecks(flow("clean", (s) => s.replace("query: { assigneeId: ref(users) }", "query: { assigneeId: ref(users), nope: string }")), db("clean"), "all");
    const f = fs.find((x) => x.code === "EXTRA_PAYLOAD_FIELD")!;
    expect(f.path).toBe("api:listTasks.query.nope");
    expect(f.options).toEqual(["remove the filter from the query", "add the field to the collection"]);
  });

  it("joined(x.f) with missing field carries db evidence", () => {
    const fs = runChecks(flow("clean", (s) => s.replace("joined(users.name)", "joined(users.nick)")), db("clean"), "all");
    expect(fs.find((x) => x.code === "DANGLING_REF")!.evidence).toHaveLength(2);
  });

  it("a step downstream of a cycle is not FLOW_CYCLE", () => {
    const fs = runChecks(flow("flow-cycle", (s) => `${s}\n\`\`\`step\nid: after-loop\nafter: [loop-b]\nuses: [listTasks]\n\`\`\`\n`), db("flow-cycle"), "all");
    expect(fs.filter((f) => f.code === "FLOW_CYCLE").map((f) => f.path).sort()).toEqual(["step:loop-a", "step:loop-b"]);
  });

  it("scope taskflow excludes database-only codes; database excludes taskflow-only", () => {
    const f = flow("ref-without-index");
    const d = db("ref-without-index");
    expect(runChecks(f, d, "taskflow").map((x) => x.code)).not.toContain("REF_WITHOUT_INDEX");
    expect(runChecks(f, d, "database").map((x) => x.code)).toContain("REF_WITHOUT_INDEX");
    const sf = flow("step-without-api");
    const sd = db("step-without-api");
    expect(runChecks(sf, sd, "database").map((x) => x.code)).not.toContain("STEP_WITHOUT_API");
    expect(runChecks(sf, sd, "taskflow").map((x) => x.code)).toContain("STEP_WITHOUT_API");
    const x = flow("extra-payload-field");
    expect(runChecks(x, db("extra-payload-field"), "database").map((y) => y.code)).toContain("EXTRA_PAYLOAD_FIELD");
  });

  it("parse errors come first, then BLOCKER before MAJOR before MINOR, then by path", () => {
    const fs = runChecks(
      flow("spec-parse-error", (s) => s.replace("tags: string[] }", "tags: string[], zz: string, aa: string }")),
      db("ref-without-index"),
      "all",
    );
    expect(fs[0]!.code).toBe("SPEC_PARSE_ERROR");
    const rest = fs.slice(1);
    const rank = { BLOCKER: 0, MAJOR: 1, MINOR: 2 };
    const key = (f: Finding): string => `${rank[f.severity]}|${f.path}`;
    expect(rest.map(key)).toEqual(rest.map(key).sort());
    expect(rest.map((f) => f.path)).toContain("api:createTask.request.aa");
    expect(rest.at(-1)!.severity).toBe("MINOR");
  });

  it("decimal vs number is a mismatch", () => {
    const fs = runChecks(
      flow("clean", (s) => s.replace("tags: string[] }", "tags: string[], price: decimal }")),
      db("clean", (s) => s.replace("  tags: string[]", "  tags: string[]\n  price: number")),
      "all",
    );
    expect(fs).toContainEqual(expect.objectContaining({ code: "TYPE_OR_CARDINALITY_MISMATCH", path: "api:createTask.request.price" }));
  });

  it("string vs string[] is a mismatch; ref(a) vs ref(b) too", () => {
    const fs = run("type-or-cardinality-mismatch");
    expect(fs.filter((f) => f.code === "TYPE_OR_CARDINALITY_MISMATCH").map((f) => f.path)).toEqual(["api:createTask.request.tags"]);
    const refs = runChecks(flow("clean", (s) => s.replace("assigneeId: ref(users)!, tags", "assigneeId: ref(tasks)!, tags")), db("clean"), "all");
    expect(refs).toContainEqual(expect.objectContaining({ code: "TYPE_OR_CARDINALITY_MISMATCH", path: "api:createTask.request.assigneeId" }));
  });

  it("nested items[].sku extra field", () => {
    const fs = runChecks(
      flow("clean", (s) => s.replace("tags: string[] }", "tags: string[], items: { sku: string, qty: int }[] }")),
      db("clean", (s) => s.replace("  tags: string[]", "  tags: string[]\n  items: { qty: int }[]")),
      "all",
    );
    expect(fs.filter((f) => f.code === "EXTRA_PAYLOAD_FIELD").map((f) => f.path)).toEqual(["api:createTask.request.items[].sku"]);
  });

  it("FLOW_CYCLE reports only steps in the cycle", () => {
    const cyc = run("flow-cycle").filter((f) => f.code === "FLOW_CYCLE");
    expect(cyc.map((f) => f.path).sort()).toEqual(["step:loop-a", "step:loop-b"]);
    expect(run("flow-cycle").filter((f) => f.code === "UNREACHABLE_STEP")).toEqual([]);
  });

  it("API_SUMMARY_DRIFT covers missing and extra rows", () => {
    const fs = runChecks(flow("clean", (s) => s.replace("| listTasks | GET | /api/tasks |", "| ghost | GET | /g |")), db("clean"), "all");
    expect(fs.filter((f) => f.code === "API_SUMMARY_DRIFT").map((f) => f.path).sort()).toEqual(["summary:ghost", "summary:listTasks"]);
  });

  it("params named id map to _id; sideEffects fields must exist", () => {
    const ok = runChecks(flow("clean", (s) => s.replace("params: { _id: objectId! }", "params: { id: objectId! }")), db("clean"), "all");
    expect(ok.filter((f) => f.severity !== "MINOR")).toEqual([]);
    const bad = runChecks(flow("clean", (s) => s.replace("fields: [taskCount]", "fields: [nope]")), db("clean"), "all");
    expect(bad).toContainEqual(expect.objectContaining({ code: "DANGLING_REF", path: "api:createTask.sideEffects.users.nope" }));
  });
});
