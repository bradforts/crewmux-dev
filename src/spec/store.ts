import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseDb, parseFlow } from "./parse.js";
import type { DbSpec, Finding, FindingCode, FlowSpec } from "./types.js";

export const FEATURE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FLOW_FILE = "flow.md";
const DB_FILE = "db-relationship.md";

export function assertFeature(feature: string): void {
  if (!FEATURE_RE.test(feature)) throw new Error(`invalid feature name "${feature}" (expected ${FEATURE_RE})`);
}

export function specPaths(agentsDir: string, feature: string): { flow: string; db: string; dir: string } {
  assertFeature(feature);
  const dir = join(agentsDir, "knowledge", "specs", feature);
  return { flow: join(dir, FLOW_FILE), db: join(dir, DB_FILE), dir };
}

/** The bytes with every CR LF pair turned into LF (no decoding, so invalid UTF-8 still changes the hash). */
function crlfToLf(buf: Buffer): Buffer {
  const out = Buffer.allocUnsafe(buf.length);
  let n = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) continue;
    out[n++] = buf[i]!;
  }
  return out.subarray(0, n);
}

/** One read of a spec file: its hash and the text that is parsed come from the same bytes. */
function readSpecFile(path: string): { sha256: string; text: string } | undefined {
  if (!existsSync(path)) return undefined;
  const bytes = readFileSync(path);
  return { sha256: createHash("sha256").update(crlfToLf(bytes)).digest("hex"), text: bytes.toString("utf8") };
}

/** sha256 of the file bytes with CRLF normalised to LF; undefined when the file is missing. */
export function fileHash(path: string): string | undefined {
  return readSpecFile(path)?.sha256;
}

export interface LoadedSpec {
  flow: FlowSpec;
  db: DbSpec;
  flowSha256?: string;
  dbSha256?: string;
}

const missing = (file: string): Finding => ({
  code: "SPEC_PARSE_ERROR",
  severity: "BLOCKER",
  owner: "both",
  path: `${file}:0`,
  message: `${file} missing`,
  evidence: [{ file, line: 0 }],
  options: [],
});

export function loadSpec(agentsDir: string, feature: string): LoadedSpec {
  const p = specPaths(agentsDir, feature);
  const flowFile = readSpecFile(p.flow);
  const dbFile = readSpecFile(p.db);
  const flow: FlowSpec = flowFile ? parseFlow(flowFile.text, FLOW_FILE) : { file: FLOW_FILE, apis: [], steps: [], errors: [missing(FLOW_FILE)] };
  const db: DbSpec = dbFile ? parseDb(dbFile.text, DB_FILE) : { file: DB_FILE, collections: [], errors: [missing(DB_FILE)] };
  return { flow, db, flowSha256: flowFile?.sha256, dbSha256: dbFile?.sha256 };
}

export type Auditor = "taskflow" | "database";
export interface Receipt {
  id: string;
  feature: string;
  auditor: Auditor;
  role: string;
  flowSha256: string;
  dbSha256: string;
  findings: (Finding & { waived: boolean })[];
  verdict: "clean" | "blocked";
  issuedAt: number;
}

export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

export type Read<T> = { kind: "absent" } | { kind: "corrupt" } | { kind: "ok"; value: T };

export function readJson<T>(path: string, valid: (v: unknown) => boolean): Read<T> {
  if (!existsSync(path)) return { kind: "absent" };
  try {
    const v: unknown = JSON.parse(readFileSync(path, "utf8"));
    return valid(v) ? { kind: "ok", value: v as T } : { kind: "corrupt" };
  } catch {
    return { kind: "corrupt" };
  }
}

const isReceipt = (v: unknown): boolean => {
  const r = v as Record<string, unknown> | null;
  return typeof r === "object" && r !== null && typeof r.flowSha256 === "string" && typeof r.dbSha256 === "string" && (r.verdict === "clean" || r.verdict === "blocked");
};

const receiptPath = (agentsDir: string, feature: string, auditor: Auditor): string => join(agentsDir, "state", "spec-receipts", `${feature}.${auditor}.json`);

export function writeReceipt(agentsDir: string, r: Omit<Receipt, "id" | "issuedAt">, now: () => number = Date.now): Receipt {
  assertFeature(r.feature);
  const receipt: Receipt = { ...r, id: randomUUID(), issuedAt: now() };
  writeJsonAtomic(receiptPath(agentsDir, r.feature, r.auditor), receipt);
  return receipt;
}

/** True when a receipt file exists but is unreadable or malformed. */
export function receiptCorrupt(agentsDir: string, feature: string, auditor: Auditor): boolean {
  assertFeature(feature);
  return readJson<Receipt>(receiptPath(agentsDir, feature, auditor), isReceipt).kind === "corrupt";
}

/**
 * A corrupt receipt reads as absent. That is safe: a receipt can only help make a spec clean, so losing one
 * can only block (the auditor re-issues it); it never grants clean.
 */
export function readReceipt(agentsDir: string, feature: string, auditor: Auditor): Receipt | undefined {
  assertFeature(feature);
  const r = readJson<Receipt>(receiptPath(agentsDir, feature, auditor), isReceipt);
  return r.kind === "ok" ? r.value : undefined;
}

export interface Waiver {
  code: FindingCode;
  path: string;
  flowSha256: string;
  dbSha256: string;
  reason: string;
  answerQuote: string;
  by: "user";
  at: number;
}

const waiverPath = (agentsDir: string, feature: string): string => join(agentsDir, "state", "spec-waivers", `${feature}.json`);

const isWaiver = (v: unknown): boolean => {
  const w = v as Record<string, unknown> | null;
  return typeof w === "object" && w !== null && !Array.isArray(w) && ["code", "path", "flowSha256", "dbSha256"].every((k) => typeof w[k] === "string");
};
const isWaiverList = (v: unknown): boolean => Array.isArray(v) && v.every(isWaiver);

/** True when the waiver file exists but is unreadable, not a JSON array, or has an element that is not a waiver. */
export function waiversCorrupt(agentsDir: string, feature: string): boolean {
  assertFeature(feature);
  return readJson<Waiver[]>(waiverPath(agentsDir, feature), isWaiverList).kind === "corrupt";
}

/** Corrupt reads as no waivers (blocks more, never less); addWaiver refuses to overwrite a corrupt file. */
export function readWaivers(agentsDir: string, feature: string): Waiver[] {
  assertFeature(feature);
  const r = readJson<Waiver[]>(waiverPath(agentsDir, feature), isWaiverList);
  return r.kind === "ok" ? r.value : [];
}

export function addWaiver(agentsDir: string, feature: string, w: Omit<Waiver, "by" | "at">, now: () => number = Date.now): Waiver {
  assertFeature(feature);
  if (waiversCorrupt(agentsDir, feature)) throw new Error(`${waiverPath(agentsDir, feature)} is corrupt; fix or remove it before adding waivers`);
  const waiver: Waiver = { ...w, by: "user", at: now() };
  writeJsonAtomic(waiverPath(agentsDir, feature), [...readWaivers(agentsDir, feature), waiver]);
  const md = join(agentsDir, "knowledge", "decisions", `${feature}-waivers.md`);
  mkdirSync(dirname(md), { recursive: true });
  const date = new Date(waiver.at).toISOString().slice(0, 10);
  const oneLine = (t: string): string => t.replace(/\r\n|\r|\n/g, " ");
  appendFileSync(
    md,
    `- ${date} · ${w.code} · ${w.path} · reason: ${oneLine(w.reason)} · user said: "${oneLine(w.answerQuote)}" · flow ${w.flowSha256.slice(0, 8)} db ${w.dbSha256.slice(0, 8)}\n`,
  );
  return waiver;
}

/** A waiver only covers a finding with the same code and path, and only while both files are byte-identical to when it was granted. */
export function applyWaivers(findings: Finding[], waivers: Waiver[], h: { flowSha256?: string; dbSha256?: string }): (Finding & { waived: boolean })[] {
  return findings.map((f) => ({
    ...f,
    waived: waivers.some((w) => w.code === f.code && w.path === f.path && w.flowSha256 === h.flowSha256 && w.dbSha256 === h.dbSha256),
  }));
}
