import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parse } from "yaml";
import { z } from "zod";
import { RolesConfig } from "../config/schema.js";
import { runChecks } from "../spec/checks.js";
import { readNegotiation, removeNegotiation, respond, syncNegotiation, writeNegotiation } from "../spec/negotiation.js";
import { type Auditor, applyWaivers, assertFeature, loadSpec, type Receipt, readWaivers, writeReceipt } from "../spec/store.js";
import type { Finding } from "../spec/types.js";

export interface ServerEnv {
  root: string;
  agentsDir: string;
  role: string;
}

export type ScopedFinding = Finding & { waived: boolean };

export function serverEnvFromProcess(): ServerEnv {
  const root = process.env.LEAP_PROJECT_ROOT;
  const agentsDir = process.env.LEAP_AGENTS_DIR;
  const role = process.env.LEAP_ROLE;
  if (!root || !agentsDir || !role) throw new Error("LEAP_PROJECT_ROOT, LEAP_AGENTS_DIR and LEAP_ROLE must be set (this server is started by the crewmux-leap harness)");
  return { root, agentsDir, role };
}

/** The role must list this server under `mcp:` in roles.yaml. */
export function assertAllowedRole(agentsDir: string, role: string, server: Auditor): void {
  const file = join(agentsDir, "roles.yaml");
  if (!existsSync(file)) throw new Error(`${file} not found`);
  const parsed = RolesConfig.safeParse(parse(readFileSync(file, "utf8")) ?? {});
  if (!parsed.success) throw new Error(`${file}: ${parsed.error.message}`);
  if (!parsed.data.roles[role]?.mcp.includes(server)) throw new Error(`role "${role}" is not allowed to use the ${server} server (add "mcp: [${server}]" in roles.yaml)`);
}

export const FeatureInput = { feature: z.string() };
export const RespondInput = { feature: z.string(), ticket: z.string(), choice: z.string(), note: z.string() };

const text = (value: unknown): string => JSON.stringify(value);

/** Registers a tool whose failures come back as isError text, never thrown out of the server. */
export function registerJsonTool<S extends z.ZodRawShape>(server: McpServer, name: string, description: string, inputSchema: S, run: (input: z.infer<z.ZodObject<S>>) => unknown): void {
  const handler = async (input: z.infer<z.ZodObject<S>>): Promise<CallToolResult> => {
    try {
      const result = run(input);
      return { content: [{ type: "text", text: text(result) }], structuredContent: result as Record<string, unknown> };
    } catch (err) {
      return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true };
    }
  };
  server.registerTool(name, { description, inputSchema }, handler as never);
}

/** Fresh run of this auditor's own checks, waivers applied. */
export function auditFresh(env: ServerEnv, feature: string, scope: Auditor): { findings: ScopedFinding[]; all: ScopedFinding[]; flowSha256?: string; dbSha256?: string } {
  assertFeature(feature);
  const spec = loadSpec(env.agentsDir, feature);
  const waivers = readWaivers(env.agentsDir, feature);
  return {
    findings: applyWaivers(runChecks(spec.flow, spec.db, scope), waivers, spec),
    all: applyWaivers(runChecks(spec.flow, spec.db, "all"), waivers, spec),
    flowSha256: spec.flowSha256,
    dbSha256: spec.dbSha256,
  };
}

const isOpen = (f: ScopedFinding): boolean => !f.waived && (f.severity === "BLOCKER" || f.severity === "MAJOR");

/** spec_check / db_spec_audit: findings for the scope, and the negotiation file brought up to date. */
export function checkAndSync(env: ServerEnv, feature: string, scope: Auditor): { findings: ScopedFinding[] } {
  const { findings, all, flowSha256, dbSha256 } = auditFresh(env, feature, scope);
  if (flowSha256 !== undefined && dbSha256 !== undefined) {
    // Tickets come from every auditor findings, so neither server drops the other tickets or responses.
    const next = syncNegotiation(readNegotiation(env.agentsDir, feature), feature, all, { flowSha256, dbSha256 });
    if (next) writeNegotiation(env.agentsDir, next);
    else removeNegotiation(env.agentsDir, feature);
  }
  return { findings };
}

/** Receipts come only from a fresh run in this call; nothing about findings or verdict is taken from the caller. */
export function issueReceipt(env: ServerEnv, feature: string, auditor: Auditor): { receipt: Receipt; findings: ScopedFinding[] } {
  const { findings, flowSha256, dbSha256 } = auditFresh(env, feature, auditor);
  const verdict = flowSha256 !== undefined && dbSha256 !== undefined && !findings.some(isOpen) ? "clean" : "blocked";
  const receipt = writeReceipt(env.agentsDir, { feature, auditor, role: env.role, flowSha256: flowSha256 ?? "", dbSha256: dbSha256 ?? "", findings, verdict });
  return { receipt, findings };
}

/** The auditor is fixed per server; it is never read from input. */
export function respondAs(env: ServerEnv, auditor: Auditor, i: { feature: string; ticket: string; choice: string; note: string }): { status: string; round: number } {
  assertFeature(i.feature);
  const prev = readNegotiation(env.agentsDir, i.feature);
  if (!prev) throw new Error(`no negotiation for "${i.feature}" yet — run the check tool first`);
  const next = respond(prev, i.ticket, auditor, i.choice, i.note);
  writeNegotiation(env.agentsDir, next);
  return { status: next.status, round: next.round };
}

export async function runStdioServer(id: string): Promise<void> {
  if (id !== "taskflow" && id !== "database") {
    console.error(`crewmux-leap mcp: unknown server "${id}" (expected taskflow|database)`);
    process.exit(2);
  }
  let server: McpServer;
  try {
    const env = serverEnvFromProcess();
    assertAllowedRole(env.agentsDir, env.role, id);
    // Imported lazily: taskflow.ts and database.ts import this file.
    server = id === "taskflow" ? (await import("./taskflow.js")).createTaskflowServer(env) : (await import("./database.js")).createDatabaseServer(env);
  } catch (err) {
    console.error(`crewmux-leap mcp ${id}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  await server.connect(new StdioServerTransport());
  console.error(`crewmux-leap mcp ${id} ready`);
}
