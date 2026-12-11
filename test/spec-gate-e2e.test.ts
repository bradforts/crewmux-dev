import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HarnessMcpServer } from "../src/bridge/mcp-server.js";
import type { BridgeDeps, CallerIdentity } from "../src/bridge/tools.js";
import { PolicyConfig } from "../src/config/schema.js";
import { EventBus } from "../src/core/event-bus.js";
import { PathPolicy } from "../src/core/policy-engine.js";
import { SessionRegistry } from "../src/core/session-registry.js";
import { ProjectBoards } from "../src/runtime/project-boards.js";
import type { ServerEnv } from "../src/servers/common.js";
import { createDatabaseServer } from "../src/servers/database.js";
import { createTaskflowServer } from "../src/servers/taskflow.js";
import { specPaths } from "../src/spec/store.js";
import { specStatus } from "../src/spec/status.js";

const FEATURE = "feat";
const FIXTURE = join(import.meta.dirname, "fixtures/specs/extra-payload-field");
const TEMPLATE = join(import.meta.dirname, "..", "templates", ".agents");
const PLAN_ARGS = { feature: FEATURE, title: "Ship feat", items: ["first", "second"] };

type ToolResult = { isError?: boolean; structuredContent?: Record<string, any>; content: { text: string }[] };

let root: string;
let agents: string;
let bridge: HarnessMcpServer;
const clients: Client[] = [];

const track = (c: Client): Client => (clients.push(c), c);
const connectAuditor = async (server: McpServer): Promise<Client> => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = track(new Client({ name: "auditor", version: "0" }));
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
};
const connectLead = async (): Promise<Client> => {
  const identity: CallerIdentity = { runId: "r_1", sessionId: "s_planner", role: "planner", agentId: "claude", cwd: root };
  const client = track(new Client({ name: "planner", version: "0" }));
  await client.connect(new StreamableHTTPClientTransport(new URL(bridge.url), { requestInit: { headers: { Authorization: `Bearer ${bridge.issueToken(identity)}` } } }));
  return client;
};
const call = async (c: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> =>
  (await c.callTool({ name, arguments: args })) as ToolResult;
const env = (role: string): ServerEnv => ({ root, agentsDir: agents, role });

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "spec-gate-e2e-"));
  agents = join(root, ".agents");
  cpSync(TEMPLATE, agents, { recursive: true });
  const p = specPaths(agents, FEATURE);
  mkdirSync(p.dir, { recursive: true });
  cpSync(join(FIXTURE, "flow.md"), p.flow);
  cpSync(join(FIXTURE, "db-relationship.md"), p.db);

  const bus = new EventBus();
  const sessions = new SessionRegistry(bus);
  sessions.add({ id: "s_planner", runId: "r_1", role: "planner", agentId: "claude", kind: "custom", cwd: root, window: "@p", pane: "%p", status: "running" });
  const deps: BridgeDeps = { bus, sessions, policy: new PathPolicy(PolicyConfig.parse({ paths: { deny: [] } })), agentDir: agents, leadRole: "planner" };
  bridge = new HarnessMcpServer(deps);
  await bridge.start();
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await bridge.stop();
  rmSync(root, { recursive: true, force: true });
});

/** Both auditors run their check and take a receipt on the spec as it is now. */
const bothReceipts = async (tf: Client, db: Client): Promise<void> => {
  expect((await call(tf, "spec_receipt", { feature: FEATURE })).isError).toBeFalsy();
  expect((await call(db, "db_spec_receipt", { feature: FEATURE })).isError).toBeFalsy();
};
const negotiationTickets = (): { id: string }[] =>
  JSON.parse(readFileSync(join(agents, "artifacts", "negotiations", `${FEATURE}.json`), "utf8")).tickets;
const respondAll = async (tf: Client, db: Client, choice: string): Promise<void> => {
  for (const t of negotiationTickets()) {
    expect((await call(tf, "spec_negotiation_respond", { feature: FEATURE, ticket: t.id, choice, note: "n" })).isError).toBeFalsy();
    expect((await call(db, "db_negotiation_respond", { feature: FEATURE, ticket: t.id, choice, note: "n" })).isError).toBeFalsy();
  }
};

describe("spec gate end to end (namev2)", () => {
  it("blocked spec -> negotiation -> user answers 1A -> spec fixed -> receipts -> plan_add succeeds", async () => {
    const lead = await connectLead();
    const tf = await connectAuditor(createTaskflowServer(env("taskflow")));
    const db = await connectAuditor(createDatabaseServer(env("dba")));

    // 1. no receipts, blocked spec: the lead cannot plan
    const refused = await call(lead, "plan_add", PLAN_ARGS);
    expect(refused.isError).toBe(true);
    expect(existsSync(join(agents, "plans", FEATURE, "PLAN.md"))).toBe(false);

    // 2. both auditors see the same BLOCKER
    const check = await call(tf, "spec_check", { feature: FEATURE });
    const blocker = (check.structuredContent!.findings as { code: string; severity: string; path: string }[]).find((f) => f.severity === "BLOCKER");
    expect(blocker).toMatchObject({ code: "EXTRA_PAYLOAD_FIELD", path: "api:createTask.request.namev2" });
    const audit = await call(db, "db_spec_audit", { feature: FEATURE });
    expect(JSON.stringify(audit.structuredContent)).toContain("EXTRA_PAYLOAD_FIELD");
    expect(negotiationTickets().map((t) => t.id)).toEqual([expect.stringContaining("EXTRA_PAYLOAD_FIELD")]);

    // a blocked spec gives a blocked receipt
    expect((await call(tf, "spec_receipt", { feature: FEATURE })).structuredContent!.verdict).toBe("blocked");
    expect(specStatus(agents, FEATURE).clean).toBe(false);

    // 3. both pick A -> the lead gets one recommended question for the user
    await respondAll(tf, db, "A");
    const q = await call(tf, "spec_synthesize_for_user", { feature: FEATURE });
    expect(q.structuredContent!.question).toContain("recommended: 1A");

    // 4. the user answers 1A: the DB spec gains the field
    const p = specPaths(agents, FEATURE);
    const dbSpec = readFileSync(p.db, "utf8");
    expect(dbSpec).toContain("  tags: string[]\n");
    writeFileSync(p.db, dbSpec.replace("  tags: string[]\n", "  tags: string[]\n  namev2: string\n"));

    // 5. the spec changed, so any earlier receipt is stale; re-check is clean, fresh receipts clear the gate
    expect(specStatus(agents, FEATURE).clean).toBe(false);
    const recheck = await call(tf, "spec_check", { feature: FEATURE });
    expect((recheck.structuredContent!.findings as { severity: string }[]).some((f) => f.severity === "BLOCKER")).toBe(false);
    await bothReceipts(tf, db);
    const status = JSON.parse((await call(lead, "spec_status", { feature: FEATURE })).content[0]!.text);
    expect(status.clean).toBe(true);

    // 6. plan_add writes the plan; the plan board has no banner
    const planned = await call(lead, "plan_add", PLAN_ARGS);
    expect(planned.isError, planned.content[0]!.text).toBeFalsy();
    expect(existsSync(join(agents, "plans", FEATURE, "PLAN.md"))).toBe(true);
    const board = new ProjectBoards({ root, agentDir: agents }).get("plan")!;
    expect(board.banner).toBeUndefined();
    expect(board.columns.flatMap((c) => c.cards.map((k) => k.title))).toEqual(["first", "second"]);
  });

  it("variant: the user answers KEEP -> spec_waive -> receipts -> plan_add records the waiver", async () => {
    const lead = await connectLead();
    const tf = await connectAuditor(createTaskflowServer(env("taskflow")));
    const db = await connectAuditor(createDatabaseServer(env("dba")));

    await call(tf, "spec_check", { feature: FEATURE });
    await call(db, "db_spec_audit", { feature: FEATURE });
    await respondAll(tf, db, "A");
    const q = await call(tf, "spec_synthesize_for_user", { feature: FEATURE });
    expect(q.structuredContent!.question).toContain("KEEP");

    // the user answers 1KEEP: the lead waives that exact finding
    const waived = await call(lead, "spec_waive", { feature: FEATURE, code: "EXTRA_PAYLOAD_FIELD", path: "api:createTask.request.namev2", reason: "client sends it, not stored", answerQuote: "1KEEP" });
    expect(waived.isError, waived.content[0]!.text).toBeFalsy();

    await bothReceipts(tf, db);
    const planned = await call(lead, "plan_add", PLAN_ARGS);
    expect(planned.isError, planned.content[0]!.text).toBeFalsy();
    expect(JSON.parse(planned.content[0]!.text).waivers).toBe(1);
    expect(readFileSync(join(agents, "plans", FEATURE, "PLAN.md"), "utf8").split("\n")[0]).toContain("waivers=1");

    const lines = readFileSync(join(agents, "knowledge", "decisions", `${FEATURE}-waivers.md`), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("EXTRA_PAYLOAD_FIELD");
  });
});
