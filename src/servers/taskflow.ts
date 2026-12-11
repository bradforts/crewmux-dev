import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readNegotiation, synthesize } from "../spec/negotiation.js";
import { parseFlow } from "../spec/parse.js";
import { assertFeature, loadSpec } from "../spec/store.js";
import type { Field, FieldType } from "../spec/types.js";
import { checkAndSync, FeatureInput, issueReceipt, registerJsonTool, RespondInput, respondAs, type ScopedFinding, type ServerEnv } from "./common.js";

const typeName = (t: FieldType): string => {
  switch (t.kind) {
    case "scalar": return t.name;
    case "ref": return `ref(${t.collection})`;
    case "object": return "object";
    case "array": return `${typeName(t.of)}[]`;
    case "computed": return `computed(${t.expr})`;
    case "joined": return `joined(${t.collection}.${t.field})`;
    case "transient": return "transient";
  }
};

/** Dotted path → type, flattening nested objects (and arrays of objects). */
function flatten(fields: Record<string, Field>, prefix: string, out: Record<string, string>): void {
  for (const [name, f] of Object.entries(fields)) {
    const path = prefix + name;
    out[path] = `${typeName(f.type)}${f.required ? "!" : ""}`;
    const inner = f.type.kind === "array" ? f.type.of : f.type;
    if (inner.kind === "object") flatten(inner.fields, `${path}${f.type.kind === "array" ? "[]." : "."}`, out);
  }
}

function fieldContract(apis: ReturnType<typeof parseFlow>["apis"]): Record<string, Record<string, Record<string, string>>> {
  const contract: Record<string, Record<string, Record<string, string>>> = {};
  for (const a of apis) {
    const part = (fields: Record<string, Field>): Record<string, string> => {
      const out: Record<string, string> = {};
      flatten(fields, "", out);
      return out;
    };
    contract[a.id] = { params: part(a.params), query: part(a.query), request: part(a.request), response: part(a.response) };
  }
  return contract;
}

function writeReview(env: ServerEnv, feature: string, findings: ScopedFinding[]): void {
  const file = join(env.agentsDir, "knowledge", "reviews", `${feature}-spec.md`);
  const lines = findings.map((f) => `- [${f.severity}]${f.waived ? " (waived)" : ""} ${f.code} ${f.path} — ${f.message}`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, [`# Spec review: ${feature}`, "", "Taskflow auditor verdict: clean.", "", "## Findings", ...(lines.length ? lines : ["- none"]), ""].join("\n"));
}

export function createTaskflowServer(env: ServerEnv): McpServer {
  const server = new McpServer({ name: "taskflow", version: "1.0.0" });
  registerJsonTool(server, "spec_parse_flow", "Parse a feature's flow.md: apis, steps, summary table and the per-api field contract (dotted paths with types).", FeatureInput, ({ feature }) => {
    assertFeature(feature);
    const { flow } = loadSpec(env.agentsDir, feature);
    return { apis: flow.apis, steps: flow.steps, summary: flow.summary ?? [], fieldContract: fieldContract(flow.apis) };
  });
  registerJsonTool(server, "spec_check", "Run the taskflow-scope checks (waivers applied) and refresh the negotiation file.", FeatureInput, ({ feature }) => checkAndSync(env, feature, "taskflow"));
  registerJsonTool(server, "spec_receipt", "Re-run the taskflow checks and record the taskflow receipt (clean only without open BLOCKER/MAJOR findings).", FeatureInput, ({ feature }) => {
    const { receipt, findings } = issueReceipt(env, feature, "taskflow");
    if (receipt.verdict === "clean") writeReview(env, feature, findings);
    return { verdict: receipt.verdict, receiptId: receipt.id, findings };
  });
  registerJsonTool(server, "spec_negotiation_respond", "Answer one negotiation ticket as the taskflow auditor (choice A/B/C… or KEEP).", RespondInput, (i) => respondAs(env, "taskflow", i));
  registerJsonTool(server, "spec_synthesize_for_user", "Once the negotiation is ready, build the single question to put to the user.", FeatureInput, ({ feature }) => {
    assertFeature(feature);
    const n = readNegotiation(env.agentsDir, feature);
    if (!n) throw new Error(`no open conflicts for ${feature}`);
    if (n.status !== "ready") throw new Error(`negotiation for "${feature}" is ${n.status}, not ready — both auditors must answer every ticket first`);
    return { question: synthesize(n) };
  });
  return server;
}
