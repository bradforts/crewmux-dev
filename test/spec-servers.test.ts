import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertAllowedRole, type ServerEnv } from "../src/servers/common.js";
import { createDatabaseServer } from "../src/servers/database.js";
import { createTaskflowServer } from "../src/servers/taskflow.js";
import { specPaths } from "../src/spec/store.js";
import { specStatus } from "../src/spec/status.js";

const FIX = join(import.meta.dirname, "fixtures/specs");
let root: string;
let agents: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "spec-servers-"));
  agents = join(root, ".agents");
  mkdirSync(agents);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const install = (fixture: string, feature = "feat"): void => {
  const p = specPaths(agents, feature);
  mkdirSync(p.dir, { recursive: true });
  cpSync(join(FIX, fixture, "flow.md"), p.flow);
  cpSync(join(FIX, fixture, "db-relationship.md"), p.db);
};
const connect = async (server: McpServer): Promise<Client> => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
};
const env = (role: string): ServerEnv => ({ root, agentsDir: agents, role });
const call = async (c: Client, name: string, args: Record<string, unknown>) => {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: Record<string, any>; content: { text: string }[] };
  return r;
};
const names = async (c: Client): Promise<string[]> => (await c.listTools()).tools.map((t) => t.name).sort();

describe("auditor servers", () => {
  it("lists the documented tools", async () => {
    expect(await names(await connect(createTaskflowServer(env("tf"))))).toEqual(["spec_check", "spec_negotiation_respond", "spec_parse_flow", "spec_receipt", "spec_synthesize_for_user"]);
    expect(await names(await connect(createDatabaseServer(env("db"))))).toEqual(["db_negotiation_respond", "db_spec_audit", "db_spec_receipt"]);
  });

  it("spec_parse_flow returns apis, steps, summary and field contract", async () => {
    install("clean");
    const r = await call(await connect(createTaskflowServer(env("tf"))), "spec_parse_flow", { feature: "feat" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent!.apis.length).toBeGreaterThan(0);
    expect(Object.keys(r.structuredContent!.fieldContract).length).toBe(r.structuredContent!.apis.length);
  });

  it("spec_check returns the BLOCKER and creates the negotiation file", async () => {
    install("extra-payload-field");
    const r = await call(await connect(createTaskflowServer(env("tf"))), "spec_check", { feature: "feat" });
    expect(r.structuredContent!.findings.some((f: any) => f.code === "EXTRA_PAYLOAD_FIELD" && f.severity === "BLOCKER")).toBe(true);
    expect(existsSync(join(agents, "artifacts", "negotiations", "feat.json"))).toBe(true);
  });

  it("both receipts on a clean spec make it clean", async () => {
    install("clean");
    const tf = await call(await connect(createTaskflowServer(env("tf"))), "spec_receipt", { feature: "feat" });
    const db = await call(await connect(createDatabaseServer(env("db"))), "db_spec_receipt", { feature: "feat" });
    expect(tf.structuredContent!.verdict).toBe("clean");
    expect(db.structuredContent!.verdict).toBe("clean");
    expect(specStatus(agents, "feat").clean).toBe(true);
    expect(existsSync(join(agents, "knowledge", "reviews", "feat-spec.md"))).toBe(true);
  });

  it("a blocked spec yields a blocked receipt and no review file", async () => {
    install("extra-payload-field");
    const r = await call(await connect(createTaskflowServer(env("tf"))), "spec_receipt", { feature: "feat" });
    expect(r.structuredContent!.verdict).toBe("blocked");
    expect(existsSync(join(agents, "knowledge", "reviews", "feat-spec.md"))).toBe(false);
  });

  it("a spec with uppercase fences (nothing the parser recognises) gets blocked receipts from both auditors and never becomes clean", async () => {
    const p = specPaths(agents, "feat");
    mkdirSync(p.dir, { recursive: true });
    writeFileSync(p.flow, readFileSync(join(FIX, "clean", "flow.md"), "utf8").replaceAll("```api", "```API").replaceAll("```step", "```STEP"));
    writeFileSync(p.db, readFileSync(join(FIX, "clean", "db-relationship.md"), "utf8").replaceAll("```collection", "```Collection"));
    const tf = await call(await connect(createTaskflowServer(env("tf"))), "spec_receipt", { feature: "feat" });
    const db = await call(await connect(createDatabaseServer(env("db"))), "db_spec_receipt", { feature: "feat" });
    expect(tf.structuredContent!.verdict).toBe("blocked");
    expect(db.structuredContent!.verdict).toBe("blocked");
    expect(tf.structuredContent!.findings.some((f: any) => f.code === "SPEC_PARSE_ERROR" && /use ```api/.test(f.message))).toBe(true);
    expect(specStatus(agents, "feat").clean).toBe(false);
  });

  it("a missing spec file yields blocked and skips the negotiation refresh", async () => {
    const p = specPaths(agents, "feat");
    mkdirSync(p.dir, { recursive: true });
    cpSync(join(FIX, "clean", "flow.md"), p.flow);
    const c = await connect(createDatabaseServer(env("db")));
    expect((await call(c, "db_spec_receipt", { feature: "feat" })).structuredContent!.verdict).toBe("blocked");
    const r = await call(c, "db_spec_audit", { feature: "feat" });
    expect(r.isError).toBeFalsy();
    expect(existsSync(join(agents, "artifacts", "negotiations", "feat.json"))).toBe(false);
  });

  it("invalid feature is an error on every tool and writes nothing", async () => {
    const tf = await connect(createTaskflowServer(env("tf")));
    const db = await connect(createDatabaseServer(env("db")));
    const jobs: [Client, string, Record<string, unknown>][] = [
      [tf, "spec_parse_flow", {}],
      [tf, "spec_check", {}],
      [tf, "spec_receipt", {}],
      [tf, "spec_negotiation_respond", { ticket: "t", choice: "A", note: "n" }],
      [tf, "spec_synthesize_for_user", {}],
      [db, "db_spec_audit", {}],
      [db, "db_spec_receipt", {}],
      [db, "db_negotiation_respond", { ticket: "t", choice: "A", note: "n" }],
    ];
    for (const [c, tool, rest] of jobs) expect((await call(c, tool, { feature: "../x", ...rest })).isError, tool).toBe(true);
    expect(existsSync(join(agents, "state"))).toBe(false);
    expect(existsSync(join(agents, "artifacts"))).toBe(false);
    expect(existsSync(join(root, "x"))).toBe(false);
  });

  const installMixed = (): void => {
    const p = specPaths(agents, "feat");
    mkdirSync(p.dir, { recursive: true });
    cpSync(join(FIX, "unknown-api-ref", "flow.md"), p.flow);
    cpSync(join(FIX, "missing-id", "db-relationship.md"), p.db);
  };
  const negFile = join("artifacts", "negotiations", "feat.json");
  const ticketIds = (): string[] => (JSON.parse(readFileSync(join(agents, negFile), "utf8")).tickets as { id: string }[]).map((t) => t.id);

  it.each([
    ["taskflow first", true],
    ["database first", false],
  ])("negotiation keeps both auditors tickets and responses (%s)", async (_n, tfFirst) => {
    installMixed();
    const tf = await connect(createTaskflowServer(env("tf")));
    const db = await connect(createDatabaseServer(env("db")));
    const runTf = () => call(tf, "spec_check", { feature: "feat" });
    const runDb = () => call(db, "db_spec_audit", { feature: "feat" });
    if (tfFirst) { await runTf(); await runDb(); } else { await runDb(); await runTf(); }
    const ids = ticketIds();
    expect(ids.some((i) => i.startsWith("UNKNOWN_API_REF:"))).toBe(true);
    expect(ids.some((i) => i.startsWith("MISSING_ID:"))).toBe(true);
    const target = ids[0]!;
    await call(tf, "spec_negotiation_respond", { feature: "feat", ticket: target, choice: "A", note: "n" });
    await runDb();
    await runTf();
    const after = JSON.parse(readFileSync(join(agents, negFile), "utf8")).tickets as { id: string; responses: unknown[] }[];
    expect(after.map((t) => t.id).sort()).toEqual([...ids].sort());
    expect(after.find((t) => t.id === target)!.responses).toHaveLength(1);
  });

  it("removes the stale negotiation once nothing is open, and synthesize then errors", async () => {
    install("extra-payload-field");
    const tf = await connect(createTaskflowServer(env("tf")));
    await call(tf, "spec_check", { feature: "feat" });
    expect(existsSync(join(agents, negFile))).toBe(true);
    install("clean");
    await call(tf, "spec_check", { feature: "feat" });
    expect(existsSync(join(agents, negFile))).toBe(false);
    const r = await call(tf, "spec_synthesize_for_user", { feature: "feat" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toBe("no open conflicts for feat");
  });

  it("assertAllowedRole needs the server in the role's mcp list", () => {
    writeFileSync(join(agents, "roles.yaml"), "roles:\n  tf:\n    agent: claude\n    mcp: [taskflow]\n  other:\n    agent: claude\n");
    expect(() => assertAllowedRole(agents, "tf", "taskflow")).not.toThrow();
    expect(() => assertAllowedRole(agents, "tf", "database")).toThrow(/database/);
    expect(() => assertAllowedRole(agents, "other", "taskflow")).toThrow(/taskflow/);
    expect(() => assertAllowedRole(agents, "nobody", "taskflow")).toThrow(/nobody/);
  });

  it("the refusal does not tell the agent which mcp: line would grant access", () => {
    writeFileSync(join(agents, "roles.yaml"), "roles:\n  other:\n    agent: claude\n");
    let message = "";
    try {
      assertAllowedRole(agents, "other", "taskflow");
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('role "other" is not allowed to use the taskflow server');
    expect(message).not.toMatch(/mcp:|roles\.yaml/);
  });

  it("full negotiation round ends with a recommended question", async () => {
    install("extra-payload-field");
    const tf = await connect(createTaskflowServer(env("tf")));
    const db = await connect(createDatabaseServer(env("db")));
    await call(tf, "spec_check", { feature: "feat" });
    const neg = JSON.parse(readFileSync(join(agents, "artifacts", "negotiations", "feat.json"), "utf8"));
    for (const t of neg.tickets) {
      expect((await call(tf, "spec_negotiation_respond", { feature: "feat", ticket: t.id, choice: "A", note: "n" })).isError).toBeFalsy();
      expect((await call(db, "db_negotiation_respond", { feature: "feat", ticket: t.id, choice: "A", note: "n" })).isError).toBeFalsy();
    }
    const q = await call(tf, "spec_synthesize_for_user", { feature: "feat" });
    expect(q.structuredContent!.question).toContain("recommended: 1A");
  });

  it("synthesize errors before the negotiation is ready", async () => {
    install("extra-payload-field");
    const tf = await connect(createTaskflowServer(env("tf")));
    await call(tf, "spec_check", { feature: "feat" });
    expect((await call(tf, "spec_synthesize_for_user", { feature: "feat" })).isError).toBe(true);
  });
});
