import { type Document, isMap, isScalar, LineCounter, type Node, parseDocument, type YAMLMap } from "yaml";
import { type Block, type FenceError, scanMarkdown } from "./blocks.js";
import { isFieldName, parseField } from "./type-lang.js";
import type { ApiBlock, CollectionBlock, DbSpec, Field, Finding, FlowSpec, IndexDef, Op, SideEffect, StepBlock, SummaryRow } from "./types.js";

const OPS: readonly Op[] = ["create", "read", "update", "delete", "list"];
const API_KEYS = ["id", "method", "path", "collection", "op", "params", "query", "request", "response", "sideEffects"];
const STEP_KEYS = ["id", "after", "uses", "touchesData"];
const COLLECTION_KEYS = ["name", "fields", "indexes"];

class BlockError extends Error {
  constructor(
    message: string,
    readonly line?: number,
  ) {
    super(message);
  }
}

const parseError = (file: string, line: number, message: string): Finding => ({
  code: "SPEC_PARSE_ERROR",
  severity: "BLOCKER",
  owner: "both",
  path: `${file}:${line}`,
  message,
  evidence: [{ file, line }],
  options: [],
});

/**
 * `{ ... }` values are the field mini-language, not YAML flow mappings: turn each into a quoted string
 * (keeping the line count unchanged) so the YAML parser hands them to parseField untouched.
 */
function quoteInlineBraces(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inFields = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\S/.test(line)) inFields = line.startsWith("fields:");
    const m = /^(\s*[A-Za-z_$][A-Za-z0-9_$]*:\s*)\{/.exec(line);
    const topLevel = !/^\s/.test(line) && ["request", "response", "params", "query"].some((k) => line.startsWith(`${k}:`));
    if (!m || !(topLevel || (inFields && /^\s/.test(line)))) {
      out.push(lines[i]!);
      continue;
    }
    let depth = 0;
    let raw = "";
    let end = -1;
    let j = i;
    let col = m[1]!.length;
    for (; j < lines.length && end < 0; j++, col = 0) {
      for (let k = col; k < lines[j]!.length; k++) {
        const c = lines[j]![k];
        if (c === "{") depth++;
        else if (c === "}" && --depth === 0) {
          end = k + 1;
          break;
        }
      }
      raw += (j === i ? lines[j]!.slice(m[1]!.length, end < 0 ? undefined : end) : ` ${lines[j]!.slice(0, end < 0 ? undefined : end)}`);
    }
    if (end < 0) {
      out.push(lines[i]!);
      continue;
    }
    j--;
    const tail = /^(\[\])*[!?]?/.exec(lines[j]!.slice(end))![0];
    out.push(`${m[1]}${JSON.stringify(raw + tail)}${lines[j]!.slice(end + tail.length)}`);
    for (let k = i + 1; k <= j; k++) out.push("");
    i = j;
  }
  return out.join("\n");
}

interface Parsed {
  doc: Document.Parsed;
  root: YAMLMap;
  js: Record<string, unknown>;
  lineOf: (node: Node | null | undefined) => number;
}

function parseYaml(block: Block): Parsed {
  const lc = new LineCounter();
  const doc = parseDocument(quoteInlineBraces(block.text), { lineCounter: lc, prettyErrors: false });
  const first = doc.errors[0];
  if (first) throw new BlockError(`not valid YAML: ${first.message.split("\n")[0]}`);
  if (!isMap(doc.contents)) throw new BlockError("block must be a YAML mapping");
  const lineOf = (node: Node | null | undefined): number => (node?.range ? block.line + lc.linePos(node.range[0]).line : block.line);
  return { doc, root: doc.contents, js: doc.toJS() as Record<string, unknown>, lineOf };
}

const checkKeys = (js: Record<string, unknown>, allowed: string[], required: string[]): void => {
  for (const k of Object.keys(js)) if (!allowed.includes(k)) throw new BlockError(`unknown key "${k}"`);
  for (const k of required) if (js[k] === undefined || js[k] === null) throw new BlockError(`missing required key "${k}"`);
};

const str = (js: Record<string, unknown>, key: string): string => {
  const v = js[key];
  if (typeof v !== "string" || v.trim() === "") throw new BlockError(`"${key}" must be a non-empty string`);
  return v.trim();
};

const strList = (js: Record<string, unknown>, key: string): string[] => {
  const v = js[key] ?? [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new BlockError(`"${key}" must be a list of strings`);
  return v as string[];
};

type Where = "api-request" | "api-response" | "db";

/** Read a field section: an inline `{ ... }` string or a block mapping of name -> type text / nested mapping. */
function readFields(node: unknown, where: Where, p: Parsed, path: string): Record<string, Field> {
  if (node === null || node === undefined) return {};
  if (isScalar(node) && typeof node.value === "string") {
    const f = parseField(node.value.trim().startsWith("{") ? node.value : `{${node.value}}`, where, p.lineOf(node as Node));
    if ("error" in f) throw new BlockError(`${path}: ${f.error}`, p.lineOf(node as Node));
    if (f.type.kind !== "object") throw new BlockError(`${path}: expected { name: type, ... }`, p.lineOf(node as Node));
    return f.type.fields;
  }
  if (!isMap(node)) throw new BlockError(`${path}: expected a mapping of field names to types`, p.lineOf(node as Node));
  const fields: Record<string, Field> = {};
  for (const pair of node.items) {
    const key = isScalar(pair.key) ? String(pair.key.value) : "";
    const line = p.lineOf(pair.key as Node);
    if (!isFieldName(key)) throw new BlockError(`${path}: bad field name "${key}"`, line);
    if (key in fields) throw new BlockError(`${path}: duplicate field "${key}"`, line);
    const value = pair.value;
    if (isMap(value)) {
      fields[key] = { type: { kind: "object", fields: readFields(value, where, p, `${path}.${key}`) }, required: false, nullable: false, line };
    } else if (isScalar(value) && typeof value.value === "string") {
      const f = parseField(value.value, where, line);
      if ("error" in f) throw new BlockError(`${path}.${key}: ${f.error}`, line);
      fields[key] = f;
    } else {
      throw new BlockError(`${path}.${key}: expected a type`, line);
    }
  }
  return fields;
}

function readSideEffects(raw: unknown): SideEffect[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new BlockError('"sideEffects" must be a list');
  return raw.map((e, i) => {
    if (typeof e !== "object" || e === null || Array.isArray(e)) throw new BlockError(`sideEffects[${i}] must be a mapping`);
    const js = e as Record<string, unknown>;
    checkKeys(js, ["collection", "op", "fields"], ["collection", "op"]);
    const op = str(js, "op") as Op;
    if (!OPS.includes(op)) throw new BlockError(`sideEffects[${i}]: unknown op "${op}"`);
    return { collection: str(js, "collection"), op, fields: strList(js, "fields") };
  });
}

function parseApi(block: Block): ApiBlock {
  const p = parseYaml(block);
  checkKeys(p.js, API_KEYS, ["id", "method", "path", "collection", "op"]);
  const op = str(p.js, "op") as Op;
  if (!OPS.includes(op)) throw new BlockError(`unknown op "${op}"`);
  const section = (key: string, where: Where): Record<string, Field> => readFields(p.root.get(key, true), where, p, key);
  return {
    id: str(p.js, "id"),
    method: str(p.js, "method").toUpperCase(),
    path: str(p.js, "path"),
    collection: str(p.js, "collection"),
    op,
    params: section("params", "api-request"),
    query: section("query", "api-request"),
    request: section("request", "api-request"),
    response: section("response", "api-response"),
    sideEffects: readSideEffects(p.js.sideEffects),
    line: block.line,
  };
}

function parseStep(block: Block): StepBlock {
  const p = parseYaml(block);
  checkKeys(p.js, STEP_KEYS, ["id"]);
  const touches = p.js.touchesData ?? true;
  if (typeof touches !== "boolean") throw new BlockError('"touchesData" must be true or false');
  return { id: str(p.js, "id"), after: strList(p.js, "after"), uses: strList(p.js, "uses"), touchesData: touches, line: block.line };
}

function readIndexes(raw: unknown): IndexDef[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new BlockError('"indexes" must be a list');
  return raw.map((e, i) => {
    if (typeof e !== "object" || e === null || Array.isArray(e)) throw new BlockError(`indexes[${i}] must be a mapping`);
    const js = e as Record<string, unknown>;
    checkKeys(js, ["keys", "unique"], ["keys"]);
    const keys = js.keys;
    if (typeof keys !== "object" || keys === null || Array.isArray(keys) || Object.keys(keys).length === 0) throw new BlockError(`indexes[${i}].keys must be a non-empty mapping`);
    for (const [k, v] of Object.entries(keys)) if (v !== 1 && v !== -1) throw new BlockError(`indexes[${i}].keys.${k} must be 1 or -1`);
    if (js.unique !== undefined && typeof js.unique !== "boolean") throw new BlockError(`indexes[${i}].unique must be a boolean`);
    return js.unique === undefined ? { keys: keys as Record<string, 1 | -1> } : { keys: keys as Record<string, 1 | -1>, unique: js.unique };
  });
}

function parseCollection(block: Block): CollectionBlock {
  const p = parseYaml(block);
  checkKeys(p.js, COLLECTION_KEYS, ["name", "fields"]);
  return {
    name: str(p.js, "name"),
    fields: readFields(p.root.get("fields", true), "db", p, "fields"),
    indexes: readIndexes(p.js.indexes),
    line: block.line,
  };
}

/**
 * Errors that keep a file the parser did not understand from ever passing: fences it could not use, and
 * (only when nothing else already blocks) a file with none of the blocks it must have.
 */
function structureErrors(file: string, fenceErrors: FenceError[], blocks: Block[], need: Block["lang"]): Finding[] {
  const errors = fenceErrors.map((e) => {
    const f = parseError(file, e.lines[0]!, e.message);
    f.evidence = e.lines.map((line) => ({ file, line }));
    return f;
  });
  if (errors.length === 0 && !blocks.some((b) => b.lang === need)) {
    errors.push(parseError(file, 1, `no \`\`\`${need} blocks found — write each ${need} as a fenced \`\`\`${need} block (see guide("spec"))`));
  }
  return errors;
}

/** Parse every block of one language; each bad or duplicate block yields one SPEC_PARSE_ERROR and is dropped. */
function parseAll<T>(blocks: Block[], file: string, parse: (b: Block) => T, idOf: (t: T) => string, errors: Finding[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const b of blocks) {
    try {
      const item = parse(b);
      const id = idOf(item);
      if (seen.has(id)) throw new BlockError(`duplicate ${b.lang} "${id}"`);
      seen.add(id);
      out.push(item);
    } catch (e) {
      if (!(e instanceof BlockError)) throw e;
      errors.push(parseError(file, e.line ?? b.line, `${b.lang} block: ${e.message}`));
      if (e.line !== undefined && e.line !== b.line) errors[errors.length - 1]!.evidence.unshift({ file, line: b.line });
    }
  }
  return out;
}

const cells = (line: string): string[] => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
const SEPARATOR = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/;

/** The last Markdown table (outside code fences) whose header is exactly id | method | path. */
function parseSummary(prose: { text: string; line: number }[]): SummaryRow[] | undefined {
  const tables: { text: string; line: number }[][] = [];
  let current: { text: string; line: number }[] = [];
  for (const l of prose) {
    const last = current[current.length - 1];
    if (l.text.trim().startsWith("|") && (!last || last.line + 1 === l.line)) current.push(l);
    else {
      if (current.length) tables.push(current);
      current = l.text.trim().startsWith("|") ? [l] : [];
    }
  }
  if (current.length) tables.push(current);
  const match = tables.filter((t) => t.length >= 2 && cells(t[0]!.text).map((c) => c.toLowerCase()).join("|") === "id|method|path" && SEPARATOR.test(t[1]!.text.trim()));
  const table = match[match.length - 1];
  if (!table) return undefined;
  const rows: SummaryRow[] = [];
  for (const r of table.slice(2)) {
    const [id = "", method = "", path = ""] = cells(r.text).map((c) => c.replace(/`/g, "").trim());
    if (id) rows.push({ id, method: method.toUpperCase(), path, line: r.line });
  }
  return rows;
}

export function parseFlow(markdown: string, file: string): FlowSpec {
  const { prose, blocks, fenceErrors } = scanMarkdown(markdown);
  const errors: Finding[] = structureErrors(file, fenceErrors, blocks, "api");
  const apis = parseAll(blocks.filter((b) => b.lang === "api"), file, parseApi, (a) => a.id, errors);
  const steps = parseAll(blocks.filter((b) => b.lang === "step"), file, parseStep, (s) => s.id, errors);
  const summary = parseSummary(prose);
  return summary ? { file, apis, steps, summary, errors } : { file, apis, steps, errors };
}

export function parseDb(markdown: string, file: string): DbSpec {
  const scanned = scanMarkdown(markdown);
  const errors: Finding[] = structureErrors(file, scanned.fenceErrors, scanned.blocks, "collection");
  const collections = parseAll(scanned.blocks.filter((b) => b.lang === "collection"), file, parseCollection, (c) => c.name, errors);
  return { file, collections, errors };
}
