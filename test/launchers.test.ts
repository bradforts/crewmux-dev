import { describe, expect, it } from "vitest";
import { launcherFor } from "../src/agents/launchers/index.js";
import { HARNESS_ENV, type LaunchContext } from "../src/agents/launcher.js";
import { AgentDefinition } from "../src/config/schema.js";

const TOKEN = "tok_SECRET_123"; // gitleaks:allow — fake token; the tests assert it never reaches argv
const ctx: LaunchContext = { sessionId: "s_1", role: "planner", systemPrompt: 'be "careful"\nline2', mcpUrl: "http://127.0.0.1:4000/mcp", token: TOKEN };
const def = (raw: object) => AgentDefinition.parse(raw);
const argAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe("launchers build the vendor's own CLI command", () => {
  it("claude: mcp config, allowed tools, system prompt, preset session id; token only via env", () => {
    const spec = launcherFor("claude").build(def({ id: "claude", kind: "claude", model: "opus" }), { ...ctx, providerSessionId: "uuid-1" });
    expect(spec.command).toBe("claude");
    const mcp = JSON.parse(argAfter(spec.args, "--mcp-config")!);
    expect(mcp.mcpServers.harness).toEqual({ type: "http", url: ctx.mcpUrl, headers: { Authorization: "Bearer ${HARNESS_MCP_TOKEN}" } });
    expect(argAfter(spec.args, "--allowedTools")).toBe("mcp__harness");
    expect(argAfter(spec.args, "--append-system-prompt")).toBe(ctx.systemPrompt);
    expect(argAfter(spec.args, "--session-id")).toBe("uuid-1");
    expect(argAfter(spec.args, "--model")).toBe("opus");
    expect(spec.args.join(" ")).not.toContain(TOKEN);
    expect(spec.env[HARNESS_ENV.token]).toBe(TOKEN);
  });

  it("codex: -c overrides (valid TOML strings), role model beats agent model; token only via env", () => {
    const spec = launcherFor("codex").build(def({ id: "codex", kind: "codex", model: "a" }), { ...ctx, model: "b" });
    expect(spec.command).toBe("codex");
    expect(spec.args).toContain('mcp_servers.harness.url="http://127.0.0.1:4000/mcp"');
    expect(spec.args).toContain('mcp_servers.harness.bearer_token_env_var="HARNESS_MCP_TOKEN"');
    expect(spec.args).toContain('mcp_servers.harness.default_tools_approval_mode="approve"');
    expect(spec.args).toContain("features.multi_agent=false");
    expect(spec.args).toContain('developer_instructions="be \\"careful\\"\\nline2"');
    expect(argAfter(spec.args, "-m")).toBe("b");
    expect(spec.args.join(" ")).not.toContain(TOKEN);
    expect(spec.env[HARNESS_ENV.token]).toBe(TOKEN);
  });

  it("custom: runs the configured command with everything in env", () => {
    const spec = launcherFor("custom").build(def({ id: "g", kind: "custom", command: "gemini", args: ["--yolo"] }), ctx);
    expect(spec).toEqual({
      command: "gemini",
      args: ["--yolo"],
      env: { HARNESS_MCP_URL: ctx.mcpUrl, HARNESS_MCP_TOKEN: TOKEN, HARNESS_ROLE: "planner", HARNESS_SESSION_ID: "s_1", HARNESS_SYSTEM_PROMPT: ctx.systemPrompt },
    });
  });

  it("custom without command is a config error", () => {
    expect(() => def({ id: "g", kind: "custom" })).toThrow(/requires command/);
  });

  it("user args are appended last so they can override", () => {
    const spec = launcherFor("claude").build(def({ id: "c", kind: "claude", args: ["--permission-mode", "acceptEdits"] }), ctx);
    expect(spec.args.slice(-2)).toEqual(["--permission-mode", "acceptEdits"]);
  });
});

describe("harness preamble", () => {
  it("points every agent at the AI configuration guide and the commands", async () => {
    const { harnessPreamble, AGENT_GUIDE } = await import("../src/runtime/prompt.js");
    const { existsSync } = await import("node:fs");
    expect(existsSync(AGENT_GUIDE)).toBe(true);
    const p = harnessPreamble("web", "planner", "claude", "s_1");
    expect(p).toContain(AGENT_GUIDE);
    expect(p).toContain("guide(topic)");
    expect(p).toContain("crewmux-leap open <role>");
    // boards: one line, pointing at the per-kind recipes
    expect(p.split("\n").filter((l) => l.includes("update_board"))).toHaveLength(1);
    expect(p).toContain('guide("board <kind>")');
    expect(p).not.toContain("read_messages");
    expect(p).not.toContain("[crewmux]"); // only watch roles are sent wake lines
  });

  it("lists read_messages only for a role with watch", async () => {
    const { harnessPreamble } = await import("../src/runtime/prompt.js");
    const p = harnessPreamble("web", "coordinator", "claude", "s_1", { watch: true });
    expect(p).toContain("- read_messages");
    expect(p).toContain('"[crewmux]"');
  });
});

describe("spec gate preamble line", () => {
  const cfg = (roles: Record<string, { mcp: string[] }>, leadRole = "planner") => ({ roles, project: { spec: { leadRole } } }) as never;

  it("names the lead and the auditors from config", async () => {
    const { specGateLine, harnessPreamble } = await import("../src/runtime/prompt.js");
    const line = specGateLine(cfg({ planner: { mcp: [] }, taskflow: { mcp: ["taskflow"] }, dba: { mcp: ["database"] } }));
    expect(line).toBe("Spec gate: lead = planner · flow auditor = taskflow · DB auditor = dba");
    expect(harnessPreamble("web", "coder", "codex", "s_1", { specGate: line })).toContain(line);
  });

  it("lists several auditors, and is omitted when no role audits", async () => {
    const { specGateLine, harnessPreamble } = await import("../src/runtime/prompt.js");
    expect(specGateLine(cfg({ a: { mcp: ["taskflow"] }, b: { mcp: ["taskflow", "database"] } }, "lead"))).toBe("Spec gate: lead = lead · flow auditor = a, b · DB auditor = b");
    expect(specGateLine(cfg({ planner: { mcp: [] } }))).toBeUndefined();
    expect(harnessPreamble("web", "planner", "claude", "s_1")).not.toContain("Spec gate");
  });
});

describe("role stdio MCP servers", () => {
  const s = { name: "taskflow", command: "/usr/bin/node", args: ["/x/cli.js", "mcp", "taskflow"], env: { LEAP_ROLE: "taskflow" } };

  it("claude: role stdio servers join mcpServers and allowedTools", () => {
    const spec = launcherFor("claude").build(def({ id: "claude", kind: "claude" }), { ...ctx, stdioServers: [s] });
    const mcp = JSON.parse(argAfter(spec.args, "--mcp-config")!);
    expect(mcp.mcpServers.taskflow).toEqual({ type: "stdio", command: s.command, args: s.args, env: s.env });
    expect(argAfter(spec.args, "--allowedTools")).toBe("mcp__harness,mcp__taskflow");
  });

  it("codex: role stdio servers as -c mcp_servers.<id>.command/args/env", () => {
    const db = { name: "database", command: "/usr/bin/node", args: ["/x/cli.js", "mcp", "database"], env: { LEAP_ROLE: "dba" } };
    const spec = launcherFor("codex").build(def({ id: "codex", kind: "codex" }), { ...ctx, stdioServers: [db] });
    expect(spec.args).toContain('mcp_servers.database.command="/usr/bin/node"');
    expect(spec.args).toContain('mcp_servers.database.args=["/x/cli.js","mcp","database"]');
    expect(spec.args).toContain('mcp_servers.database.env={LEAP_ROLE="dba"}');
    expect(spec.args).toContain('mcp_servers.database.default_tools_approval_mode="approve"');
  });

  it("no stdioServers → argv identical to before", () => {
    for (const kind of ["claude", "codex"] as const) {
      const d = def({ id: kind, kind });
      expect(launcherFor(kind).build(d, { ...ctx, stdioServers: [] })).toEqual(launcherFor(kind).build(d, ctx));
    }
  });
});
