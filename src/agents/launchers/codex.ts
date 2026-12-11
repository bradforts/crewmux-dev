import { HARNESS_MCP_NAME } from "../../protocol/index.js";
import { homedir } from "node:os";
import type { StdioServer } from "../../config/role-mcp.js";
import { HARNESS_ENV, harnessEnv, type AgentLauncher } from "../launcher.js";
import { autoCompactArgs } from "../presets.js";

/** TOML basic string — JSON string escaping is a valid subset. */
const toml = (s: string) => JSON.stringify(s);

/** `-c` overrides that register one stdio MCP server (command, args, inline-table env). */
const stdioServerArgs = (s: StdioServer): string[] => {
  const env = Object.entries(s.env).map(([k, v]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : toml(k)}=${toml(v)}`).join(",");
  const key = `mcp_servers.${s.name}`;
  return [
    "-c", `${key}.command=${toml(s.command)}`,
    "-c", `${key}.args=${JSON.stringify(s.args)}`,
    "-c", `${key}.env={${env}}`,
    "-c", `${key}.default_tools_approval_mode="approve"`,
  ];
};

/**
 * Codex interactive UI. MCP over streamable HTTP with the token read from an env var
 * (bearer_token_env_var), role prompt as developer_instructions. All via -c overrides,
 * so ~/.codex/config.toml is never modified.
 */
export const codexLauncher: AgentLauncher = {
  kind: "codex",
  presetSessionId: () => false,
  build(def, ctx) {
    const model = ctx.model ?? def.model;
    return {
      command: def.command ?? "codex",
      args: [
        ...(ctx.resumeId ? ["resume"] : []), // `codex resume [OPTIONS] <id>` takes the same -c/-m options
        "-c", `mcp_servers.${HARNESS_MCP_NAME}.url=${toml(ctx.mcpUrl)}`,
        "-c", `mcp_servers.${HARNESS_MCP_NAME}.bearer_token_env_var=${toml(HARNESS_ENV.token)}`,
        // harness tools only talk to the harness — no per-call prompt (shell/file approvals are untouched)
        "-c", `mcp_servers.${HARNESS_MCP_NAME}.default_tools_approval_mode="approve"`,
        "-c", `developer_instructions=${toml(ctx.systemPrompt)}`,
        ...(ctx.stdioServers ?? []).flatMap(stdioServerArgs),
        // Codex ≥0.155 ships built-in collaboration.send_message / list_agents; the model picked those
        // instead of ours and messages never arrived. The harness is the multi-agent layer here.
        "-c", "features.multi_agent=false",
        ...(model ? ["-m", model] : []),
        ...autoCompactArgs(def, ctx.compactAt, homedir()),
        ...def.args,
        ...(ctx.resumeId ? [ctx.resumeId] : []),
      ],
      env: harnessEnv(ctx),
    };
  },
};
