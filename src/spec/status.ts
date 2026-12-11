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

/** Re-runs every check itself; receipts only count when they are clean and match the current file hashes. */
export function specStatus(agentsDir: string, feature: string): SpecStatus {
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
  }
  return { feature, clean: reasons.length === 0, reasons, flowSha256: spec.flowSha256, dbSha256: spec.dbSha256, findings, receipts, waivers };
}
