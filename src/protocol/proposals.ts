import { z } from "zod";
import { PagePath } from "./board.js";

const Bullets = z.array(z.string().max(120)).max(3).default([]);

export const ProposalOption = z.object({
  id: z.enum(["a", "b", "c"]),
  title: z.string().min(1).max(60),
  pros: Bullets,
  cons: Bullets,
  commit: z.string().min(1),
  files: z.array(z.string()).max(20).optional(),
});
export type ProposalOption = z.infer<typeof ProposalOption>;

export const Proposal = z
  .object({
    item: z.string().max(300).optional(),
    base: z.string().min(1),
    path: PagePath,
    options: z.array(ProposalOption).min(1).max(3),
    /** What the asker changed since the previous round, one line per pin/note. */
    changes: z.array(z.string().max(200)).max(5).optional(),
  })
  .refine((p) => new Set(p.options.map((o) => o.id)).size === p.options.length, {
    message: "option ids must be unique",
    path: ["options"],
  });
export type Proposal = z.infer<typeof Proposal>;

export const Pin = z.object({
  path: z.string().max(300),
  selector: z.string().max(300),
  text: z.string().max(200).default(""),
  tag: z.string().max(40),
  note: z.string().max(500).default(""),
});
export type Pin = z.infer<typeof Pin>;

const OptionId = z.enum(["a", "b", "c"]);
const Pins = z.array(Pin).max(8).default([]);

export const ProposalAnswer = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pick"), option: OptionId }),
  z.object({ kind: z.literal("pick-with-changes"), option: OptionId, note: z.string().optional(), pins: Pins }),
  z.object({ kind: z.literal("approve") }),
  z.object({ kind: z.literal("changes"), note: z.string().optional(), pins: Pins }),
  z.object({ kind: z.literal("redo"), note: z.string().min(1) }),
  /** The human drops the proposal: nothing to build, nothing to propose again (committed code is left alone). */
  z.object({ kind: z.literal("cancel") }),
]);
export type ProposalAnswer = z.infer<typeof ProposalAnswer>;

const OPTIONS_MARKS = ["(ให้เลือก)", "(options)"];
const NO_OPTIONS_MARKS = ["(ไม่ต้องถาม)", "(no options)"];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MARK_RE = new RegExp([...OPTIONS_MARKS, ...NO_OPTIONS_MARKS].map(escape).join("|"), "i");
const MARK_RE_G = new RegExp(MARK_RE.source, "gi");

/** Finds and removes one plan mark (Thai or English), reporting which kind it was. */
export function planMark(text: string): { text: string; mark?: "options" | "no-options"; label?: string } {
  const m = MARK_RE.exec(text);
  if (!m) return { text: text.trim() };
  const found = m[0].toLowerCase();
  const mark = OPTIONS_MARKS.includes(found) ? "options" : "no-options";
  const rest = (text.slice(0, m.index) + text.slice(m.index + m[0].length)).replace(/\s+/g, " ").trim();
  return { text: rest, mark, label: found.slice(1, -1) }; // label: the mark in its own language, without the parentheses
}

/** Canonical form of a plan item, so renamed marks, emoji or checkbox state do not change identity. */
export function normalizeItem(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/^-\s*\[[ x~!]\]\s*/, "")
    .replace(/`/g, "")
    .replace(MARK_RE_G, "")
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}
