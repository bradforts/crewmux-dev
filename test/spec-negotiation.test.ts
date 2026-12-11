import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_ROUNDS, readNegotiation, recommendation, respond, synthesize, syncNegotiation, writeNegotiation } from "../src/spec/negotiation.js";
import type { Finding } from "../src/spec/types.js";

const H = { flowSha256: "f1", dbSha256: "d1" };
const finding = (path: string, severity: Finding["severity"] = "BLOCKER", waived = false): Finding & { waived: boolean } => ({
  code: "SPEC_PARSE_ERROR",
  severity,
  owner: "both",
  path,
  message: `problem at ${path}`,
  evidence: [{ file: "flow.md", line: 1 }],
  options: ["fix the flow", "fix the db"],
  waived,
});
const open = () => syncNegotiation(undefined, "feat", [finding("a:1"), finding("b:2", "MAJOR")], H)!;

describe("syncNegotiation", () => {
  it("returns undefined when there are no unwaived BLOCKER/MAJOR findings", () => {
    expect(syncNegotiation(undefined, "feat", [finding("a", "BLOCKER", true), finding("b", "MINOR")], H)).toBeUndefined();
  });
  it("builds tickets from unwaived BLOCKER/MAJOR findings", () => {
    const n = open();
    expect(n.round).toBe(1);
    expect(n.status).toBe("open");
    expect(n.tickets.map((t) => t.id)).toEqual(["SPEC_PARSE_ERROR:a:1", "SPEC_PARSE_ERROR:b:2"]);
  });
  it("keeps responses with same hashes, resets with new hashes", () => {
    const n = respond(open(), "SPEC_PARSE_ERROR:a:1", "taskflow", "A", "x");
    const same = syncNegotiation(n, "feat", [finding("a:1")], H)!;
    expect(same.tickets).toHaveLength(1);
    expect(same.tickets[0]!.responses).toHaveLength(1);
    const edited = syncNegotiation(n, "feat", [finding("a:1")], { flowSha256: "f2", dbSha256: "d1" })!;
    expect(edited.round).toBe(1);
    expect(edited.tickets[0]!.responses).toHaveLength(0);
    expect(edited.flowSha256).toBe("f2");
  });
});

describe("syncNegotiation edge cases", () => {
  it("advances when remaining tickets are complete after one disappears", () => {
    let n = open();
    n = respond(n, "SPEC_PARSE_ERROR:a:1", "taskflow", "A", "");
    n = respond(n, "SPEC_PARSE_ERROR:a:1", "database", "A", "");
    expect(syncNegotiation(n, "feat", [finding("a:1")], H)!.status).toBe("ready");
  });
  it("de-duplicates tickets by id, keeping the first", () => {
    const n = syncNegotiation(undefined, "feat", [finding("a:1"), { ...finding("a:1"), message: "second" }], H)!;
    expect(n.tickets).toHaveLength(1);
    expect(n.tickets[0]!.message).toBe("problem at a:1");
  });
  it("answer example follows ticket count", () => {
    const one = syncNegotiation(undefined, "feat", [finding("a:1")], H)!;
    expect(synthesize(one)).toContain("Answer like: 1A");
    expect(synthesize(one)).not.toContain("2KEEP");
  });
});

describe("respond", () => {
  const answerAll = (n: ReturnType<typeof open>, tf: string, db: string) => {
    let r = n;
    for (const t of n.tickets) {
      r = respond(r, t.id, "taskflow", tf, "n");
      r = respond(r, t.id, "database", db, "n");
    }
    return r;
  };
  it("agreement in round 1 is ready with a recommendation", () => {
    const r = answerAll(open(), "A", "A");
    expect(r.status).toBe("ready");
    expect(recommendation(r.tickets[0]!)).toBe("A");
  });
  it("disagreement goes to round 2, then ready without recommendation", () => {
    const r1 = answerAll(open(), "A", "B");
    expect(r1.status).toBe("open");
    expect(r1.round).toBe(2);
    const r2 = answerAll(r1, "A", "B");
    expect(r2.status).toBe("ready");
    expect(r2.round).toBe(MAX_ROUNDS);
    expect(recommendation(r2.tickets[0]!)).toBeUndefined();
  });
  it("round 2 can converge", () => {
    const r2 = answerAll(answerAll(open(), "A", "B"), "B", "B");
    expect(recommendation(r2.tickets[0]!)).toBe("B");
  });
  it("throws on unknown ticket, unknown choice, double answer, and when ready", () => {
    const n = open();
    expect(() => respond(n, "nope", "taskflow", "A", "")).toThrow();
    expect(() => respond(n, n.tickets[0]!.id, "taskflow", "Z", "")).toThrow();
    expect(() => respond(n, n.tickets[0]!.id, "taskflow", "C", "")).toThrow();
    const once = respond(n, n.tickets[0]!.id, "taskflow", "A", "");
    expect(() => respond(once, n.tickets[0]!.id, "taskflow", "B", "")).toThrow();
    expect(() => respond(answerAll(open(), "A", "A"), n.tickets[0]!.id, "taskflow", "A", "")).toThrow();
  });
  it("does not mutate its input", () => {
    const n = open();
    respond(n, n.tickets[0]!.id, "taskflow", "A", "");
    expect(n.tickets[0]!.responses).toHaveLength(0);
  });
});

describe("synthesize", () => {
  it("lists tickets, options, KEEP and the answer format", () => {
    const n = respond(respond(open(), "SPEC_PARSE_ERROR:a:1", "taskflow", "A", ""), "SPEC_PARSE_ERROR:a:1", "database", "A", "");
    const s = synthesize(n);
    expect(s).toContain("1.");
    expect(s).toContain("2.");
    expect(s).toContain("1A)");
    expect(s).toContain("1B)");
    expect(s).toContain("1KEEP)");
    expect(s).toContain("recommended: 1A (taskflow + database agree)");
    expect(s).toContain("Answer like: 1A 2KEEP");
  });
  it("shows both views when they differ", () => {
    let n = open();
    n = respond(n, n.tickets[0]!.id, "taskflow", "A", "");
    n = respond(n, n.tickets[0]!.id, "database", "B", "");
    expect(synthesize(n)).toContain("taskflow: A · database: B");
  });
});

describe("persistence", () => {
  it("round-trips, reads absent and corrupt as undefined, rejects bad feature", () => {
    const dir = mkdtempSync(join(tmpdir(), "neg-"));
    expect(readNegotiation(dir, "feat")).toBeUndefined();
    const n = open();
    writeNegotiation(dir, n);
    expect(readNegotiation(dir, "feat")).toEqual(n);
    writeFileSync(join(dir, "artifacts", "negotiations", "feat.json"), "{oops");
    expect(readNegotiation(dir, "feat")).toBeUndefined();
    mkdirSync(dir, { recursive: true });
    expect(() => readNegotiation(dir, "../x")).toThrow();
  });
});
