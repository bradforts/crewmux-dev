import { runChecks } from "./checks.js";
import { type Auditor, applyWaivers, loadSpec, type Receipt, readReceipt, readWaivers, receiptCorrupt, type Waiver, waiversCorrupt } from "./store.js";
import type { Finding } from "./types.js";

export interface SpecStatus {
  feature: string;
  clean: boolean;
  reasons: string[];
  flowSha256?: string;
  dbSha256?: string;
  findings: (Finding & { waived: boolean })[];
  receipts: Partial<Record<Auditor, Receipt>>;
  waivers: Waiver[];
}

const AUDITORS: Auditor[] = ["taskflow", "database"];

/**
 * Re-runs every check itself; receipts only count when they are clean and match the current file hashes, and when two
 * different roles signed them, neither of them the lead (`leadRole`, passed in by the caller that read the config).
 */
export function specStatus(agentsDir: string, feature: string, opts: { leadRole?: string } = {}): SpecStatus {
  const spec = loadSpec(agentsDir, feature);
  const waivers = readWaivers(agentsDir, feature);
  const findings = applyWaivers(runChecks(spec.flow, spec.db, "all"), waivers, spec);
  const reasons: string[] = [];
  if (waiversCorrupt(agentsDir, feature)) reasons.push(`spec-waivers/${feature}.json is corrupt`);
  if (spec.flowSha256 === undefined) reasons.push("flow.md is missing");
  if (spec.dbSha256 === undefined) reasons.push("db-relationship.md is missing");
  const open = findings.filter((f) => !f.waived && f.severity !== "MINOR").length;
  if (open > 0) reasons.push(`${open} unwaived BLOCKER/MAJOR findings`);
  const receipts: Partial<Record<Auditor, Receipt>> = {};
  for (const a of AUDITORS) {
    const r = readReceipt(agentsDir, feature, a);
    if (!r) {
      reasons.push(receiptCorrupt(agentsDir, feature, a) ? `${a} receipt is corrupt` : `no ${a} receipt`);
      continue;
    }
    receipts[a] = r;
    if (r.verdict !== "clean") reasons.push(`${a} receipt verdict is ${r.verdict}`);
    if (r.flowSha256 !== spec.flowSha256) reasons.push(`${a} receipt is for an older flow.md`);
    if (r.dbSha256 !== spec.dbSha256) reasons.push(`${a} receipt is for an older db-relationship.md`);
    if (opts.leadRole !== undefined && r.role === opts.leadRole) reasons.push(`${a} receipt was signed by the lead role "${r.role}"`);
  }
  if (receipts.taskflow && receipts.database && receipts.taskflow.role === receipts.database.role) {
    reasons.push(`taskflow and database receipts were both signed by role "${receipts.taskflow.role}" — the two auditors must be different roles`);
  }
  return { feature, clean: reasons.length === 0, reasons, flowSha256: spec.flowSha256, dbSha256: spec.dbSha256, findings, receipts, waivers };
}

/** The first line plan_add writes into PLAN.md: which spec bytes and which receipts the plan was built on. */
export interface PlanHeader {
  feature: string;
  flow: string;
  db: string;
  taskflow: string;
  database: string;
  waivers: number;
}

export const formatPlanHeader = (h: PlanHeader): string =>
  `<!-- spec-gate feature=${h.feature} flow=${h.flow} db=${h.db} taskflow=${h.taskflow} database=${h.database} waivers=${h.waivers} -->`;

const HEADER_RE = /^<!-- spec-gate feature=(\S+) flow=(\S+) db=(\S+) taskflow=(\S+) database=(\S+) waivers=(\d+) -->$/;

/** The spec-gate header on the first line of a plan, or undefined when there is none. */
export function parsePlanHeader(markdown: string): PlanHeader | undefined {
  const m = HEADER_RE.exec(markdown.replace(/^﻿/, "").split(/\r?\n/, 1)[0]!.trim());
  return m ? { feature: m[1]!, flow: m[2]!, db: m[3]!, taskflow: m[4]!, database: m[5]!, waivers: Number(m[6]) } : undefined;
}

/** True when the header names the spec bytes and the receipts that make the status clean now. */
export const headerMatches = (h: PlanHeader, s: SpecStatus): boolean =>
  h.flow === s.flowSha256 && h.db === s.dbSha256 && h.taskflow === s.receipts.taskflow?.id && h.database === s.receipts.database?.id;
