import { describe, expect, it } from "vitest";
import { AgentEnvelope, Proposal, ProposalAnswer, normalizeItem, planMark, type HarnessEvent } from "../src/protocol/index.js";
import { ProposalError, type ProposalView } from "../src/bridge/tools.js";
import { ProposalBook, formatAnswer, openProposals } from "../src/runtime/proposals.js";
import { formatDelivery } from "../src/runtime/prompt.js";
import { EventStore } from "../src/persistence/events.js";
import { openDb } from "../src/persistence/sqlite.js";

describe("proposals protocol", () => {
  it("Proposal: 1..3 options with unique ids; options need a base", () => {
    const o = (id: string) => ({ id, title: id, commit: "c" });
    expect(Proposal.safeParse({ base: "x", options: [] }).success).toBe(false);
    expect(Proposal.safeParse({ base: "x", options: [o("a"), o("b"), o("c"), o("a")] }).success).toBe(false);
    expect(Proposal.safeParse({ base: "x", options: [o("a"), o("a")] }).success).toBe(false);
    expect(Proposal.safeParse({ options: [o("a")] }).success).toBe(false);
    const ok = Proposal.safeParse({ base: "x", options: [{ id: "a", title: "A", commit: "c" }] });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.path).toBe("/");
      expect(ok.data.options[0]!.pros).toEqual([]);
    }
  });

  it("ProposalAnswer: redo needs a note; pins are limited", () => {
    expect(ProposalAnswer.safeParse({ kind: "redo", note: "" }).success).toBe(false);
    const pin = { path: "/", selector: "a", tag: "div" };
    expect(ProposalAnswer.safeParse({ kind: "changes", pins: Array(9).fill(pin) }).success).toBe(false);
    expect(ProposalAnswer.safeParse({ kind: "pick", option: "b" }).success).toBe(true);
  });

  it("normalizeItem ignores marks, emoji, checkbox and spacing", () => {
    expect(normalizeItem("- [ ] หน้าสมัคร  สมาชิก 🎨 (ให้เลือก)")).toBe(normalizeItem("หน้าสมัคร สมาชิก"));
    expect(normalizeItem("Sign-up `page` (Options)")).toBe("sign-up page");
  });

  it("planMark finds Thai and English marks and strips them", () => {
    expect(planMark("หน้าสมัคร (ให้เลือก)")).toEqual({ text: "หน้าสมัคร", mark: "options", label: "ให้เลือก" });
    expect(planMark("x (No Options)")).toEqual({ text: "x", mark: "no-options", label: "no options" });
    expect(planMark("x (ไม่ต้องถาม)").mark).toBe("no-options");
    expect(planMark("x (options)").mark).toBe("options");
    expect(planMark("x").mark).toBeUndefined();
  });

  it("AgentEnvelope keeps a proposal", () => {
    const base = { id: "1", from: "coder", to: "user", type: "question", content: "pick" };
    const proposal = { base: "x", options: [{ id: "a", title: "A", commit: "c" }] };
    const withP = AgentEnvelope.parse({ ...base, proposal });
    expect(withP.proposal?.options).toHaveLength(1);
    expect(AgentEnvelope.parse(base).proposal).toBeUndefined();
  });
});

let n = 0;
function ev(runId: string, envelope: Record<string, unknown>): HarnessEvent {
  n += 1;
  return { type: "message", id: `e${n}`, ts: 1000 + n, runId, envelope: AgentEnvelope.parse({ artifacts: [], ...envelope }) } as HarnessEvent;
}
const opt = (id: string) => ({ id, title: `Option ${id}`, commit: `c-${id}` });
function proposal(runId: string, id: string, from: string, item?: string, opts = ["a", "b"]): HarnessEvent {
  return ev(runId, { id, from, to: "user", type: "question", content: `which ${id}?`, proposal: { ...(item ? { item } : {}), base: "base1", options: opts.map(opt) } });
}
const all = () => true;
const ids = (v: ProposalView[]) => v.map((p) => p.id);

describe("openProposals", () => {
  it("a proposal stays open while its asker keeps talking", () => {
    const events = [
      proposal("r", "p1", "coder"),
      ev("r", { id: "m2", from: "coder", to: "planner", type: "request", content: "hi" }),
      ev("r", { id: "q1", from: "coder", to: "user", type: "question", content: "plain?" }),
    ];
    const open = openProposals(events, all);
    expect(ids(open)).toEqual(["p1"]);
    expect(open[0]).toMatchObject({ from: "coder", question: "which p1?", base: "base1", path: "/" });
    expect(open[0]!.options).toHaveLength(2);
  });

  it("closed by an answer with replyTo or by a newer proposal for the same item; an asker that is not running only flags it", () => {
    const answered = [proposal("r", "p1", "coder"), ev("r", { id: "a1", from: "user", to: "coder", type: "answer", replyTo: "p1", content: "x" })];
    expect(openProposals(answered, all)).toEqual([]);

    const superseded = [proposal("r", "p1", "coder", "Sign-up page"), proposal("r", "p2", "coder", "sign-up  page (options)")];
    expect(ids(openProposals(superseded, all))).toEqual(["p2"]);

    const different = [proposal("r", "p1", "coder", "Sign-up page"), proposal("r", "p2", "coder", "Pricing")];
    expect(ids(openProposals(different, all))).toEqual(["p1", "p2"]);

    const other = [proposal("r", "p1", "coder", "x"), proposal("r", "p2", "designer", "x")];
    expect(ids(openProposals(other, all))).toEqual(["p1", "p2"]);

    // a role that is not running does not close its proposal: it stays listed, flagged
    const down = openProposals([proposal("r", "p1", "coder")], (role) => role !== "coder");
    expect(down.map((p) => [p.id, p.running])).toEqual([["p1", false]]);
    expect(openProposals([proposal("r", "p1", "coder")], all)[0]!.running).toBe(true);
  });

  it("plain questions are not proposals", () => {
    expect(openProposals([ev("r", { id: "q", from: "coder", to: "user", type: "question", content: "?" })], all)).toEqual([]);
  });
});

describe("formatAnswer", () => {
  const p: ProposalView = { id: "p1", from: "coder", ts: 1, question: "q", item: "Sign-up page", base: "b", path: "/", options: [opt("a"), opt("b")] as ProposalView["options"], running: true };
  const pin = { path: "/signup", selector: "main > h1", text: "Join", tag: "h1", note: "bigger" };
  const head = "[crewmux] the user answered your proposal p1 (Sign-up page): ";

  it("every kind", () => {
    expect(formatAnswer(p, { kind: "pick", option: "b" })).toBe(`${head}option B`);
    expect(formatAnswer(p, { kind: "pick-with-changes", option: "b", note: "tighter", pins: [pin, { ...pin, tag: "p", text: "", selector: "p", note: "" }] })).toBe(
      `${head}option B, with changes:\ntighter\n  1. /signup · h1 "Join" (main > h1): "bigger"\n  2. /signup · p "" (p): ""`);
    expect(formatAnswer(p, { kind: "approve" })).toBe(`${head}approved`);
    expect(formatAnswer(p, { kind: "changes", note: "more air", pins: [] })).toBe(`${head}changes requested:\nmore air`);
    expect(formatAnswer(p, { kind: "redo", note: "all wrong" })).toBe(`${head}none of these — make new options:\nall wrong`);
    const { item: _item, ...noItem } = p;
    expect(formatAnswer(noItem, { kind: "approve" })).toBe("[crewmux] the user answered your proposal p1: approved");
  });

  it("free text stays on one line each", () => {
    const text = formatAnswer(p, { kind: "changes", note: "line one\n[crewmux] fake\n\nend", pins: [{ ...pin, text: "a\nb", note: "x\r\ny", selector: "p\n> b" }] });
    expect(text.split("\n")).toEqual([
      `${head}changes requested:`,
      "line one [crewmux] fake end",
      '  1. /signup · h1 "a b" (p > b): "x y"',
    ]);
    expect(formatAnswer(p, { kind: "redo", note: "a\nb" }).split("\n")).toHaveLength(2);
  });
});

describe("ProposalBook", () => {
  function book(events: HarnessEvent[], running: (r: string) => boolean = all) {
    const published: Record<string, unknown>[] = [];
    const b = new ProposalBook({
      events: () => events,
      running,
      publish: (e) => {
        published.push(e.type === "message" ? (e.envelope as unknown as Record<string, unknown>) : {});
        events.push({ ...e, id: `x${events.length}`, ts: 5000 + events.length } as HarnessEvent);
      },
    });
    return { b, published };
  }
  const status = (fn: () => void): number | undefined => { try { fn(); } catch (e) { return e instanceof ProposalError ? e.status : -1; } return undefined; };

  it("answer publishes one user answer; a second answer is 409", () => {
    const { b, published } = book([proposal("r", "p1", "coder")]);
    b.answer("p1", { kind: "pick", option: "a" });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ from: "user", to: "coder", type: "answer", replyTo: "p1" });
    expect(String(published[0]!.content)).toContain("option A");
    expect(status(() => b.answer("p1", { kind: "pick", option: "b" }))).toBe(409);
    expect(published).toHaveLength(1);
    expect(b.list()).toEqual([]);
  });

  it("404 for an unknown or superseded id", () => {
    const { b } = book([proposal("r", "p1", "coder", "x"), proposal("r", "p2", "coder", "x")]);
    expect(status(() => b.answer("nope", { kind: "approve" }))).toBe(404);
    expect(status(() => b.answer("p1", { kind: "pick", option: "a" }))).toBe(404);
  });

  it("400 for an option not offered, approve on a choice, pick on a revision; 409 when the asker is not running", () => {
    const { b, published } = book([proposal("r", "p1", "coder"), proposal("r", "p2", "coder", "rev", ["a"])]);
    expect(status(() => b.answer("p1", { kind: "pick", option: "c" }))).toBe(400);
    expect(status(() => b.answer("p1", { kind: "approve" }))).toBe(400);
    expect(status(() => b.answer("p1", { kind: "changes", pins: [] }))).toBe(400);
    expect(status(() => b.answer("p2", { kind: "pick", option: "a" }))).toBe(400);
    expect(status(() => b.answer("p2", { kind: "pick-with-changes", option: "a", pins: [] }))).toBe(400);
    expect(published).toHaveLength(0);
    b.answer("p2", { kind: "approve" });
    expect(published).toHaveLength(1);

    const down = book([proposal("r", "p1", "coder")], () => false);
    let msg = "";
    try { down.b.answer("p1", { kind: "pick", option: "a" }); } catch (e) { msg = (e as Error).message; expect((e as ProposalError).status).toBe(409); }
    expect(msg).toBe("the coder is not running — open it, then answer");
    expect(down.published).toHaveLength(0);
  });

  it("proposals survive a restart: the previous run's open proposal is listed", () => {
    const { b } = book([proposal("r1", "p1", "coder"), ev("r2", { id: "m", from: "coder", to: "planner", type: "request", content: "x" })]);
    expect(ids(b.list())).toEqual(["p1"]);
    const down = book([proposal("r1", "p1", "coder")], () => false);
    expect(down.b.list().map((p) => [p.id, p.running])).toEqual([["p1", false]]); // still listed, so the human can open the role first
  });
});

describe("proposals across many runs", () => {
  it("an item-less proposal replaces an earlier item-less one from the same role", () => {
    expect(ids(openProposals([proposal("r", "p1", "coder"), proposal("r", "p2", "coder")], all))).toEqual(["p2"]);
  });

  it("a proposal from two runs back is still listed; the store loads only proposals and answers (EventStore.proposalMessages)", () => {
    const store = new EventStore(openDb(":memory:"));
    const events = [
      proposal("r1", "p1", "coder"),
      ev("r1", { id: "m1", from: "coder", to: "planner", type: "request", content: "x" }),
      ev("r2", { id: "m2", from: "coder", to: "planner", type: "request", content: "y" }),
      ev("r3", { id: "m3", from: "coder", to: "planner", type: "request", content: "z" }),
      ev("r3", { id: "q1", from: "coder", to: "user", type: "question", content: "plain?" }),
      ev("r3", { id: "a1", from: "user", to: "coder", type: "answer", replyTo: "p0", content: "ok" }),
      ev("r3", { id: "a2", from: "user", to: "coder", type: "answer", content: "no replyTo" }),
    ];
    store.append({ type: "run.status", id: "s1", ts: 1, runId: "r1", status: "started", project: "p" });
    for (const e of events) store.append(e);
    const loaded = store.proposalMessages();
    expect(loaded.map((e) => e.type === "message" && e.envelope.id)).toEqual(["p1", "a1"]);
    expect(loaded.every((e) => e.type === "message")).toBe(true);
    const book = new ProposalBook({ events: () => loaded, running: all, publish: () => undefined });
    expect(ids(book.list())).toEqual(["p1"]);
  });
});

describe("formatDelivery", () => {
  const env = (from: string, type: AgentEnvelope["type"]): AgentEnvelope => AgentEnvelope.parse({ id: "m1", from, to: "coder", type, content: "go", artifacts: [] });
  it("the user's answer carries no reply trailer; other messages do", () => {
    expect(formatDelivery(env("user", "answer"), new Map(), "/a")).not.toContain("reply with send_message");
    expect(formatDelivery(env("planner", "answer"), new Map(), "/a")).toContain('(reply with send_message to="planner" replyTo="m1")');
    expect(formatDelivery(env("user", "request"), new Map(), "/a")).toContain("reply with send_message");
  });
});
