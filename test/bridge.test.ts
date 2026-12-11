import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HarnessMcpServer } from "../src/bridge/mcp-server.js";
import { TOOL_DESCRIPTIONS, ToolError, type BoardAccess, type PreviewAccess, type ProposalAccess, type ProposalView, ProposalError, type BridgeDeps, type CallerIdentity, type MessageAccess, type MessagePage } from "../src/bridge/tools.js";
import { EventBus } from "../src/core/event-bus.js";
import { PathPolicy } from "../src/core/policy-engine.js";
import { SessionRegistry } from "../src/core/session-registry.js";
import { PolicyConfig } from "../src/config/schema.js";
import type { Board, HarnessEvent } from "../src/protocol/index.js";
import { ProjectBoards } from "../src/runtime/project-boards.js";
import { specPaths, writeReceipt } from "../src/spec/store.js";
import { specStatus } from "../src/spec/status.js";

let server: HarnessMcpServer;
let compactCalls: { by: string; target: string; focus: string }[];
let usageOf: Map<string, { tokens: number; window?: number }>;
let contextNotes: Map<string, string>;
let sessions: SessionRegistry;
let events: HarnessEvent[];
let agentDir: string;
let worktree: string;
let stored: Map<string, Board>;
let previewFake: PreviewAccess | undefined;
let previewCalls: string[];
let proposalFake: ProposalAccess | undefined;
let readCalls: { role: string; limit: number }[];
const VIEW_TOKEN = "view-token-for-tests";
const NOW = 1_758_000_000_000;
const PAGE: MessagePage = {
  messages: [{ seq: 1, ts: NOW, from: "coder", to: "planner", type: "request", content: "hi", artifacts: [] }],
  more: true,
  plan: "plan.md",
  runId: "r_1",
  baseBranch: "main",
};

const addSession = (id: string, role: string, agentId: string) =>
  sessions.add({ id, runId: "r_1", role, agentId, kind: "custom", cwd: worktree, window: `@${id}`, pane: `%${id}`, status: "running" });
const identity = (sessionId: string, role: string, agentId: string): CallerIdentity => ({ runId: "r_1", sessionId, role, agentId, cwd: worktree });

const connect = async (token: string) => {
  const client = new Client({ name: "test-agent", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
};
const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: r.isError ?? false, text: r.content[0]!.text };
};
const messages = () => events.flatMap((e) => (e.type === "message" ? [e.envelope] : []));

let bridgeDeps: BridgeDeps;

beforeEach(async () => {
  const root = mkdtempSync(join(tmpdir(), "harness-"));
  agentDir = join(root, ".agents");
  worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  events = [];
  const bus = new EventBus();
  bus.subscribe((e) => events.push(e));
  sessions = new SessionRegistry(bus);
  addSession("s_planner", "planner", "claude");
  addSession("s_coder", "coder", "codex");
  readCalls = [];
  compactCalls = [];
  usageOf = new Map([["coder", { tokens: 180000, window: 258400 }]]);
  contextNotes = new Map();
  stored = new Map();
  previewFake = undefined;
  previewCalls = [];
  proposalFake = undefined;
  // In-memory stand-in for the runtime's board storage (the interface bridge is given).
  const boards: BoardAccess = {
    viewToken: VIEW_TOKEN,
    page: () => "<!doctype html><title>board</title>",
    get: (name) => (name === "team" ? { name: "team", updatedAt: NOW, title: "Team", kpis: [], columns: [{ id: "c", title: "c", cards: [] }], edges: [] } : stored.get(name)),
    list: () => [...stored.values()].map((b) => ({ name: b.name, title: b.title, source: "agent" as const, updatedAt: b.updatedAt })),
    put: (b) => void stored.set(b.name, b),
    get previews() { return previewFake; },
    get proposals() { return proposalFake; },
  };
  const messageAccess: MessageAccess = {
    canRead: (r) => r === "coordinator",
    read: (role, limit) => {
      readCalls.push({ role, limit });
      return PAGE;
    },
  };
  bridgeDeps = {
    boards, messages: messageAccess, now: () => NOW,
    bus, sessions, policy: new PathPolicy(PolicyConfig.parse({ paths: { deny: ["*.env"] } })), agentDir,  leadRole: "planner",
    usage: (role) => usageOf.get(role),
    contextNote: (role) => contextNotes.get(role),
    compact: async (by, target, focus) => {
      if (target === "nobody") throw new ToolError(`no running agent with role "nobody"`);
      compactCalls.push({ by, target, focus });
    },
  };
  server = new HarnessMcpServer(bridgeDeps);
  await server.start();
});
afterEach(() => server.stop());

describe("harness MCP bridge", () => {
  it("rejects requests without a valid session token", async () => {
    const res = await fetch(server.url, { method: "POST", headers: { "content-type": "application/json", Authorization: "Bearer nope" }, body: "{}" });
    expect(res.status).toBe(401);
  });

  it("exposes the 12 harness tools", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["ask_user", "compact", "guide", "list_agents", "plan_add", "read_messages", "report_artifact", "send_message", "spec_status", "spec_waive", "submit_review", "update_board"]);
    await client.close();
  });

  it("read_messages: refused for roles without watch", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    const r = await call(client, "read_messages");
    expect(r.isError).toBe(true);
    expect(r.text).toBe("read_messages is only for roles with watch in roles.yaml");
    expect(readCalls).toEqual([]);
    await client.close();
  });

  it("read_messages: coordinator gets the page; role comes from the token, limit defaults to 100", async () => {
    addSession("s_coord", "coordinator", "claude");
    const client = await connect(server.issueToken(identity("s_coord", "coordinator", "claude")));
    const r = await call(client, "read_messages", { role: "planner" });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toEqual(PAGE);
    expect(readCalls).toEqual([{ role: "coordinator", limit: 100 }]);
    await client.close();
  });

  it("read_messages: refused when the harness gives the bridge no message feed", async () => {
    const bare = new HarnessMcpServer({
      bus: new EventBus(), sessions, policy: new PathPolicy(PolicyConfig.parse({ paths: { deny: [] } })), agentDir,
    });
    await bare.start();
    try {
      const client = new Client({ name: "test-agent", version: "0" });
      const token = bare.issueToken(identity("s_coord", "coordinator", "claude"));
      await client.connect(new StreamableHTTPClientTransport(new URL(bare.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      const r = (await client.callTool({ name: "read_messages", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toBe("read_messages is not available in this harness");
      await client.close();
    } finally {
      await bare.stop();
    }
  });

  it("onRequest sees the caller of every authenticated request, never a rejected one", async () => {
    const seen: string[] = [];
    const hooked = new HarnessMcpServer({
      bus: new EventBus(), sessions, policy: new PathPolicy(PolicyConfig.parse({ paths: { deny: [] } })), agentDir,
    }, undefined, (caller) => seen.push(caller.sessionId));
    await hooked.start();
    try {
      await fetch(hooked.url, { method: "POST", headers: { "content-type": "application/json", Authorization: "Bearer nope" }, body: "{}" });
      expect(seen).toEqual([]);
      const client = new Client({ name: "test-agent", version: "0" });
      const token = hooked.issueToken(identity("s_coord", "coordinator", "claude"));
      await client.connect(new StreamableHTTPClientTransport(new URL(hooked.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      expect(seen.length).toBeGreaterThan(0);
      expect(new Set(seen)).toEqual(new Set(["s_coord"]));
      await client.close();
    } finally {
      await hooked.stop();
    }
  });

  it("read_messages: limit above 200 is rejected by the schema", async () => {
    addSession("s_coord", "coordinator", "claude");
    const client = await connect(server.issueToken(identity("s_coord", "coordinator", "claude")));
    expect((await call(client, "read_messages", { limit: 500 })).isError).toBe(true);
    expect(readCalls).toEqual([]);
    await client.close();
  });

  it("list_agents shows self and live peers only", async () => {
    addSession("s_gone", "reviewer", "claude");
    sessions.setStatus("s_gone", "exited");
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    const r = JSON.parse((await call(client, "list_agents")).text);
    expect(r.you).toEqual({ role: "planner", agentId: "claude" });
    expect(r.peers.map((p: { role: string }) => p.role)).toEqual(["coder"]);
    await client.close();
  });

  it("send_message: sender comes from the token; artifact attach round-trip", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    writeFileSync(join(worktree, "analysis.md"), "race in session.ts:128");
    const art = JSON.parse((await call(client, "report_artifact", { kind: "analysis", path: "analysis.md" })).text);
    const created = events.find((e) => e.type === "artifact.created");
    expect(created?.type === "artifact.created" && readFileSync(join(agentDir, "state", "artifacts", created.artifact.path), "utf8")).toBe("race in session.ts:128");

    const sent = await call(client, "send_message", { to: "coder", content: "use single-flight", artifacts: [art.artifactId] });
    expect(JSON.parse(sent.text).status).toBe("queued");
    expect(messages()[0]).toMatchObject({ from: "planner", to: "coder", type: "request", artifacts: [art.artifactId] });
    await client.close();
  });

  it("blocks path escapes, symlink escapes and policy-denied files", async () => {
    const client = await connect(server.issueToken(identity("s_coder", "coder", "codex")));
    writeFileSync(join(worktree, "..", "outside.txt"), "secret");
    symlinkSync(join(worktree, "..", "outside.txt"), join(worktree, "link.txt"));
    mkdirSync(join(worktree, "config"));
    writeFileSync(join(worktree, "config", "prod.env"), "KEY=x");

    expect((await call(client, "report_artifact", { kind: "file", path: "../outside.txt" })).text).toMatch(/escapes/);
    expect((await call(client, "report_artifact", { kind: "file", path: "link.txt" })).text).toMatch(/escapes/);
    expect((await call(client, "report_artifact", { kind: "file", path: "/etc/passwd" })).text).toMatch(/relative/);
    expect((await call(client, "report_artifact", { kind: "file", path: "config/prod.env" })).text).toMatch(/denied by policy/);
    expect(events.some((e) => e.type === "artifact.created")).toBe(false);
    await client.close();
  });

  it("rejects unknown/exited recipients and self-messages", async () => {
    addSession("s_gone", "reviewer", "claude");
    sessions.setStatus("s_gone", "exited");
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    expect((await call(client, "send_message", { to: "mallory", content: "x" })).text).toMatch(/no running agent with role "mallory" \(running: planner, coder\)/);
    expect((await call(client, "send_message", { to: "reviewer", content: "x" })).text).toMatch(/no running agent/);
    expect((await call(client, "send_message", { to: "planner", content: "x" })).text).toMatch(/yourself/);
    expect(messages()).toEqual([]);
    await client.close();
  });

  it("submit_review and ask_user produce typed envelopes", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    await call(client, "submit_review", { to: "coder", verdict: "request_changes", notes: "[MAJOR] missing test" });
    await call(client, "ask_user", { question: "ship it?" });
    expect(messages()).toMatchObject([
      { from: "planner", to: "coder", type: "review_result", verdict: "request_changes" },
      { from: "planner", to: "user", type: "question", content: "ship it?" },
    ]);
    await client.close();
  });

  it("ask_user: a plain question is unchanged", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    await call(client, "ask_user", { question: "ship it?" });
    expect(messages()[0]).toMatchObject({ type: "question", content: "ship it?" });
    expect(messages()[0]).not.toHaveProperty("proposal");
    await client.close();
  });

  it("ask_user: options resolve base and commits to full shas and record changed files", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    bridgeDeps.resolveCommit = async (ref) => ({ b1: "1".repeat(40), o1: "2".repeat(40) })[ref];
    bridgeDeps.changedFiles = async () => ["src/a.ts"];
    const r = await call(client, "ask_user", {
      question: "which sign-up page?", item: "หน้าสมัคร", base: "b1", path: "/register",
      options: [{ id: "a", title: "Short form", pros: ["fast"], cons: [], commit: "o1" }],
    });
    expect(r.isError, r.text).toBe(false);
    expect(messages()[0]!.proposal).toMatchObject({
      base: "1".repeat(40), path: "/register", item: "หน้าสมัคร",
      options: [{ id: "a", commit: "2".repeat(40), files: ["src/a.ts"], title: "Short form" }],
    });
    await client.close();
  });

  it("ask_user: changes pass into the proposal; more than 5 or over 200 chars are refused", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    bridgeDeps.resolveCommit = async (ref) => ({ b1: "1".repeat(40), o1: "2".repeat(40) })[ref];
    const o = [{ id: "a", title: "A", commit: "o1" }];
    const ok = await call(client, "ask_user", { question: "q", base: "b1", options: o, changes: ["pin 1: bigger", "note: more air"] });
    expect(ok.isError, ok.text).toBe(false);
    expect(messages().at(-1)!.proposal?.changes).toEqual(["pin 1: bigger", "note: more air"]);
    expect((await call(client, "ask_user", { question: "q", base: "b1", options: o, changes: Array(6).fill("x") })).isError).toBe(true);
    expect((await call(client, "ask_user", { question: "q", base: "b1", options: o, changes: ["x".repeat(201)] })).isError).toBe(true);
    await client.close();
  });

  it("ask_user: options without base, an unknown ref, or duplicate ids are refused", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    bridgeDeps.resolveCommit = async (ref) => (ref === "nope" ? undefined : ref.padEnd(40, "0"));
    const opt = (id: string, commit = "o1") => ({ id, title: "t", commit });
    const noBase = await call(client, "ask_user", { question: "q", options: [opt("a")] });
    const unknown = await call(client, "ask_user", { question: "q", base: "b1", options: [opt("a", "nope")] });
    const dup = await call(client, "ask_user", { question: "q", base: "b1", options: [opt("a"), opt("a", "o2")] });
    expect([noBase.isError, unknown.isError, dup.isError]).toEqual([true, true, true]);
    expect(noBase.text).toMatch(/base/);
    expect(unknown.text).toMatch(/is not a commit in this repository/);
    expect(dup.text).toMatch(/unique/);
    expect(messages()).toEqual([]);
    await client.close();
  });

  it("ask_user: a path that does not start with / is refused", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    bridgeDeps.resolveCommit = async (ref) => ref.padEnd(40, "0");
    const r = await call(client, "ask_user", {
      question: "q", base: "b1", path: "register", options: [{ id: "a", title: "t", commit: "o1" }],
    });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/path/);
    expect(messages()).toEqual([]);
    await client.close();
  });

  it("ask_user: the description tells a proposer to keep working", () => {
    expect(TOOL_DESCRIPTIONS.ask_user).toContain("end your turn");
    expect(TOOL_DESCRIPTIONS.ask_user).toContain("continue");
  });

  it("guide: lists topics, and returns the matching manual sections for a question", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    const all = JSON.parse((await call(client, "guide")).text);
    expect(all.topics.length).toBeGreaterThan(10);
    const r = JSON.parse((await call(client, "guide", { topic: "bypass permissions" })).text);
    expect(r.found).toBeGreaterThan(0);
    expect(r.sections.map((s: { text: string }) => s.text).join("\n")).toContain("--dangerously-skip-permissions");
    const boards = JSON.parse((await call(client, "guide", { topic: "board update_board" })).text);
    expect(boards.sections.map((s: { text: string }) => s.text).join("\n")).toContain('"style": "dashed"');
    await client.close();
  });

  it("guide: finds the layout recipe of every board kind (what the preamble points agents to)", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    const expected: Record<string, RegExp> = {
      plan: /plan\.md/, release: /Checks · Tests · Docs · Ship/, review: /BLOCKER · MAJOR · MINOR/,
      debug: /Symptom · Hypotheses · Evidence · Fix/, handoff: /Done · In progress · Next · Open questions · Files/,
    };
    for (const [kind, layout] of Object.entries(expected)) {
      const r = JSON.parse((await call(client, "guide", { topic: `board ${kind}` })).text);
      const recipe = (r.sections as { title: string; text: string }[]).find((s) => s.title.startsWith(`Board recipe: ${kind}`));
      expect(recipe, `${kind}: got ${r.sections.map((s: { title: string }) => s.title).join(" | ")}`).toBeDefined();
      expect(recipe!.text, kind).toMatch(layout);
    }
    await client.close();
  });

  it('guide("spec") returns the whole spec format: block grammar, field types and every finding code', async () => {
    const client = await connect(server.issueToken(identity("s_taskflow", "taskflow", "claude")));
    const r = JSON.parse((await call(client, "guide", { topic: "spec" })).text);
    const sections = r.sections as { doc: string; title: string; text: string }[];
    expect(sections[0]!.doc).toBe("spec");
    const titles = sections.filter((s) => s.doc === "spec").map((s) => s.title);
    expect(titles).toContain("1. Block grammar");
    expect(titles).toContain("SPEC_PARSE_ERROR (both, BLOCKER)");
    expect(titles).toContain("MISSING_ID (database, BLOCKER)");
    expect(sections.map((s) => s.text).join("\n")).toContain("`ref(<collection>)`");
    const all = JSON.parse((await call(client, "guide")).text);
    expect(all.topics).toContain("[spec] 1. Block grammar");
    await client.close();
  });

  it("the role prompts point at guide(\"spec\"), not at a path inside the crewmux-leap install", () => {
    for (const p of ["planner", "taskflow", "dba"]) {
      const text = readFileSync(join(import.meta.dirname, "..", "templates", ".agents", "prompts", `${p}.md`), "utf8");
      expect(text, p).toContain('guide("spec")');
      expect(text, p).not.toContain("docs/spec-format.md");
    }
  });

  it("guide: finds the preview recipe and the checklist layout", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    const pv = JSON.parse((await call(client, "guide", { topic: "preview" })).text);
    const pvText = (pv.sections as { text: string }[]).map((s) => s.text).join("\n");
    expect(pvText).toContain("before");
    expect(pvText).toContain("after");
    expect(pvText).toContain("layout");
    const progress = JSON.parse((await call(client, "guide", { topic: "board progress" })).text);
    expect((progress.sections as { text: string }[]).map((s) => s.text).join("\n")).toContain("checklist");
    await client.close();
  });

  it("update_board: preview refs are resolved to full shas; unknown refs are refused", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    const withPreview = (before: string, after: string) => ({
      ...plan, layout: "checklist", edges: [],
      columns: [{ id: "c", title: "c", cards: [{ id: "a", title: "signup", status: "done", preview: { changes: [{ kind: "new", text: "Sign-up page" }], before, after } }] }],
    });
    const preview = () => stored.get("pv")!.columns[0]!.cards[0]!.preview;
    // without resolveCommit refs are stored unchanged
    expect((await call(client, "update_board", { name: "pv", board: withPreview("94fa36d", "HEAD~1") })).isError).toBe(false);
    expect(preview()).toMatchObject({ before: "94fa36d", after: "HEAD~1", path: "/" });
    stored.clear();

    const full = "94fa36d" + "0".repeat(33);
    bridgeDeps.resolveCommit = async (ref) => (ref === "94fa36d" ? full : undefined);
    expect((await call(client, "update_board", { name: "pv", board: withPreview("94fa36d", "94fa36d") })).isError).toBe(false);
    expect(preview()).toMatchObject({ before: full, after: full });
    stored.clear();

    const bad = await call(client, "update_board", { name: "pv", board: withPreview("94fa36d", "nope") });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("nope");
    expect(stored.size).toBe(0);
    expect(bad.text).toContain('card "a"');
    await client.close();
  });

  it("update_board: each distinct ref is resolved once, at most 8 at a time", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    const refs = Array.from({ length: 30 }, (_, i) => `r${i}`);
    const cards = refs.map((r, i) => ({
      id: `k${i}`, title: "t", status: "done",
      preview: { changes: [{ kind: "new", text: "x" }], before: "base", after: r }, // "base" on every card
    }));
    const asked: string[] = [];
    let inFlight = 0;
    let most = 0;
    bridgeDeps.resolveCommit = async (ref) => {
      asked.push(ref);
      most = Math.max(most, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return ref.padEnd(40, "0");
    };
    const res = await call(client, "update_board", { name: "many", board: { ...plan, layout: "checklist", edges: [], columns: [{ id: "c", title: "c", cards }] } });
    expect(res.isError, res.text).toBe(false);
    expect(asked.filter((r) => r === "base")).toHaveLength(1);
    expect(asked).toHaveLength(31);
    expect(most).toBeLessThanOrEqual(8);
    expect(stored.get("many")!.columns[0]!.cards[7]!.preview).toMatchObject({ before: "base".padEnd(40, "0"), after: "r7".padEnd(40, "0") });
    await client.close();
  });

  it("update_board: plan, progress and summary default to the checklist layout; an explicit layout wins", async () => {
    const client = await connect(server.issueToken(identity("s_coordinator", "coordinator", "claude")));
    for (const name of ["plan", "progress", "summary"]) {
      expect((await call(client, "update_board", { name, board: plan })).isError, name).toBe(false);
      expect(stored.get(name)?.layout, name).toBe("checklist");
    }
    await call(client, "update_board", { name: "progress", board: { ...plan, layout: "columns" } });
    expect(stored.get("progress")?.layout).toBe("columns");
    await call(client, "update_board", { name: "release-2", board: { ...plan, kind: "release", banner: { text: "GO", status: "done" } } });
    expect(stored.get("release-2")?.layout).toBeUndefined();
    await client.close();
  });

  it("update_board: kind is stored; a release board must say GO or NO-GO", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    const noBanner = await call(client, "update_board", { name: "release-1", board: { ...plan, kind: "release", banner: undefined } });
    expect(noBanner.isError).toBe(true);
    expect(noBanner.text).toMatch(/must start with "GO" or "NO-GO"/);
    const vague = await call(client, "update_board", { name: "release-1", board: { ...plan, kind: "release", banner: { text: "GOOD so far", status: "active" } } });
    expect(vague.isError).toBe(true);
    const badKind = await call(client, "update_board", { name: "release-1", board: { ...plan, kind: "party" } });
    expect(badKind.isError).toBe(true);
    expect(stored.size).toBe(0);
    for (const text of ["NO-GO — e2e red", "GO"]) {
      const ok = await call(client, "update_board", { name: "release-1", board: { ...plan, kind: "release", banner: { text, status: "done" } } });
      expect(ok.isError, text).toBe(false);
    }
    expect(stored.get("release-1")).toMatchObject({ kind: "release", banner: { text: "GO" } });
    await client.close();
  });

  it("list_agents reports each agent's context size when known", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    const r = JSON.parse((await call(client, "list_agents")).text);
    expect(r.yourContext).toBe("unknown");
    expect(r.peers[0].context).toBe("180000 tokens (70% of 258400)");
    await client.close();
  });

  it("list_agents says unknown — never the pre-compaction number — and reports a compaction that did not take", async () => {
    usageOf.delete("coder"); // what the harness does once a role is compacted: the old size is meaningless
    contextNotes.set("coder", "the compaction requested at 14:31 did not take effect (context still 860603 tokens)");
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    const r = JSON.parse((await call(client, "list_agents")).text);
    expect(r.peers[0].context).not.toContain("180000");
    expect(r.peers[0].context).toBe("unknown · the compaction requested at 14:31 did not take effect (context still 860603 tokens)");
    await client.close();
  });

  it("compact: defaults to yourself, can target another role; the requester comes from the token", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    await call(client, "compact", { focus: "keep the API decision" });
    await call(client, "compact", { target: "coder" });
    expect(compactCalls).toEqual([
      { by: "planner", target: "planner", focus: "keep the API decision" },
      { by: "planner", target: "coder", focus: "" },
    ]);
    const bad = await call(client, "compact", { target: "nobody" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/no running agent/);
    await client.close();
  });

  it("revoked tokens stop working", async () => {
    const token = server.issueToken(identity("s_planner", "planner", "claude"));
    server.revokeToken(token);
    await expect(connect(token)).rejects.toThrow();
  });

  const plan = {
    title: "Release plan",
    banner: { text: "blocked on review", status: "blocked" },
    kpis: [{ label: "tests", value: "13/13", status: "done" }],
    columns: [{ id: "build", title: "Build", cards: [
      { id: "a", title: "schema", status: "done", tier: "runtime" },
      { id: "b", title: "template", status: "active", tags: ["ui"] },
    ] }],
    edges: [{ from: "a", to: "b", style: "dashed" }],
    outOfScope: ["deploy"],
  };

  it("update_board: saves the board; updatedBy comes from the token, updatedAt from the harness clock", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    // an agent trying to set the author/time itself is ignored — those fields are not part of the input
    const r = await call(client, "update_board", { name: "plan", board: { ...plan, updatedBy: "coder", updatedAt: 1 } });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toMatchObject({ name: "plan", status: "saved" });
    expect(stored.get("plan")).toMatchObject({ name: "plan", updatedBy: "planner", updatedAt: NOW, title: "Release plan" });
    expect(stored.get("plan")?.columns[0]?.cards[1]).toEqual({ id: "b", title: "template", status: "active", tags: ["ui"] });
    expect(events.some((e) => e.type === "board.updated" && e.name === "plan" && e.by === "planner")).toBe(true);
    await client.close();
  });

  it("update_board: rejects bad shapes with a message the agent can act on, and the reserved team board", async () => {
    const client = await connect(server.issueToken(identity("s_planner", "planner", "claude")));
    const badStatus = await call(client, "update_board", { name: "plan", board: { ...plan, columns: [{ id: "x", title: "X", cards: [{ id: "c", title: "t", status: "finished" }] }], edges: [] } });
    expect(badStatus.isError).toBe(true);
    expect(badStatus.text).toMatch(/status/);
    const badEdge = await call(client, "update_board", { name: "plan", board: { ...plan, edges: [{ from: "a", to: "ghost" }] } });
    expect(badEdge.isError).toBe(true);
    expect(badEdge.text).toMatch(/no card with id "ghost"/);
    const badName = await call(client, "update_board", { name: "../etc", board: plan });
    expect(badName.isError).toBe(true);
    expect(badName.text).toMatch(/lowercase/);
    const reserved = await call(client, "update_board", { name: "proposals", board: plan });
    expect(reserved.isError).toBe(true);
    expect(reserved.text).toBe('board "proposals" is reserved');
    const team = await call(client, "update_board", { name: "team", board: plan });
    expect(team.isError).toBe(true);
    expect(team.text).toMatch(/generated by the harness/);
    expect(stored.size).toBe(0);
    expect(events.some((e) => e.type === "board.updated")).toBe(false);
    await client.close();
  });

  describe("board pages over HTTP", () => {
    const origin = () => new URL(server.url).origin;
    const get = (path: string) => fetch(`${origin()}${path}`);

    it("listens on 127.0.0.1 only", () => {
      expect(new URL(server.url).hostname).toBe("127.0.0.1");
    });

    it("serves page, board data and list with the view token", async () => {
      stored.set("plan", { name: "plan", updatedAt: NOW, title: "Release plan", kpis: [], columns: [{ id: "c", title: "c", cards: [] }], edges: [] });
      const page = await get(`/board/team?t=${VIEW_TOKEN}`);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toMatch(/text\/html/);
      expect(page.headers.get("referrer-policy")).toBe("no-referrer");
      expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
      const team = await get(`/board/team.json?t=${VIEW_TOKEN}`);
      expect(team.status).toBe(200);
      expect((await team.json()).name).toBe("team");
      const data = await (await get(`/board/plan.json?t=${VIEW_TOKEN}`)).json();
      expect(data.title).toBe("Release plan");
      const list = await get(`/board.json?t=${VIEW_TOKEN}`);
      expect((await list.json()).boards.map((b: { name: string }) => b.name)).toEqual(["plan"]);
      expect((await get(`/board?t=${VIEW_TOKEN}`)).status).toBe(200);
    });

    it("401 without or with a wrong token — the MCP bearer does not count", async () => {
      for (const path of ["/board/team", "/board/team.json", "/board", "/board.json", "/board/team.json?t=nope", `/board/team.json?t=${VIEW_TOKEN}x`]) {
        expect((await get(path)).status, path).toBe(401);
      }
      const mcpToken = server.issueToken(identity("s_planner", "planner", "claude"));
      expect((await get(`/board/team.json?t=${mcpToken}`)).status).toBe(401);
      const withBearer = await fetch(`${origin()}/board/team.json`, { headers: { Authorization: `Bearer ${mcpToken}` } });
      expect(withBearer.status).toBe(401);
    });

    it("404 for unknown or malformed board names; read-only", async () => {
      expect((await get(`/board/nope.json?t=${VIEW_TOKEN}`)).status).toBe(404);
      expect((await get(`/board/..%2Fprivate.json?t=${VIEW_TOKEN}`)).status).toBe(404);
      expect((await get(`/board/UPPER.json?t=${VIEW_TOKEN}`)).status).toBe(404);
      expect((await fetch(`${origin()}/board/team.json?t=${VIEW_TOKEN}`, { method: "POST", body: "{}" })).status).toBe(405);
    });

    describe("proposals", () => {
      const BASE = "c".repeat(40);
      const COMMIT = "d".repeat(40);
      const view = {
        id: "m_1", from: "coder", ts: NOW, question: "which?", item: "login", base: BASE, path: "/app",
        options: [{ id: "a", title: "A", pros: [], cons: [], commit: COMMIT, files: [] }],
      } as unknown as ProposalView;
      let answered: { id: string; answer: unknown }[];
      beforeEach(() => {
        answered = [];
        proposalFake = { list: () => [view], answered: () => [], answer: (id, answer) => void answered.push({ id, answer }) };
      });
      const post = (path: string, opts: { origin?: string | null; type?: string | null; body?: string } = {}) =>
        new Promise<{ status: number; text: string }>((resolve, reject) => {
          const u = new URL(server.url);
          const headers: Record<string, string> = {};
          const o = opts.origin === undefined ? `http://${u.host}` : opts.origin;
          if (o !== null) headers.origin = o;
          const t = opts.type === undefined ? "application/json" : opts.type;
          if (t !== null) headers["content-type"] = t;
          const req = request({ host: u.hostname, port: u.port, path, method: "POST", headers }, (res) => {
            let text = "";
            res.on("data", (d) => (text += d));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
          });
          req.on("error", reject);
          req.end(opts.body ?? JSON.stringify({ kind: "pick", option: "a" }));
        });
      const ans = `/board/proposals/m_1/answer?t=${VIEW_TOKEN}`;

      it("proposals.json lists open proposals; 401 without the token", async () => {
        const res = await get(`/board/proposals.json?t=${VIEW_TOKEN}`);
        expect(res.status).toBe(200);
        expect((await res.json()).proposals.map((p: ProposalView) => p.id)).toEqual(["m_1"]);
        expect((await get("/board/proposals.json")).status).toBe(401);
        proposalFake = undefined;
        expect(await (await get(`/board/proposals.json?t=${VIEW_TOKEN}`)).json()).toEqual({ proposals: [], answered: [] });
      });

      it("proposals.json carries the answered history next to the open proposals", async () => {
        const done = { id: "m_0", from: "coder", question: "q", path: "/app", base: BASE, answeredTs: NOW, answer: { kind: "pick", option: "a" }, chosen: { id: "a", title: "A", commit: COMMIT } };
        proposalFake = { list: () => [view], answered: () => [done] as never, answer: () => {} };
        const body = await (await get(`/board/proposals.json?t=${VIEW_TOKEN}`)).json();
        expect(body.proposals.map((p: ProposalView) => p.id)).toEqual(["m_1"]);
        expect(body.answered).toEqual([done]);
      });

      it("option preview also works for an answered proposal, with its chosen commit only", async () => {
        const OTHER = "e".repeat(40);
        proposalFake = {
          list: () => [], answer: () => {},
          answered: () => [{ id: "m_0", from: "coder", question: "q", path: "/old", base: BASE, answeredTs: NOW, answer: { kind: "pick", option: "b" }, chosen: { id: "b", title: "B", commit: OTHER } }],
        };
        previewFake = {
          start: (sha) => { previewCalls.push(`start ${sha}`); return { state: "ready", port: 4100 }; },
          status: () => undefined, touch: () => {}, release: () => {},
        };
        const res = await fetch(`${origin()}/board/proposals/m_0/preview/b?t=${VIEW_TOKEN}`, { method: "POST" });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          before: { state: "ready", url: "http://localhost:4100/old" },
          after: { state: "ready", url: "http://127.0.0.1:4100/old" },
        });
        expect(previewCalls).toEqual([`start ${BASE}`, `start ${OTHER}`]);
        expect((await get(`/board/proposals/m_0/preview/a?t=${VIEW_TOKEN}`)).status).toBe(404);
        expect((await get(`/board/proposals/nope/preview/b?t=${VIEW_TOKEN}`)).status).toBe(404);
      });

      it("answer: 204 and the answer reaches ProposalAccess.answer once", async () => {
        const res = await post(ans);
        expect(res.status).toBe(204);
        expect(answered).toEqual([{ id: "m_1", answer: { kind: "pick", option: "a" } }]);
      });

      it("answer: refused without the board's Origin, from another origin, without JSON content-type, over 64 KiB, or with a bad body", async () => {
        expect((await post(ans, { origin: null })).status).toBe(403);
        expect((await post(ans, { origin: "http://localhost:1" })).status).toBe(403);
        expect((await post(ans, { type: "text/plain" })).status).toBe(415);
        expect((await post(ans, { body: JSON.stringify({ kind: "changes", note: "x".repeat(70_000) }) })).status).toBe(413);
        expect((await post(ans, { body: "{nope" })).status).toBe(400);
        expect((await post(ans, { body: JSON.stringify({ kind: "bogus" }) })).status).toBe(400);
        expect((await post(`/board/proposals/m_1/answer?t=nope`)).status).toBe(401);
        expect(answered).toEqual([]);
      });

      it("answer: ProposalError statuses pass through", async () => {
        proposalFake = { list: () => [], answered: () => [], answer: () => { throw new ProposalError(409, "already answered"); } };
        const res = await post(ans);
        expect(res.status).toBe(409);
        expect(JSON.parse(res.text)).toEqual({ error: "already answered" });
      });

      it("option preview: POST starts base and the option's commit; DELETE releases both", async () => {
        previewFake = {
          start: (sha) => { previewCalls.push(`start ${sha}`); return { state: "ready", port: 4100 }; },
          status: () => undefined,
          touch: () => {},
          release: (sha) => void previewCalls.push(`release ${sha}`),
        };
        const route = `/board/proposals/m_1/preview/a?t=${VIEW_TOKEN}`;
        const res = await fetch(`${origin()}${route}`, { method: "POST" });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          before: { state: "ready", url: "http://localhost:4100/app" },
          after: { state: "ready", url: "http://127.0.0.1:4100/app" },
        });
        expect(previewCalls).toEqual([`start ${BASE}`, `start ${COMMIT}`]);
        previewCalls = [];
        expect((await fetch(`${origin()}${route}`, { method: "DELETE" })).status).toBe(204);
        expect(previewCalls.sort()).toEqual([`release ${BASE}`, `release ${COMMIT}`]);
        expect((await get(`/board/proposals/m_1/preview/zz?t=${VIEW_TOKEN}`)).status).toBe(404);
        expect((await get(`/board/proposals/nope/preview/a?t=${VIEW_TOKEN}`)).status).toBe(404);
        previewFake = undefined;
        expect((await get(route)).status).toBe(404);
      });
    });

    describe("live previews", () => {
      const BEFORE = "a".repeat(40);
      const AFTER = "b".repeat(40);
      const putBoard = (name: string, cards: Board["columns"][number]["cards"]) =>
        stored.set(name, { name, updatedAt: NOW, title: name, kpis: [], columns: [{ id: "c", title: "c", cards }], edges: [] });
      const previewCard = { id: "k1", title: "t", status: "active" as const, preview: { changes: [{ kind: "new" as const, text: "x" }], before: BEFORE, after: AFTER, path: "/app" } };
      const route = (board: string, card: string, tok = VIEW_TOKEN) => `/board/${board}/preview/${card}?t=${tok}`;
      beforeEach(() => {
        putBoard("pv", [previewCard, { id: "plain", title: "p", status: "todo" as const }]);
        putBoard("other", []);
        previewFake = {
          start: (sha) => {
            previewCalls.push(`start ${sha}`);
            return { state: "starting" };
          },
          status: (sha) => {
            previewCalls.push(`status ${sha}`);
            return sha === BEFORE ? { state: "ready", port: 4001, framable: true } : undefined;
          },
          touch: (sha) => void previewCalls.push(`touch ${sha}`),
          release: (sha) => void previewCalls.push(`release ${sha}`),
        };
      });

      it("preview: POST starts both commits of that card, GET reports and touches", async () => {
        const post = await fetch(`${origin()}${route("pv", "k1")}`, { method: "POST" });
        expect(post.status).toBe(200);
        expect(await post.json()).toEqual({ before: { state: "starting" }, after: { state: "starting" } });
        expect(previewCalls).toEqual([`start ${BEFORE}`, `start ${AFTER}`]);
        previewCalls = [];
        const res = await get(route("pv", "k1"));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          before: { state: "ready", url: "http://localhost:4001/app", framable: true },
          after: { state: "none" },
        });
        expect(previewCalls.filter((c) => c.startsWith("touch")).sort()).toEqual([`touch ${BEFORE}`, `touch ${AFTER}`]);
        expect(previewCalls.some((c) => c.startsWith("start"))).toBe(false);
      });

      it("preview: after side uses 127.0.0.1; a side without a ref is none; a throwing start is failed", async () => {
        putBoard("half", [{ ...previewCard, preview: { ...previewCard.preview, before: undefined } }]);
        previewFake = {
          start: (sha) => {
            if (sha === AFTER) throw new Error("not a full commit sha");
            return { state: "ready", port: 4002 };
          },
          status: () => ({ state: "ready", port: 4003 }),
          touch: () => {},
          release: () => {},
        };
        const half = await (await get(route("half", "k1"))).json();
        expect(half).toEqual({ before: { state: "none" }, after: { state: "ready", url: "http://127.0.0.1:4003/app" } });
        const posted = await (await fetch(`${origin()}${route("half", "k1")}`, { method: "POST" })).json();
        expect(posted.after).toEqual({ state: "failed", log: "not a full commit sha" });
      });

      it("preview: only cards on that board; unknown card or board → 404; card removed after a rewrite → 404", async () => {
        for (const path of [route("other", "k1"), route("pv", "nope"), route("nope", "k1"), route("pv", "plain")]) {
          expect((await get(path)).status, path).toBe(404);
        }
        expect(previewCalls).toEqual([]);
        putBoard("pv", []);
        expect((await get(route("pv", "k1"))).status).toBe(404);
        expect((await fetch(`${origin()}${route("pv", "k1")}`, { method: "POST" })).status).toBe(404);
      });

      it("preview: not configured → 404 with the docs hint; wrong token → 401; PUT → 405", async () => {
        expect((await get(route("pv", "k1", "nope"))).status).toBe(401);
        expect((await fetch(`${origin()}${route("pv", "k1")}`, { method: "PUT" })).status).toBe(405);
        previewFake = undefined;
        const res = await get(route("pv", "k1"));
        expect(res.status).toBe(404);
        expect((await res.json()).error).toBe("live preview not configured — add a preview block to .agents/config.yaml (docs/usage.md)");
      });

      it("preview: DELETE releases both commits of the card (204); unknown card 404; wrong token 401", async () => {
        const del = (path: string) => fetch(`${origin()}${path}`, { method: "DELETE" });
        const res = await del(route("pv", "k1"));
        expect(res.status).toBe(204);
        expect(await res.text()).toBe("");
        expect(previewCalls.sort()).toEqual([`release ${BEFORE}`, `release ${AFTER}`]);
        previewCalls = [];
        for (const path of [route("pv", "nope"), route("pv", "plain"), route("other", "k1")]) expect((await del(path)).status, path).toBe(404);
        expect((await del(route("pv", "k1", "nope"))).status).toBe(401);
        expect(previewCalls).toEqual([]);
      });

      it("board page CSP allows framing loopback programs only", async () => {
        const page = await get(`/board/team?t=${VIEW_TOKEN}`);
        const csp = page.headers.get("content-security-policy") ?? "";
        expect(csp).toContain("frame-src http://127.0.0.1:* http://localhost:*");
        expect(csp).toContain("default-src 'none'");
        expect(page.headers.get("x-frame-options")).toBe("DENY");
        for (const path of ["/board/team", "/board/team.json", "/board"]) {
          expect((await fetch(`${origin()}${path}?t=${VIEW_TOKEN}`, { method: "POST" })).status, path).toBe(405);
        }
      });
    });
  });
});

describe("lead spec tools", () => {
  const FIX = join(import.meta.dirname, "fixtures/specs");
  const install = (fixture: string, feature = "feat") => {
    const p = specPaths(agentDir, feature);
    mkdirSync(p.dir, { recursive: true });
    cpSync(join(FIX, fixture, "flow.md"), p.flow);
    cpSync(join(FIX, fixture, "db-relationship.md"), p.db);
  };
  const receipts = (feature = "feat") => {
    const s = specStatus(agentDir, feature);
    for (const auditor of ["taskflow", "database"] as const) {
      writeReceipt(agentDir, { feature, auditor, role: auditor, flowSha256: s.flowSha256!, dbSha256: s.dbSha256!, findings: s.findings, verdict: "clean" });
    }
  };
  const lead = () => connect(server.issueToken(identity("s_planner", "planner", "claude")));
  const coder = () => connect(server.issueToken(identity("s_coder", "coder", "codex")));
  const PLAN_ARGS = { feature: "feat", title: "Ship feat", items: ["first", "second"] };

  it("spec_status works for any role", async () => {
    install("clean");
    const r = await call(await coder(), "spec_status", { feature: "feat" });
    expect(r.isError).toBe(false);
    const status = JSON.parse(r.text);
    expect(status.clean).toBe(false);
    expect(status.reasons).toContain("no taskflow receipt");
  });

  it("plan_add: unclean spec -> error listing every reason, nothing written", async () => {
    install("clean");
    const r = await call(await lead(), "plan_add", PLAN_ARGS);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("no taskflow receipt");
    expect(r.text).toContain("no database receipt");
    expect(existsSync(join(agentDir, "plans", "feat", "PLAN.md"))).toBe(false);
    expect(existsSync(join(agentDir, "state", "current-plan"))).toBe(false);
  });

  it("non-lead role is refused by spec_waive and plan_add", async () => {
    install("clean");
    receipts();
    for (const [name, args] of [["plan_add", PLAN_ARGS], ["spec_waive", { feature: "feat", code: "X", path: "p", reason: "r", answerQuote: "q" }]] as const) {
      const r = await call(await coder(), name, args);
      expect(r.isError, name).toBe(true);
      expect(r.text, name).toContain("only the lead role (planner)");
    }
    expect(existsSync(join(agentDir, "plans"))).toBe(false);
  });

  it("plan_add on a clean spec writes PLAN.md and the pointer; the plan board shows the items", async () => {
    install("clean");
    receipts();
    const r = await call(await lead(), "plan_add", PLAN_ARGS);
    expect(r.isError).toBe(false);
    const out = JSON.parse(r.text);
    expect(out.path).toBe(".agents/plans/feat/PLAN.md");
    expect(out.waivers).toBe(0);
    const s = specStatus(agentDir, "feat");
    expect(readFileSync(join(agentDir, "plans", "feat", "PLAN.md"), "utf8")).toBe(
      `<!-- spec-gate feature=feat flow=${s.flowSha256} db=${s.dbSha256} taskflow=${s.receipts.taskflow!.id} database=${s.receipts.database!.id} waivers=0 -->\n# Ship feat\n- [ ] first\n- [ ] second\n`,
    );
    expect(readFileSync(join(agentDir, "state", "current-plan"), "utf8").trim()).toBe(".agents/plans/feat/PLAN.md");
    const board = new ProjectBoards({ root: join(agentDir, ".."), agentDir }).get("plan")!;
    expect(board.columns.flatMap((c) => c.cards.map((k) => k.title))).toEqual(["first", "second"]);
    expect(board.banner).toBeUndefined();
  });

  it("spec_waive: unknown finding -> error; real finding waived with current hashes (not from input), then plan_add records it", async () => {
    install("extra-payload-field");
    const bad = await call(await lead(), "spec_waive", { feature: "feat", code: "EXTRA_PAYLOAD_FIELD", path: "nope:1", reason: "r", answerQuote: "q" });
    expect(bad.isError).toBe(true);
    const blockers = specStatus(agentDir, "feat").findings.filter((x) => x.severity !== "MINOR");
    expect(blockers).toHaveLength(1);
    const f = blockers[0]!;
    const args = { feature: "feat", code: f.code, path: f.path, reason: "accepted", answerQuote: "yes go" };
    const ok = await call(await lead(), "spec_waive", args);
    expect(ok.isError).toBe(false);
    const waiver = JSON.parse(ok.text);
    const s = specStatus(agentDir, "feat");
    expect(waiver.flowSha256).toBe(s.flowSha256);
    expect(waiver.dbSha256).toBe(s.dbSha256);
    expect((await call(await lead(), "spec_waive", args)).isError).toBe(true); // already waived
    receipts();
    const plan = await call(await lead(), "plan_add", PLAN_ARGS);
    expect(plan.isError).toBe(false);
    const text = readFileSync(join(agentDir, "plans", "feat", "PLAN.md"), "utf8");
    expect(text.split("\n")[0]).toContain("waivers=1");
    expect(text).toContain(`> Active waivers: ${f.code} ${f.path}\n`);
  });

  it("spec_status and plan_add: a receipt signed by the lead role does not count", async () => {
    install("clean");
    const s = specStatus(agentDir, "feat");
    writeReceipt(agentDir, { feature: "feat", auditor: "taskflow", role: "taskflow", flowSha256: s.flowSha256!, dbSha256: s.dbSha256!, findings: [], verdict: "clean" });
    writeReceipt(agentDir, { feature: "feat", auditor: "database", role: "planner", flowSha256: s.flowSha256!, dbSha256: s.dbSha256!, findings: [], verdict: "clean" });
    const status = JSON.parse((await call(await coder(), "spec_status", { feature: "feat" })).text);
    expect(status.clean).toBe(false);
    expect(status.reasons).toContain('database receipt was signed by the lead role "planner"');
    const plan = await call(await lead(), "plan_add", PLAN_ARGS);
    expect(plan.isError).toBe(true);
    expect(plan.text).toContain('signed by the lead role "planner"');
    expect(existsSync(join(agentDir, "plans"))).toBe(false);
  });

  it("spec_waive refuses a SPEC_PARSE_ERROR: an unparseable spec cannot be waived", async () => {
    install("spec-parse-error");
    const f = specStatus(agentDir, "feat").findings.find((x) => x.code === "SPEC_PARSE_ERROR")!;
    const r = await call(await lead(), "spec_waive", { feature: "feat", code: f.code, path: f.path, reason: "r", answerQuote: "keep it" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("cannot be waived");
    expect(existsSync(join(agentDir, "state", "spec-waivers", "feat.json"))).toBe(false);
  });

  it("feature names are validated first", async () => {
    for (const name of ["plan_add", "spec_status", "spec_waive"]) {
      const r = await call(await lead(), name, { ...PLAN_ARGS, code: "X", path: "p", reason: "r", answerQuote: "q", feature: "../x" });
      expect(r.isError, name).toBe(true);
    }
    expect(existsSync(join(agentDir, "plans"))).toBe(false);
    expect(existsSync(join(agentDir, "..", "x"))).toBe(false);
  });

  it("plan_add rejects line breaks in title and items", async () => {
    install("clean");
    receipts();
    expect((await call(await lead(), "plan_add", { ...PLAN_ARGS, title: "a\n# b" })).isError).toBe(true);
    expect((await call(await lead(), "plan_add", { ...PLAN_ARGS, items: ["ok", "x\n- [x] y"] })).isError).toBe(true);
    expect(existsSync(join(agentDir, "plans"))).toBe(false);
  });

  it("plan_add rejects empty or oversized item lists", async () => {
    install("clean");
    receipts();
    expect((await call(await lead(), "plan_add", { ...PLAN_ARGS, items: [] })).isError).toBe(true);
    expect((await call(await lead(), "plan_add", { ...PLAN_ARGS, items: Array.from({ length: 101 }, (_, i) => `i${i}`) })).isError).toBe(true);
  });
});
