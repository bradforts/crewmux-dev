import { newId, normalizeItem, USER, type AgentEnvelope, type HarnessEvent, type ProposalAnswer } from "../protocol/index.js";
import { ProposalError, type AnsweredView, type ProposalAccess, type ProposalView } from "../bridge/tools.js";

/** The only messages that decide whether a proposal is open: a proposal to the user, or the user's answer to one. */
export function isProposalEvent(e: HarnessEvent): boolean {
  if (e.type !== "message") return false;
  const m = e.envelope;
  return (m.to === USER && m.type === "question" && !!m.proposal) || (m.from === USER && m.type === "answer" && !!m.replyTo);
}

const ANSWERED_SHOWN = 5;

/** The part of a structured answer a later round (and the board's history) needs. */
function digest(a: ProposalAnswer): NonNullable<ProposalView["previous"]> {
  return {
    kind: a.kind,
    ...("option" in a ? { option: a.option } : {}),
    ...("note" in a && a.note ? { note: a.note } : {}),
    ...("pins" in a && a.pins.length ? { pins: a.pins } : {}),
  };
}

interface Scan {
  open: ProposalView[];
  /** Answered proposals (with the structured answer), newest answer first. */
  answered: { view: ProposalView; answer: ProposalAnswer; ts: number }[];
}

/**
 * One pass over the proposal events. A proposal is a `question` to the user that carries options.
 * It stays open until an `answer` from the user replies to it, or a newer proposal from the same role
 * for the same (normalised) item replaces it. Whatever else the asker says in the meantime does not close it.
 * `round` = 1 + earlier proposals from that role for that item (any state); `previous` = the human's
 * last answer to that item before this proposal. Item-less proposals: round 1, no previous.
 */
function scan(events: HarnessEvent[]): Scan {
  const open = new Map<string, ProposalView>(); // insertion order = oldest first
  const every = new Map<string, ProposalView>();
  const count = new Map<string, number>();
  const last = new Map<string, NonNullable<ProposalView["previous"]>>();
  const answered: Scan["answered"] = [];
  for (const e of events) {
    if (e.type !== "message") continue;
    const m = e.envelope;
    if (m.from === USER && m.type === "answer" && m.replyTo) {
      open.delete(m.replyTo);
      const p = every.get(m.replyTo);
      if (p && m.answer) {
        const key = normalizeItem(p.item ?? "");
        if (key) last.set(`${p.from}\0${key}`, digest(m.answer));
        const at = answered.findIndex((x) => x.view.id === p.id);
        if (at >= 0) answered.splice(at, 1);
        answered.push({ view: p, answer: m.answer, ts: e.ts });
      }
      continue;
    }
    if (m.to !== USER || m.type !== "question" || !m.proposal) continue;
    const key = normalizeItem(m.proposal.item ?? "");
    for (const [id, p] of open) if (p.from === m.from && normalizeItem(p.item ?? "") === key) open.delete(id);
    const ck = `${m.from}\0${key}`;
    const round = key ? (count.get(ck) ?? 0) + 1 : 1;
    if (key) count.set(ck, round);
    const previous = key ? last.get(ck) : undefined;
    const changes = (m.proposal.changes ?? []).filter((s) => s.trim());
    const view: ProposalView = {
      id: m.id, from: m.from, ts: e.ts, question: m.content,
      ...(m.proposal.item ? { item: m.proposal.item } : {}),
      base: m.proposal.base, path: m.proposal.path, options: m.proposal.options, running: true, round,
      ...(changes.length ? { changes } : {}),
      ...(previous ? { previous } : {}),
    };
    open.set(m.id, view);
    every.set(m.id, view);
  }
  return { open: [...open.values()], answered: answered.reverse() };
}

/** The commits whose previews must stay: every open proposal, plus the chosen version of each recently answered one (its history line can be opened again). */
export function proposalShas(book: Pick<ProposalAccess, "list" | "answered">): { base: string; options: { commit: string }[] }[] {
  const looked = book.answered().flatMap((a) => (a.chosen ? [{ base: a.base, options: [{ commit: a.chosen.commit }] }] : []));
  return [...book.list(), ...looked];
}

/** Proposals the human has not answered yet, oldest first. One whose role is not running stays listed, flagged `running: false` (open the role first, then answer). */
export function openProposals(events: HarnessEvent[], running: (role: string) => boolean): ProposalView[] {
  return scan(events).open.map((p) => ({ ...p, running: running(p.from) }));
}

/** The most recently answered proposals (those whose answer carries the structured `answer`), newest first. */
export function answeredProposals(events: HarnessEvent[]): AnsweredView[] {
  return scan(events).answered.slice(0, ANSWERED_SHOWN).map(({ view: p, answer, ts }) => {
    const pickedId = answer.kind === "pick" || answer.kind === "pick-with-changes" ? answer.option : answer.kind === "approve" && p.options.length === 1 ? p.options[0]!.id : undefined;
    const o = pickedId ? p.options.find((x) => x.id === pickedId) : undefined;
    return {
      id: p.id, from: p.from, ...(p.item ? { item: p.item } : {}), question: p.question, path: p.path, base: p.base, answeredTs: ts,
      answer: { kind: answer.kind, ...("option" in answer ? { option: answer.option } : {}) },
      ...(o ? { chosen: { id: o.id, title: o.title, commit: o.commit } } : {}),
    };
  });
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
    case "cancel": lines.push(`${head}cancelled — do not build it or propose it again; delete its option branches and leave committed code as it is`); break;
  }
  if (a.kind !== "redo" && note) lines.push(note);
  pins.forEach((pin, i) => lines.push(`  ${i + 1}. ${flat(pin.path)} · ${flat(pin.tag)} "${flat(pin.text)}" (${flat(pin.selector)}): "${flat(pin.note)}"`));
  return lines.join("\n");
}

export interface ProposalBookDeps {
  /** Every event that may hold an open proposal: the previous run's, then this run's. */
  events: () => HarnessEvent[];
  running: (role: string) => boolean;
  /** Whether the role is still in the team's config. A proposal from a removed role is not listed: nobody is left to answer. Default: every role. */
  known?: (role: string) => boolean;
  publish: (event: { type: "message"; envelope: AgentEnvelope }) => void;
}

/** Lists open proposals and turns the human's answer into a message to the asker. */
export class ProposalBook implements ProposalAccess {
  constructor(private readonly deps: ProposalBookDeps) {}

  list(): ProposalView[] {
    const known = this.deps.known ?? (() => true);
    return openProposals(this.deps.events(), this.deps.running).filter((p) => known(p.from));
  }

  answered(): AnsweredView[] {
    return answeredProposals(this.deps.events());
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
    // Cancelling only closes the proposal, so it works while the asker is closed too.
    if (answer.kind !== "cancel" && !this.deps.running(p.from)) throw new ProposalError(409, `the ${p.from} is not running — open it, then answer`);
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
      envelope: { id: newId("msg"), from: USER, to: p.from, type: "answer", replyTo: p.id, content: formatAnswer(p, answer), artifacts: [], answer },
    });
  }
}
