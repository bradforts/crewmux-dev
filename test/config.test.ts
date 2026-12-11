import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSections, searchSections } from "../src/bridge/guide.js";
import { assertNoLegacyDir, buildRolePrompt, loadConfig } from "../src/config/load.js";
import { resolveRoleMcp } from "../src/config/role-mcp.js";
import { ProjectConfig, previewEnvWarnings } from "../src/config/schema.js";

const TEMPLATE = resolve(import.meta.dirname, "../templates/.agents");
const scaffold = () => {
  const root = mkdtempSync(join(tmpdir(), "harness-cfg-"));
  cpSync(TEMPLATE, join(root, ".agents"), { recursive: true });
  return root;
};

describe("templates/.agents", () => {
  it("finds .agents/ walking up", () => {
    const root = scaffold();
    expect(loadConfig(join(root, "sub")).dir).toBe(join(root, ".agents"));
  });

  it("legacy .crewmux/ alone → rename message", () => {
    const root = mkdtempSync(join(tmpdir(), "harness-cfg-"));
    cpSync(TEMPLATE, join(root, ".crewmux"), { recursive: true });
    expect(() => loadConfig(root)).toThrow(/rename \.crewmux\/ to \.agents\//);
    expect(() => assertNoLegacyDir(root)).toThrow(/rename \.crewmux\/ to \.agents\//); // the guard `init` and bare `crewmux-leap` call
  });

  it("loads and cross-validates", () => {
    const cfg = loadConfig(join(scaffold(), "some", "deep")); // walks up like git — dir need not exist
    expect([...cfg.agents.keys()].sort()).toEqual(["claude", "codex"]);
    expect(Object.keys(cfg.roles).sort()).toEqual(["clean-code", "coder", "coordinator", "dba", "planner", "reviewer", "taskflow"]);
    expect(cfg.project.isolation).toBe("shared");
    expect(cfg.policy.paths.deny).toContain("*.env");
    expect(Object.entries(cfg.roles).filter(([, b]) => b.autostart).map(([r]) => r)).toEqual(["planner", "coder"]);
  });

  it("ships the spec-gate auditors: taskflow (claude) and dba (codex), opened on demand", () => {
    const cfg = loadConfig(scaffold());
    expect(cfg.roles.taskflow).toMatchObject({ agent: "claude", mcp: ["taskflow"], prompt: "taskflow.md", autostart: false });
    expect(cfg.roles.dba).toMatchObject({ agent: "codex", mcp: ["database"], prompt: "dba.md", autostart: false });
    expect(buildRolePrompt(cfg, "taskflow")).toContain("spec_check");
    expect(buildRolePrompt(cfg, "dba")).toContain("db_spec_audit");
    expect(buildRolePrompt(cfg, "planner")).toContain("plan_add");
  });

  it("clean-code prompt = role prompt + rules file, in order", () => {
    const cfg = loadConfig(scaffold());
    const prompt = buildRolePrompt(cfg, "clean-code");
    expect(prompt.indexOf("# Role: clean-code reviewer")).toBe(0);
    expect(prompt).toContain('<rules source="rules/clean-code.md">');
    expect(prompt).toContain("No duplication of knowledge");
  });

  it("coordinator prompt = role prompt + coordination rules; watch comes from the template", () => {
    const cfg = loadConfig(scaffold());
    const prompt = buildRolePrompt(cfg, "coordinator");
    expect(prompt.indexOf("# Role: coordinator")).toBe(0);
    expect(prompt).toContain('<rules source="rules/coordination.md">');
    expect(prompt).toContain("ask_user");
    expect(cfg.roles.coordinator!.watch).toEqual({ messages: 5, minutes: 10, quietMinutes: 30 });
  });

  it("guide finds the proposal recipe", () => {
    expect(searchSections(loadSections(), "proposal options")[0]!.body).toContain("ask_user");
  });

  it("guide finds the progress board recipe, which now carries the team's decisions", () => {
    const sections = loadSections();
    const progress = searchSections(sections, "board progress")[0]!;
    expect(progress.title).toContain("progress");
    expect(progress.body).toContain("Decisions");
    expect(sections.some((s) => s.title.includes("recipe: summary"))).toBe(false);
  });

  it("a repo's own rules file is appended after the default rules", () => {
    const root = scaffold();
    writeFileSync(join(root, "CLEAN-CODE.md"), "# repo rule: no default exports");
    const roles = join(root, ".agents", "roles.yaml");
    writeFileSync(roles, `roles:\n  clean-code:\n    agent: claude\n    prompt: clean-code.md\n    rules: [rules/clean-code.md, ../CLEAN-CODE.md]\n  planner: { agent: claude }\n  coder: { agent: codex }\n  reviewer: { agent: claude }\n`);
    const prompt = buildRolePrompt(loadConfig(root), "clean-code");
    expect(prompt.indexOf("rules/clean-code.md")).toBeLessThan(prompt.indexOf("../CLEAN-CODE.md"));
    expect(prompt).toContain("no default exports");
  });

  it("rejects a role pointing at a missing rules file", () => {
    const root = scaffold();
    writeFileSync(join(root, ".agents", "roles.yaml"), `roles:\n  clean-code: { agent: claude, rules: [rules/nope.md] }\n  planner: { agent: claude }\n  coder: { agent: codex }\n  reviewer: { agent: claude }\n`);
    expect(() => loadConfig(root)).toThrow(/missing rules file rules\/nope.md/);
  });
});

describe("roles.yaml watch", () => {
  const withRoles = (yaml: string) => {
    const root = scaffold();
    writeFileSync(join(root, ".agents", "roles.yaml"), yaml);
    return root;
  };

  it("watch: {} gets defaults 5 / 10 / 30", () => {
    const root = withRoles(`roles:\n  coordinator: { agent: claude, watch: {} }\n  planner: { agent: claude }\n  coder: { agent: codex }\n  reviewer: { agent: claude }\n`);
    const cfg = loadConfig(root);
    expect(cfg.roles.coordinator!.watch).toEqual({ messages: 5, minutes: 10, quietMinutes: 30 });
  });

  it("no watch → undefined", () => {
    const cfg = loadConfig(scaffold());
    expect(cfg.roles.planner!.watch).toBeUndefined();
  });

  it("rejects watch.messages: 0 and minutes: 1.5", () => {
    const root = withRoles(`roles:\n  coordinator: { agent: claude, watch: { messages: 0 } }\n  planner: { agent: claude }\n  coder: { agent: codex }\n  reviewer: { agent: claude }\n`);
    const root2 = withRoles(`roles:\n  coordinator: { agent: claude, watch: { minutes: 1.5 } }\n  planner: { agent: claude }\n  coder: { agent: codex }\n  reviewer: { agent: claude }\n`);
    expect(() => loadConfig(root)).toThrow(/messages/);
    expect(() => loadConfig(root2)).toThrow(/minutes/);
  });
});

describe("preview config", () => {
  const base = { version: 1, project: "p" };
  const preview = (p: object) => ProjectConfig.safeParse({ ...base, preview: p });

  it("preview block: defaults", () => {
    const r = ProjectConfig.parse({ ...base, preview: { command: "node server.js" } }).preview!;
    expect(r.command).toBe("node server.js");
    expect(r.ready).toBe("/");
    expect(r.env).toEqual({});
    expect(r.share).toEqual(["node_modules"]);
    expect(r.idleMinutes).toBe(10);
    expect(r.maxRunning).toBe(4);
    expect(r.setup).toBeUndefined();
    expect(ProjectConfig.parse(base).preview).toBeUndefined();
  });

  it("preview block: rejects share escaping the root and maxRunning < 2", () => {
    expect(preview({ command: "x", share: ["../x"] }).success).toBe(false);
    expect(preview({ command: "x", share: ["/abs"] }).success).toBe(false);
    expect(preview({ command: "x", maxRunning: 1 }).success).toBe(false);
    expect(preview({ command: "x", service: { command: "y" } }).data?.preview?.service?.ready).toBe("tcp");
  });

  it("previewEnvWarnings flags non-loopback hosts and secret-looking names", () => {
    expect(previewEnvWarnings({ MONGODB_URI: "mongodb://127.0.0.1:{servicePort}", DB: "preview_{sha}" })).toEqual([]);
    expect(previewEnvWarnings({ A: "http://localhost:3000", B: "redis://[::1]:6379" })).toEqual([]);
    const w = previewEnvWarnings({ MONGODB_URI: "mongodb+srv://prod.example.net/db" });
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("MONGODB_URI");
    for (const k of ["API_KEY", "LINE_TOKEN", "SHEET_SECRET"]) expect(previewEnvWarnings({ [k]: "x" })).toHaveLength(1);
  });
});

describe("per-role mcp servers", () => {
  const BASE = `  planner: { agent: claude }\n  coder: { agent: codex }\n  reviewer: { agent: claude }\n`;
  const withMcp = (rolesYaml: string, files: Record<string, string> = {}) => {
    const root = scaffold();
    writeFileSync(join(root, ".agents", "roles.yaml"), `roles:\n${rolesYaml}`);
    if (Object.keys(files).length) mkdirSync(join(root, ".agents", "mcp"));
    for (const [name, body] of Object.entries(files)) writeFileSync(join(root, ".agents", "mcp", name), body);
    return root;
  };

  it("unknown mcp id fails", () => {
    expect(() => loadConfig(withMcp(`  auditor: { agent: claude, mcp: [nope] }\n${BASE}`))).toThrow('roles.yaml: role "auditor" → unknown mcp server "nope"');
  });

  it("mcp on a custom or grok agent fails", () => {
    for (const kind of ["custom", "grok"]) {
      const root = withMcp(`  auditor: { agent: other, mcp: [taskflow] }\n${BASE}`);
      writeFileSync(join(root, ".agents", "agents", "other.yaml"), `id: other\nkind: ${kind}\ncommand: foo\n`);
      expect(() => loadConfig(root)).toThrow('roles.yaml: role "auditor": mcp servers are supported only for claude and codex agents');
    }
  });

  it.each(["taskflow", "database"])("the lead role may not hold the %s auditor server", (id) => {
    expect(() => loadConfig(withMcp(`  planner: { agent: claude, mcp: [${id}] }\n  coder: { agent: codex }\n`))).toThrow(
      `roles.yaml: role "planner" is the spec lead (config.yaml spec.leadRole) and may not use the ${id} auditor server`,
    );
  });

  it("a configured spec.leadRole is the one checked", () => {
    const root = withMcp(`  boss: { agent: claude, mcp: [taskflow] }\n${BASE}`);
    writeFileSync(join(root, ".agents", "config.yaml"), `${readFileSync(join(root, ".agents", "config.yaml"), "utf8")}\nspec:\n  leadRole: boss\n`);
    expect(() => loadConfig(root)).toThrow('role "boss" is the spec lead');
  });

  it("one role may not hold both auditor servers", () => {
    expect(() => loadConfig(withMcp(`  auditor: { agent: claude, mcp: [taskflow, database] }\n${BASE}`))).toThrow(
      'roles.yaml: role "auditor" lists both taskflow and database — the two auditors must be different roles',
    );
  });

  it("defaults: mcp [] and spec.leadRole planner", () => {
    const cfg = loadConfig(scaffold());
    expect(cfg.roles.planner!.mcp).toEqual([]);
    expect(cfg.project.spec.leadRole).toBe("planner");
  });

  it("resolveRoleMcp builds the built-in command from self argv and sets LEAP_* env; file servers keep their own env", () => {
    const root = withMcp(`  auditor: { agent: claude, mcp: [taskflow, lint] }\n${BASE}`, { "lint.yaml": "id: lint\ncommand: lint-mcp\nargs: [--x]\nenv: { A: b }\n" });
    const cfg = loadConfig(root);
    const leap = { LEAP_ROLE: "auditor", LEAP_PROJECT_ROOT: cfg.root, LEAP_AGENTS_DIR: cfg.dir };
    expect(resolveRoleMcp(cfg, "auditor", ["/usr/bin/node", "--flag", "/x/cli.js"])).toEqual([
      { name: "taskflow", command: "/usr/bin/node", args: ["--flag", "/x/cli.js", "mcp", "taskflow"], env: leap },
      { name: "lint", command: "lint-mcp", args: ["--x"], env: { A: "b", ...leap } },
    ]);
  });
});

describe("mcp server file ids and self argv", () => {
  it.each(["harness", "taskflow", "database"])("mcp/%s.yaml is rejected as reserved", (id) => {
    const root = scaffold();
    mkdirSync(join(root, ".agents", "mcp"));
    writeFileSync(join(root, ".agents", "mcp", `${id}.yaml`), `id: ${id}\ncommand: x\n`);
    expect(() => loadConfig(root)).toThrow(`mcp/${id}.yaml: "${id}" is a reserved mcp server id`);
  });

  it("resolveRoleMcp with an empty self argv throws", () => {
    expect(() => resolveRoleMcp(loadConfig(scaffold()), "planner", [])).toThrow(/self argv is empty/);
  });
});
