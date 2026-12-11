import { rmSync } from "node:fs";
import { join } from "node:path";
import { assertFeature, readJson, writeJsonAtomic, type Auditor } from "./store.js";
import type { Evidence, Finding, FindingCode, Severity } from "./types.js";

export const MAX_ROUNDS = 2;
const AUDITORS: Auditor[] = ["taskflow", "database"];
const KEEP = "KEEP";
const KEEP_TEXT = "keep as is (waiver — needs your confirmation)";

export interface TicketResponse {
  by: Auditor;
  round: number;
  choice: string; // "A" | "B" | "C" | "KEEP"
  note: string;
}
export interface Ticket {
  id: string; // `${code}:${path}`
  code: FindingCode;
  severity: Severity;
  path: string;
  message: string;
  evidence: Evidence[];
  options: string[];
  responses: TicketResponse[];
}
export interface Negotiation {
  feature: string;
  flowSha256: string;
  dbSha256: string;
  round: number;
  status: "open" | "ready";
  tickets: Ticket[];
}

const letter = (i: number): string => String.fromCharCode(65 + i);
const validChoices = (t: Ticket): string[] => [...t.options.map((_, i) => letter(i)), KEEP];

/** Tickets are the unwaived BLOCKER/MAJOR findings. Edited files (new hashes) start a fresh negotiation. */
export function syncNegotiation(
  prev: Negotiation | undefined,
  feature: string,
  findings: (Finding & { waived: boolean })[],
  h: { flowSha256: string; dbSha256: string },
): Negotiation | undefined {
  const live = findings.filter((f) => !f.waived && (f.severity === "BLOCKER" || f.severity === "MAJOR"));
  if (live.length === 0) return undefined;
  const same = prev !== undefined && prev.flowSha256 === h.flowSha256 && prev.dbSha256 === h.dbSha256;
  const old = new Map((same ? prev.tickets : []).map((t) => [t.id, t.responses]));
  const seen = new Set<string>();
  const tickets: Ticket[] = [];
  for (const f of live) {
    const id = `${f.code}:${f.path}`;
    if (seen.has(id)) continue;
    seen.add(id);
    tickets.push({ id, code: f.code, severity: f.severity, path: f.path, message: f.message, evidence: f.evidence, options: f.options, responses: old.get(id) ?? [] });
  }
  const next: Negotiation = { feature, ...h, round: same ? prev.round : 1, status: same ? prev.status : "open", tickets };
  // Tickets may have disappeared mid-round (e.g. a waiver); the remaining ones may now be complete.
  return next.status === "open" ? advance(next) : next;
}

const answeredBy = (t: Ticket, round: number, by: Auditor): TicketResponse | undefined => t.responses.find((r) => r.round === round && r.by === by);

/** Pure: returns a new Negotiation; advances the round or marks ready once both auditors answered every ticket. */
export function respond(n: Negotiation, ticketId: string, by: Auditor, choice: string, note: string): Negotiation {
  if (n.status === "ready") throw new Error("negotiation is ready; no more answers accepted");
  const ticket = n.tickets.find((t) => t.id === ticketId);
  if (!ticket) throw new Error(`unknown ticket "${ticketId}"`);
  if (!validChoices(ticket).includes(choice)) throw new Error(`unknown choice "${choice}" for ${ticketId} (expected ${validChoices(ticket).join("|")})`);
  if (answeredBy(ticket, n.round, by)) throw new Error(`${by} already answered ${ticketId} in round ${n.round}`);
  const tickets = n.tickets.map((t) => (t.id === ticketId ? { ...t, responses: [...t.responses, { by, round: n.round, choice, note }] } : t));
  return advance({ ...n, tickets });
}

/** Once both auditors answered every ticket of the round: next round if they differ and rounds remain, else ready. */
function advance(n: Negotiation): Negotiation {
  const complete = n.tickets.every((t) => AUDITORS.every((a) => answeredBy(t, n.round, a)));
  if (!complete) return n;
  const disagree = n.tickets.some((t) => answeredBy(t, n.round, "taskflow")!.choice !== answeredBy(t, n.round, "database")!.choice);
  return disagree && n.round < MAX_ROUNDS ? { ...n, round: n.round + 1 } : { ...n, status: "ready" };
}

/** The choice both auditors gave in the latest round they both answered; undefined if they differed or never both answered. */
export function recommendation(t: Ticket): string | undefined {
  for (let round = MAX_ROUNDS; round >= 1; round--) {
    const a = answeredBy(t, round, "taskflow");
    const b = answeredBy(t, round, "database");
    if (a && b) return a.choice === b.choice ? a.choice : undefined;
  }
  return undefined;
}

function latestChoice(t: Ticket, by: Auditor): string {
  const mine = t.responses.filter((r) => r.by === by);
  return mine.length ? mine[mine.length - 1]!.choice : "-";
}

/** One question for the human listing every ticket with options and the auditors' view. */
export function synthesize(n: Negotiation): string {
  const blocks = n.tickets.map((t, i) => {
    const k = i + 1;
    const opts = [...t.options.map((o, j) => `${k}${letter(j)}) ${o}`), `${k}${KEEP}) ${KEEP_TEXT}`];
    const rec = recommendation(t);
    const view = rec ? `recommended: ${k}${rec} (taskflow + database agree)` : `taskflow: ${latestChoice(t, "taskflow")} · database: ${latestChoice(t, "database")}`;
    return [`${k}. [${t.severity}] ${t.code} ${t.path} — ${t.message}`, ...opts.map((o) => `   ${o}`), `   ${view}`].join("\n");
  });
  const example = n.tickets.length > 1 ? `1A 2${KEEP}` : "1A";
  return [`Spec "${n.feature}" has ${n.tickets.length} open issue(s). Pick one option per issue.`, ...blocks, `Answer like: ${example}`].join("\n\n");
}

const negotiationPath = (agentsDir: string, feature: string): string => join(agentsDir, "artifacts", "negotiations", `${feature}.json`);

const isNegotiation = (v: unknown): boolean => {
  const r = v as Record<string, unknown> | null;
  return typeof r === "object" && r !== null && Array.isArray(r.tickets) && typeof r.round === "number" && (r.status === "open" || r.status === "ready");
};

/** A corrupt file reads as undefined, so the next syncNegotiation builds a fresh negotiation. */
export function readNegotiation(agentsDir: string, feature: string): Negotiation | undefined {
  assertFeature(feature);
  const r = readJson<Negotiation>(negotiationPath(agentsDir, feature), isNegotiation);
  return r.kind === "ok" ? r.value : undefined;
}

export function writeNegotiation(agentsDir: string, n: Negotiation): void {
  assertFeature(n.feature);
  writeJsonAtomic(negotiationPath(agentsDir, n.feature), n);
}

/** Drops the feature's negotiation file (nothing left to negotiate). */
export function removeNegotiation(agentsDir: string, feature: string): void {
  assertFeature(feature);
  rmSync(negotiationPath(agentsDir, feature), { force: true });
}
