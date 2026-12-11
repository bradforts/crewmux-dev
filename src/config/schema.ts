import { isAbsolute } from "node:path";
import { z } from "zod";

const relPath = (what: string) => z.string().min(1).refine((p) => !isAbsolute(p) && !p.startsWith("/") && !/^[A-Za-z]:/.test(p) && !p.replaceAll("\\", "/").split("/").includes(".."), {
  message: `${what} must be a path relative to the project root that stays inside it (no leading / and no ..)`,
});

/** Live before/after previews: how to run the project from a commit checked out into its own worktree. */
export const PreviewConfig = z.object({
  /** Run in the version's worktree. Placeholders: {port}, {sha}, {servicePort}. */
  command: z.string().min(1),
  /** Path polled until HTTP < 500. */
  ready: z.string().startsWith("/").default("/"),
  /** The only env the program gets, besides PATH, HOME, PORT and NODE_ENV. */
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "env names: letters, digits and _"), z.string()).default({}),
  /** Paths symlinked from the project root into each worktree. */
  share: z.array(relPath("preview.share entries")).default(["node_modules"]),
  /** Run once per worktree instead of `share` (e.g. npm ci). */
  setup: z.string().min(1).optional(),
  /** Throwaway backing service, started once per harness run. */
  service: z.object({
    command: z.string().min(1),
    ready: z.literal("tcp").default("tcp"),
  }).optional(),
  /** Stop a preview nobody looked at for this many minutes. */
  idleMinutes: z.number().int().min(1).default(10),
  /** Most programs running at once; the least recently viewed is stopped first. */
  maxRunning: z.number().int().min(2).default(4),
});
export type PreviewConfig = z.infer<typeof PreviewConfig>;

const LOOPBACK_HOST = /^(127\.|localhost$|\[::1\]$)/i;

/** One line per `preview.env` entry that looks like a real host or a credential. Warn-only. */
export function previewEnvWarnings(env: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    const reasons: string[] = [];
    for (const m of value.matchAll(/[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^/@\s]*@)?(\[[^\]]*\]|[^/:\s?#]*)/g)) {
      const host = m[1] ?? "";
      if (!LOOPBACK_HOST.test(host) && !host.startsWith("{")) reasons.push(`points at non-loopback host "${host}"`);
    }
    if (/KEY|TOKEN|SECRET|PASSWORD/i.test(name)) reasons.push("name looks like a credential");
    if (reasons.length) out.push(`${name} ${reasons.join(" and ")}; previews should only use throwaway services`);
  }
  return out;
}

/** .agents/config.yaml */
export const ProjectConfig = z.object({
  version: z.literal(1),
  project: z.string().regex(/^[A-Za-z0-9_-]+$/, "letters, digits, _ and - only (used in tmux session name)"),
  baseBranch: z.string().default("main"),
  /** shared: every agent works in the repo root · worktree: one git worktree per session */
  isolation: z.enum(["shared", "worktree"]).default("shared"),
  compact: z.object({
    /** Agents may compact themselves and others through the `compact` MCP tool. */
    ai: z.boolean().default(true),
    /** Minimum minutes between two AI-requested compactions of the same role. */
    minIntervalMinutes: z.number().nonnegative().default(10),
    /** Seconds to wait for a smaller context reading before reporting that a compaction never ran (0 = never report). */
    verifySeconds: z.number().nonnegative().default(90),
  }).prefault({}),
  delivery: z.object({
    /** Wait between pasting a message and pressing Enter, so the CLI finishes handling the paste. */
    pasteDelayMs: z.number().int().nonnegative().default(300),
  }).prefault({}),
  boards: z.object({
    /** Markdown file the `plan` board is generated from, relative to the project root.
     *  Default: the first of plan.md, PLAN.md, .agents/plan.md that exists. Symlinks are checked at read time. */
    plan: z.string().min(1).refine((p) => !isAbsolute(p) && !/^[A-Za-z]:/.test(p) && !p.replaceAll("\\", "/").split("/").includes(".."), {
      message: "boards.plan must be a path relative to the project root that stays inside it (no leading / and no ..)",
    }).optional(),
  }).prefault({}),
  preview: PreviewConfig.optional(),
  spec: z.object({
    /** Role that leads the spec workflow. */
    leadRole: z.string().default("planner"),
  }).prefault({}),
});
export type ProjectConfig = z.infer<typeof ProjectConfig>;

/**
 * How to drive a CLI the harness has no built-in launcher for — all data, no code.
 * Placeholders in strings: {id} (vendor session id), {url} (harness MCP url), {role}, {cwd},
 * {cwd_urlencoded}; a leading "~/" means the home directory.
 */
const Args = z.array(z.string());
export const CliSpec = z.object({
  /** Role prompt as a flag, e.g. { flag: "--rules" } → ["--rules", <prompt>]. Always also in env HARNESS_SYSTEM_PROMPT. */
  prompt: z.object({ flag: z.string() }).optional(),
  /** Flag for the model, e.g. "-m" → ["-m", <model>]. */
  modelFlag: z.string().optional(),
  session: z.object({
    /** Args for a NEW conversation with a harness-chosen UUID, e.g. ["--session-id", "{id}"]. Omit if the CLI can't take one. */
    new: Args.optional(),
    /** Args to continue a conversation, e.g. ["--resume", "{id}"]. */
    resume: Args,
    /** File that exists only once the conversation has content; resume is skipped without it. */
    exists: z.string().optional(),
  }).optional(),
  mcp: z.object({
    /** Extra args that point the CLI at the harness MCP server, e.g. ["--mcp", "{url}"]. Token: env HARNESS_MCP_TOKEN. */
    args: Args.default([]),
    /** Or a project-level config file the CLI reads; `content` is appended once if its first line is missing. */
    file: z.object({ path: z.string(), content: z.string() }).optional(),
  }).prefault({}),
  /** How to compact the conversation. `command` is typed into the CLI ({focus} = optional instructions);
   *  `auto` are launch args that make the CLI compact by itself at {tokens} (roles.yaml → compactAt). */
  /** `focusMode`: how the instructions reach the CLI — "arg" inside the command ({focus}),
   *  "message" as an ordinary message sent just before it (CLIs that mangle long slash commands),
   *  "none" dropped. Default: "arg" when the command has {focus}, else "none". */
  compact: z.object({
    command: z.string(),
    auto: Args.optional(),
    focusMode: z.enum(["arg", "message", "none"]).optional(),
  }).optional(),
  /** Where the CLI records context usage: last regex match (group 1) in `file` = tokens in context;
   *  window from `window`, or from `windowFile` + `windowPattern`. */
  usage: z.object({
    file: z.string(),
    pattern: z.string(),
    window: z.number().int().positive().optional(),
    windowFile: z.string().optional(),
    windowPattern: z.string().optional(),
  }).optional(),
  /** Extra args that pre-approve the harness tools, e.g. ["--allow", "MCPTool(*harness*)"]. */
  allow: Args.default([]),
});
export type CliSpec = z.infer<typeof CliSpec>;

/** .agents/agents/<id>.yaml — one vendor CLI and how to start it. */
export const AgentDefinition = z.object({
  id: z.string(),
  kind: z.enum(["claude", "codex", "grok", "custom"]), // grok = a built-in CliSpec preset (agents/presets.ts)
  model: z.string().optional(),
  command: z.string().optional(), // binary override; required for kind=custom
  args: z.array(z.string()).default([]), // extra args appended as-is
  cli: CliSpec.optional(), // kind=custom (or overrides for a preset): session/resume/prompt/MCP/compact wiring
  contextWindow: z.number().int().positive().optional(), // for "% used" when the CLI does not record it (e.g. Claude)
})
  .refine((a) => a.kind !== "custom" || a.command, { message: "kind: custom requires command" })
  .refine((a) => !a.cli?.mcp.file || !(/^\//.test(a.cli.mcp.file.path) || a.cli.mcp.file.path.split("/").includes("..")), {
    message: "cli.mcp.file.path must be relative to the project and stay inside it",
  });
export type AgentDefinition = z.infer<typeof AgentDefinition>;

/** A role's `watch:` block — wakes the role on incoming messages (coordinator). Units: messages, minutes. */
export const WatchConfig = z.object({
  messages: z.number().int().min(1).default(5), // unread messages that trigger a wake
  minutes: z.number().int().min(1).default(10), // max minutes between wakes while messages are pending
  quietMinutes: z.number().int().min(1).default(30), // one extra wake after this long with no message at all
});
export type WatchConfig = z.infer<typeof WatchConfig>;

/** .agents/roles.yaml — a role is an address other agents send messages to. */
export const RoleBinding = z.object({
  agent: z.string(), // AgentDefinition.id
  model: z.string().optional(), // overrides the agent's default
  prompt: z.string().optional(), // file under .agents/prompts
  rules: z.array(z.string()).default([]), // rule files appended to the prompt, relative to .agents/ (e.g. ../CLEAN-CODE.md)
  autostart: z.boolean().default(true), // opened by `crewmux-leap up` without naming it
  compactAt: z.number().int().min(20_000).optional(), // tokens: the CLI auto-compacts at this size (if it supports it)
  watch: WatchConfig.optional(), // present = this role is woken by incoming messages
  mcp: z.array(z.string().regex(/^[a-z0-9-]+$/, "lowercase, digits and - only")).default([]), // extra stdio MCP servers: built-in ids or .agents/mcp/<id>.yaml
});
export const RolesConfig = z.object({
  roles: z.record(z.string().regex(/^[a-z0-9-]+$/, "lowercase, digits and - only"), RoleBinding),
});
export type RolesConfig = z.infer<typeof RolesConfig>;

/** Servers implemented by this CLI itself, started as `<self> mcp <id>`. */
export const BUILTIN_MCP = ["taskflow", "database"] as const;

/** .agents/mcp/<id>.yaml — an extra stdio MCP server a role can list under `mcp:`. */
export const McpServerFile = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, "lowercase, digits and - only"),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});
export type McpServerFile = z.infer<typeof McpServerFile>;

/** .agents/policy.yaml — tool approvals stay with each vendor CLI; the harness only guards what it reads itself. */
export const PolicyConfig = z.object({
  paths: z.object({ deny: z.array(z.string()).default([]) }).prefault({}),
});
export type PolicyConfig = z.infer<typeof PolicyConfig>;
