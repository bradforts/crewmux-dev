import { newId, normalizeItem, USER, type AgentEnvelope, type HarnessEvent, type ProposalAnswer } from "../protocol/index.js";
import { ProposalError, type ProposalAccess, type ProposalView } from "../bridge/tools.js";

/** The only messages that decide whether a proposal is open: a proposal to the user, or the user's answer to one. */
export function isProposalEvent(e: HarnessEvent): boolean {
  if (e.type !== "message") return false;
  const m = e.envelope;
  return (m.to === USER && m.type === "question" && !!m.proposal) || (m.from === USER && m.type === "answer" && !!m.replyTo);
}

/**
 * Proposals the human has not answered yet, oldest first. A proposal is a `question` to the user
 * that carries options. It stays open until an `answer` from the user replies to it, a newer
 * proposal from the same role for the same (normalised) item replaces it. One whose role is not running
 * stays listed, flagged `running: false` (open the role first, then answer).
 * Whatever else the asker says in the meantime does not close it.
 */
export function openProposals(events: HarnessEvent[], running: (role: string) => boolean): ProposalView[] {
  const open = new Map<string, ProposalView>(); // insertion order = oldest first
  for (const e of events) {
    if (e.type !== "message") continue;
    const m = e.envelope;
    if (m.from === USER && m.type === "answer" && m.replyTo) {
      open.delete(m.replyTo);
      continue;
    }
    if (m.to !== USER || m.type !== "question" || !m.proposal) continue;
    const key = normalizeItem(m.proposal.item ?? "");
    for (const [id, p] of open) if (p.from === m.from && normalizeItem(p.item ?? "") === key) open.delete(id);
    open.set(m.id, {
      id: m.id, from: m.from, ts: e.ts, question: m.content,
      ...(m.proposal.item ? { item: m.proposal.item } : {}),
      base: m.proposal.base, path: m.proposal.path, options: m.proposal.options, running: true,
    });
  }
  return [...open.values()].map((p) => ({ ...p, running: running(p.from) }));
}

/** One line: the human's free text must not start new lines in the asker's terminal (no fake "[crewmux]" lines). */
const flat = (s: string | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();

/** The text typed into the asker's terminal. */
export function formatAnswer(p: ProposalView, a: ProposalAnswer): string {
  const head = `[crewmux] the user answered your proposal ${p.id}${p.item ? ` (${p.item})` : ""}: `;
  const lines: string[] = [];
  const note = "note" in a ? flat(a.note) : undefined;
  const pins = "pins" in a ? a.pins : [];
  switch (a.kind) {
    case "pick": lines.push(`${head}option ${a.option.toUpperCase()}`); break;
    case "pick-with-changes": lines.push(`${head}option ${a.option.toUpperCase()}, with changes:`); break;
    case "approve": lines.push(`${head}approved`); break;
    case "changes": lines.push(`${head}changes requested:`); break;
    case "redo": lines.push(`${head}none of these — make new options:`, flat(a.note)); break;
  }
  if (a.kind !== "redo" && note) lines.push(note);
  pins.forEach((pin, i) => lines.push(`  ${i + 1}. ${flat(pin.path)} · ${flat(pin.tag)} "${flat(pin.text)}" (${flat(pin.selector)}): "${flat(pin.note)}"`));
  return lines.join("\n");
}

export interface ProposalBookDeps {
  /** Every event that may hold an open proposal: the previous run's, then this run's. */
  events: () => HarnessEvent[];
  running: (role: string) => boolean;
  publish: (event: { type: "message"; envelope: AgentEnvelope }) => void;
}

/** Lists open proposals and turns the human's answer into a message to the asker. */
export class ProposalBook implements ProposalAccess {
  constructor(private readonly deps: ProposalBookDeps) {}

  list(): ProposalView[] {
    return openProposals(this.deps.events(), this.deps.running);
  }

  /**
   * Everything from the openness check to the publish is synchronous, so two answers for one
   * proposal cannot interleave: the second sees the first one's answer message and gets 409.
   */
  answer(id: string, answer: ProposalAnswer): void {
    const events = this.deps.events();
    const p = openProposals(events, () => true).find((x) => x.id === id);
    if (!p) {
      const answered = events.some((e) => e.type === "message" && e.envelope.from === USER && e.envelope.type === "answer" && e.envelope.replyTo === id);
      throw answered ? new ProposalError(409, "this proposal was already answered") : new ProposalError(404, "no such open proposal");
    }
    if (!this.deps.running(p.from)) throw new ProposalError(409, `the ${p.from} is not running — open it, then answer`);
    const single = p.options.length === 1;
    if ((answer.kind === "pick" || answer.kind === "pick-with-changes")) {
      if (single) throw new ProposalError(400, "this proposal has one design to review — approve it or ask for changes");
      if (!p.options.some((o) => o.id === answer.option)) throw new ProposalError(400, `option ${answer.option} is not in this proposal`);
    }
    if ((answer.kind === "approve" || answer.kind === "changes") && !single) {
      throw new ProposalError(400, "this proposal offers several options — pick one");
    }
    this.deps.publish({
      type: "message",
      envelope: { id: newId("msg"), from: USER, to: p.from, type: "answer", replyTo: p.id, content: formatAnswer(p, answer), artifacts: [] },
    });
  }
}
