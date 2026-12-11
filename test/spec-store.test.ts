import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runChecks } from "../src/spec/checks.js";
import type { Finding } from "../src/spec/types.js";
import { specStatus } from "../src/spec/status.js";
import { addWaiver, assertFeature, applyWaivers, fileHash, loadSpec, readReceipt, readWaivers, specPaths, writeReceipt, type Auditor, type Waiver } from "../src/spec/store.js";

const FIX = join(import.meta.dirname, "fixtures/specs");
let agents: string;
beforeEach(() => {
  agents = mkdtempSync(join(tmpdir(), "spec-store-"));
});
afterEach(() => rmSync(agents, { recursive: true, force: true }));

const install = (fixture: string, feature = "feat"): ReturnType<typeof specPaths> => {
  const p = specPaths(agents, feature);
  mkdirSync(p.dir, { recursive: true });
  cpSync(join(FIX, fixture, "flow.md"), p.flow);
  cpSync(join(FIX, fixture, "db-relationship.md"), p.db);
  return p;
};
const receipt = (auditor: Auditor, feature = "feat") => {
  const s = loadSpec(agents, feature);
  return writeReceipt(agents, { feature, auditor, role: auditor, flowSha256: s.flowSha256!, dbSha256: s.dbSha256!, findings: [], verdict: "clean" });
};

describe("spec store", () => {
  it("hash ignores CRLF", () => {
    const lf = join(agents, "lf.md");
    const crlf = join(agents, "crlf.md");
    writeFileSync(lf, "a\nb\n");
    writeFileSync(crlf, "a\r\nb\r\n");
    expect(fileHash(lf)).toBe(fileHash(crlf));
    expect(fileHash(join(agents, "none.md"))).toBeUndefined();
  });

  it("hash is over bytes: files differing only in invalid UTF-8 bytes hash differently", () => {
    const a = join(agents, "a.md");
    const b = join(agents, "b.md");
    writeFileSync(a, Buffer.from([0x61, 0xff, 0x0d, 0x0a]));
    writeFileSync(b, Buffer.from([0x61, 0xfe, 0x0d, 0x0a]));
    expect(fileHash(a)).not.toBe(fileHash(b));
    writeFileSync(b, Buffer.from([0x61, 0xff, 0x0a]));
    expect(fileHash(a)).toBe(fileHash(b));
  });

  it("rejects bad feature names", () => {
    expect(() => assertFeature("../x")).toThrow(/invalid feature name/);
    expect(() => assertFeature("Ok")).toThrow(/invalid feature name/);
    expect(() => assertFeature("ok-1")).not.toThrow();
  });

  it("only flow.md exists → SPEC_PARSE_ERROR db-relationship.md missing, not clean", () => {
    const p = install("clean");
    rmSync(p.db);
    const s = loadSpec(agents, "feat");
    expect(s.dbSha256).toBeUndefined();
    expect(s.db.errors[0]).toMatchObject({ code: "SPEC_PARSE_ERROR", severity: "BLOCKER", owner: "both", message: "db-relationship.md missing" });
    const st = specStatus(agents, "feat");
    expect(st.clean).toBe(false);
    expect(st.findings.some((f) => f.message === "db-relationship.md missing")).toBe(true);
  });

  it("both receipts clean and fresh → clean", () => {
    install("clean");
    receipt("taskflow");
    receipt("database");
    const st = specStatus(agents, "feat");
    expect(st.reasons).toEqual([]);
    expect(st.clean).toBe(true);
    expect(readReceipt(agents, "feat", "taskflow")?.id).toBeTruthy();
  });

  it("receipts on different versions → not clean, names the stale one", () => {
    const p = install("clean");
    receipt("taskflow");
    writeFileSync(p.db, readFileSync(p.db, "utf8") + "\n<!-- edit -->\n");
    receipt("database");
    const st = specStatus(agents, "feat");
    expect(st.clean).toBe(false);
    expect(st.reasons).toContain("taskflow receipt is for an older db-relationship.md");
    expect(st.reasons).not.toContain("database receipt is for an older db-relationship.md");
    expect(st.reasons).toHaveLength(1);
  });

  it.each([
    ["prose only", "# Flow\n\nnothing here\n", "# DB\n"],
    ["uppercase fences", "```API\nid: a\n```\n", "```COLLECTION\nname: c\n```\n"],
    ["yaml fences", "```yaml\nid: a\n```\n", "```yaml\nname: c\n```\n"],
    ["unterminated fence", "```ts\nconst a = 1;\n", "```sql\n"],
  ])("a spec the parser does not understand (%s) never becomes clean, even with clean receipts", (_name, flow, db) => {
    const p = install("clean");
    writeFileSync(p.flow, flow);
    writeFileSync(p.db, db);
    receipt("taskflow");
    receipt("database");
    const st = specStatus(agents, "feat");
    expect(st.clean).toBe(false);
    expect(st.findings.filter((f) => f.code === "SPEC_PARSE_ERROR" && !f.waived).length).toBeGreaterThanOrEqual(2);
  });

  it("both receipts signed by the same role -> not clean, the reason names the role", () => {
    install("clean");
    const s = loadSpec(agents, "feat");
    for (const auditor of ["taskflow", "database"] as const) {
      writeReceipt(agents, { feature: "feat", auditor, role: "auditor", flowSha256: s.flowSha256!, dbSha256: s.dbSha256!, findings: [], verdict: "clean" });
    }
    const st = specStatus(agents, "feat");
    expect(st.clean).toBe(false);
    expect(st.reasons).toEqual(['taskflow and database receipts were both signed by role "auditor" — the two auditors must be different roles']);
  });

  it("a receipt signed by the lead role -> not clean, the reason names it", () => {
    install("clean");
    const s = loadSpec(agents, "feat");
    writeReceipt(agents, { feature: "feat", auditor: "taskflow", role: "planner", flowSha256: s.flowSha256!, dbSha256: s.dbSha256!, findings: [], verdict: "clean" });
    receipt("database");
    expect(specStatus(agents, "feat").clean).toBe(true); // no lead given: only the same-role rule applies
    const st = specStatus(agents, "feat", { leadRole: "planner" });
    expect(st.clean).toBe(false);
    expect(st.reasons).toEqual(['taskflow receipt was signed by the lead role "planner"']);
  });

  it("missing receipt is reported", () => {
    install("clean");
    receipt("database");
    expect(specStatus(agents, "feat").reasons).toContain("no taskflow receipt");
  });

  it("hand-written clean receipt over a conflicting spec → not clean", () => {
    install("extra-payload-field");
    receipt("taskflow");
    receipt("database");
    const st = specStatus(agents, "feat");
    expect(st.clean).toBe(false);
    expect(st.reasons.some((r) => /unwaived BLOCKER\/MAJOR findings/.test(r))).toBe(true);
  });

  it("waiver removes a finding from the count until a file changes", () => {
    const p = install("extra-payload-field");
    const s = loadSpec(agents, "feat");
    const f = runChecks(s.flow, s.db, "all").find((x) => x.code === "EXTRA_PAYLOAD_FIELD")!;
    addWaiver(agents, "feat", { code: f.code, path: f.path, flowSha256: s.flowSha256!, dbSha256: s.dbSha256!, reason: "ok", answerQuote: "ship it" });
    receipt("taskflow");
    receipt("database");
    expect(specStatus(agents, "feat").clean).toBe(true);
    expect(readWaivers(agents, "feat")).toHaveLength(1);
    writeFileSync(p.flow, readFileSync(p.flow, "utf8") + "\n<!-- edit -->\n");
    const st = specStatus(agents, "feat");
    expect(st.clean).toBe(false);
    expect(st.findings.find((x) => x.code === "EXTRA_PAYLOAD_FIELD")?.waived).toBe(false);
  });

  it("applyWaivers needs code, path and both hashes", () => {
    const f: Finding = { code: "MISSING_ID", severity: "BLOCKER", owner: "database", path: "p", message: "m", evidence: [], options: [] };
    const w: Waiver = { code: "MISSING_ID", path: "p", flowSha256: "a", dbSha256: "b", reason: "r", answerQuote: "q", by: "user", at: 1 };
    expect(applyWaivers([f], [w], { flowSha256: "a", dbSha256: "b" })[0]!.waived).toBe(true);
    expect(applyWaivers([f], [w], { flowSha256: "a", dbSha256: "c" })[0]!.waived).toBe(false);
    expect(applyWaivers([f], [{ ...w, path: "x" }], { flowSha256: "a", dbSha256: "b" })[0]!.waived).toBe(false);
  });

  it("addWaiver appends the decisions line", () => {
    install("clean");
    const w = addWaiver(agents, "feat", { code: "MISSING_ID", path: "collection:users._id", flowSha256: "abcdef1234", dbSha256: "1234567890", reason: "legacy", answerQuote: "fine" }, () => Date.UTC(2026, 11, 11));
    expect(w).toMatchObject({ by: "user", at: Date.UTC(2026, 11, 11) });
    addWaiver(agents, "feat", { code: "MISSING_ID", path: "collection:users._id", flowSha256: "abcdef1234", dbSha256: "1234567890", reason: "legacy", answerQuote: "fine" });
    const md = readFileSync(join(agents, "knowledge/decisions/feat-waivers.md"), "utf8");
    expect(md.split("\n")[0]).toBe('- 2026-12-11 · MISSING_ID · collection:users._id · reason: legacy · user said: "fine" · flow abcdef12 db 12345678');
    expect(md.trim().split("\n")).toHaveLength(2);
    expect(readWaivers(agents, "feat")).toHaveLength(2);
  });

  it("decisions line collapses newlines in reason and quote", () => {
    addWaiver(agents, "feat", { code: "MISSING_ID", path: "p", flowSha256: "a", dbSha256: "b", reason: "l1\nl2", answerQuote: "q1\r\nq2" });
    const md = readFileSync(join(agents, "knowledge/decisions/feat-waivers.md"), "utf8");
    expect(md.trim().split("\n")).toHaveLength(1);
    expect(md).toContain('reason: l1 l2 · user said: "q1 q2"');
  });

  it.each(["{not json", '{"a":1}', "[null]", "[{}]", '[{"code":"MISSING_ID","path":"p","flowSha256":"a","dbSha256":1}]'])("corrupt waiver file (%s): addWaiver throws and keeps the file, specStatus reports it", (content) => {
    install("clean");
    receipt("taskflow");
    receipt("database");
    const wp = join(agents, "state/spec-waivers/feat.json");
    mkdirSync(join(agents, "state/spec-waivers"), { recursive: true });
    writeFileSync(wp, content);
    expect(readWaivers(agents, "feat")).toEqual([]);
    expect(() => addWaiver(agents, "feat", { code: "MISSING_ID", path: "p", flowSha256: "a", dbSha256: "b", reason: "r", answerQuote: "q" })).toThrow(/feat\.json is corrupt/);
    expect(readFileSync(wp, "utf8")).toBe(content);
    const st = specStatus(agents, "feat");
    expect(st.clean).toBe(false);
    expect(st.reasons).toContain("spec-waivers/feat.json is corrupt");
  });

  it("corrupt receipt is reported as corrupt, not missing", () => {
    install("clean");
    receipt("taskflow");
    receipt("database");
    writeFileSync(join(agents, "state/spec-receipts/feat.database.json"), "[]");
    const st = specStatus(agents, "feat");
    expect(st.reasons).toContain("database receipt is corrupt");
    expect(st.reasons).not.toContain("no database receipt");
    expect(st.clean).toBe(false);
  });
});
