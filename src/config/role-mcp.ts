import type { LoadedConfig } from "./load.js";

/** Servers implemented by this CLI itself, started as `<self> mcp <id>`. */
export const BUILTIN_MCP = ["taskflow", "database"] as const;

export interface StdioServer {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** The stdio MCP servers a role asked for (roles.yaml → mcp), each with the LEAP_* env it needs. */
export function resolveRoleMcp(cfg: LoadedConfig, role: string, self: string[]): StdioServer[] {
  const leapEnv = { LEAP_ROLE: role, LEAP_PROJECT_ROOT: cfg.root, LEAP_AGENTS_DIR: cfg.dir };
  return (cfg.roles[role]?.mcp ?? []).map((id): StdioServer => {
    if ((BUILTIN_MCP as readonly string[]).includes(id)) {
      return { name: id, command: self[0]!, args: [...self.slice(1), "mcp", id], env: leapEnv };
    }
    const file = cfg.mcpServers.get(id);
    if (!file) throw new Error(`role "${role}": unknown mcp server "${id}"`);
    return { name: id, command: file.command, args: file.args, env: { ...file.env, ...leapEnv } };
  });
}
