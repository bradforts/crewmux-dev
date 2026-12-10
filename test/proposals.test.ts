import { describe, expect, it } from "vitest";
import { AgentEnvelope, Proposal, ProposalAnswer, normalizeItem, planMark } from "../src/protocol/index.js";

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
    expect(planMark("หน้าสมัคร (ให้เลือก)")).toEqual({ text: "หน้าสมัคร", mark: "options" });
    expect(planMark("x (No Options)")).toEqual({ text: "x", mark: "no-options" });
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
