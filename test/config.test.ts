import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSections, searchSections } from "../src/bridge/guide.js";
import { detectPreview } from "../src/config/detect-preview.js";
import { buildRolePrompt, loadConfig } from "../src/config/load.js";
import { ProjectConfig, previewEnvWarnings } from "../src/config/schema.js";

const TEMPLATE = resolve(import.meta.dirname, "../templates/.crewmux");
const scaffold = () => {
  const root = mkdtempSync(join(tmpdir(), "harness-cfg-"));
  cpSync(TEMPLATE, join(root, ".crewmux"), { recursive: true });
  return root;
};

describe("templates/.crewmux", () => {
  it("loads and cross-validates", () => {
    const cfg = loadConfig(join(scaffold(), "some", "deep")); // walks up like git — dir need not exist
    expect([...cfg.agents.keys()].sort()).toEqual(["agy", "claude", "codex"]);
    expect(Object.keys(cfg.roles).sort()).toEqual(["clean-code", "coder", "coordinator", "gemini-coder", "planner", "reviewer"]);
    expect(cfg.project.isolation).toBe("shared");
    expect(cfg.project.preview).toBeUndefined(); // project-specific previews stay opt-in
    expect(cfg.policy.paths.deny).toContain("*.env");
    expect(Object.entries(cfg.roles).filter(([, b]) => b.autostart).map(([r]) => r)).toEqual(["planner", "coder"]);
    const ignore = readFileSync(join(TEMPLATE, "_gitignore"), "utf8");
    expect(ignore).toContain("state/");
    expect(ignore).toContain("tmp/");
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
    const roles = join(root, ".crewmux", "roles.yaml");
    writeFileSync(roles, `roles:\n  clean-code:\n    agent: claude\n    prompt: clean-code.md\n    rules: [rules/clean-code.md, ../CLEAN-CODE.md]\n  planner: { agent: claude }\n  coder: { agent: codex }\n  reviewer: { agent: claude }\n`);
    const prompt = buildRolePrompt(loadConfig(root), "clean-code");
    expect(prompt.indexOf("rules/clean-code.md")).toBeLessThan(prompt.indexOf("../CLEAN-CODE.md"));
    expect(prompt).toContain("no default exports");
  });

  it("rejects a role pointing at a missing rules file", () => {
    const root = scaffold();
    writeFileSync(join(root, ".crewmux", "roles.yaml"), `roles:\n  clean-code: { agent: claude, rules: [rules/nope.md] }\n  planner: { agent: claude }\n  coder: { agent: codex }\n  reviewer: { agent: claude }\n`);
    expect(() => loadConfig(root)).toThrow(/missing rules file rules\/nope.md/);
  });
});

describe("roles.yaml watch", () => {
  const withRoles = (yaml: string) => {
    const root = scaffold();
    writeFileSync(join(root, ".crewmux", "roles.yaml"), yaml);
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

describe("cli init and doctor", () => {
  const REPO = resolve(import.meta.dirname, "..");
  const TSX = join(REPO, "node_modules/tsx/dist/cli.mjs");
  const CLI = join(REPO, "src/cli.ts");
  const runCli = (cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) =>
    execFileSync(process.execPath, [TSX, CLI, ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  const makeBinDir = (names: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "crewmux-bin-"));
    for (const name of names) {
      const p = join(dir, name);
      writeFileSync(p, "#!/bin/sh\nexit 0\n");
      chmodSync(p, 0o755);
    }
    return dir;
  };

  it("init --agent rewrites all roles and rejects unknown agents", () => {
    const root = mkdtempSync(join(tmpdir(), "crewmux-init-"));
    runCli(root, ["init", "--agent", "claude"]);
    const cfg = loadConfig(root);
    expect(Object.values(cfg.roles).every((r) => r.agent === "claude")).toBe(true);
    expect(readFileSync(join(root, ".crewmux/.gitignore"), "utf8")).toContain("tmp/");
    expect(() => runCli(root, ["init", "--force", "--agent", "nope"])).toThrow(/unknown agent "nope"/);
  });

  it("doctor requires the underlying agy CLI when roles use agy-crewmux", () => {
    const root = mkdtempSync(join(tmpdir(), "crewmux-doc-"));
    runCli(root, ["init"]);
    const withoutAgy = makeBinDir(["tmux", "agy-crewmux"]);
    let failedOut = "";
    try {
      runCli(root, ["doctor"], { ...process.env, PATH: withoutAgy });
    } catch (err) {
      failedOut = String((err as { stdout?: string }).stdout ?? "");
    }
    expect(failedOut).toContain('✗ agent "agy" CLI → agy');

    const withAgy = makeBinDir(["tmux", "agy-crewmux", "agy"]);
    const okOut = runCli(root, ["doctor"], { ...process.env, PATH: withAgy });
    expect(okOut).toContain('✓ agent "agy" CLI → agy');
  });

  it("init auto-detects preview config for tsx+mongo, vite, and leaves unknown repos untouched", () => {
    const mongoRepo = mkdtempSync(join(tmpdir(), "crewmux-mongo-"));
    mkdirSync(join(mongoRepo, "server"));
    writeFileSync(join(mongoRepo, "server/index.ts"), "");
    writeFileSync(join(mongoRepo, "package.json"), JSON.stringify({
      dependencies: { express: "^5.0.0", mongodb: "^7.0.0" },
      devDependencies: { tsx: "^4.0.0", vite: "^5.0.0", "mongodb-memory-server": "^12.0.0" },
    }));
    const out = runCli(mongoRepo, ["init"]);
    expect(out).toContain("preview: tsx server/index.ts + mongodb-memory-server");
    const mongoCfg = loadConfig(mongoRepo);
    expect(mongoCfg.project.preview?.command).toBe("node_modules/.bin/tsx server/index.ts");
    expect(mongoCfg.project.preview?.service?.command).toBe("node .crewmux/preview-mongo.mjs {servicePort}");
    expect(mongoCfg.project.preview?.env).toEqual({
      MONGODB_URI: "mongodb://127.0.0.1:{servicePort}",
      MONGODB_DB: "preview_{sha}",
    });
    expect(existsSync(join(mongoRepo, ".crewmux/preview-mongo.mjs"))).toBe(true);

    const viteRepo = mkdtempSync(join(tmpdir(), "crewmux-vite-"));
    writeFileSync(join(viteRepo, "package.json"), JSON.stringify({ devDependencies: { vite: "^5.0.0" } }));
    runCli(viteRepo, ["init"]);
    const viteCfg = loadConfig(viteRepo);
    expect(viteCfg.project.preview?.command).toBe("node_modules/.bin/vite --port {port} --strictPort --host 127.0.0.1");
    expect(existsSync(join(viteRepo, ".crewmux/preview-mongo.mjs"))).toBe(false);

    const plainRepo = mkdtempSync(join(tmpdir(), "crewmux-plain-"));
    runCli(plainRepo, ["init"]);
    expect(loadConfig(plainRepo).project.preview).toBeUndefined();
  });
});

describe("detectPreview", () => {
  it("handles server/index.ts with and without external DBs, plus Next/Astro/Nuxt", () => {
    expect(detectPreview({ deps: new Set(["tsx"]), scripts: {}, files: new Set(["server/index.ts"]) })?.label).toBe("tsx server/index.ts");
    expect(detectPreview({ deps: new Set(["tsx", "pg"]), scripts: {}, files: new Set(["server/index.ts"]) })).toBeUndefined();
    expect(detectPreview({ deps: new Set(["next"]), scripts: {}, files: new Set() })?.yaml).toContain("next dev -p {port}");
    expect(detectPreview({ deps: new Set(["astro"]), scripts: {}, files: new Set() })?.yaml).toContain("astro dev --port {port}");
    expect(detectPreview({ deps: new Set(["nuxt"]), scripts: {}, files: new Set() })?.yaml).toContain("nuxt dev --port {port}");
    expect(detectPreview({ deps: new Set(), scripts: {}, files: new Set() })).toBeUndefined();
  });
});

describe("scripts/agy-crewmux", () => {
  const WRAPPER = resolve(import.meta.dirname, "../scripts/agy-crewmux");

  it("registers and cleans up a distinct harness-<role> MCP server per role", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "crewmux-agy-home-"));
    const fakeBin = mkdtempSync(join(tmpdir(), "crewmux-agy-bin-"));
    const logFile = join(fakeHome, "agy.log");
    const cfgDir = join(fakeHome, ".gemini/config");
    const cfgFile = join(cfgDir, "mcp_config.json");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(cfgFile, "{}\n");

    // Fake agy CLI: records `mcp add`, `mcp remove`, and the `-i` prompt, and persists tokens to mcp_config.json.
    const fakeAgy = join(fakeBin, "agy");
    writeFileSync(fakeAgy, [
      "#!/usr/bin/env bash",
      `LOG=${JSON.stringify(logFile)}`,
      `CFG=${JSON.stringify(cfgFile)}`,
      'if [ "$1" = "mcp" ] && [ "$2" = "add" ]; then',
      '  shift 2',
      '  HEADER=""',
      '  if [ "$1" = "--header" ]; then HEADER="$2"; shift 2; fi',
      '  NAME="$1"; URL="$2"',
      '  printf "ADD %s %s %s\\n" "$NAME" "$URL" "$HEADER" >> "$LOG"',
      '  printf "%s=%s\\n" "$NAME" "$HEADER" >> "$CFG"',
      '  exit 0',
      'fi',
      'if [ "$1" = "mcp" ] && [ "$2" = "remove" ]; then',
      '  printf "REMOVE %s\\n" "$3" >> "$LOG"',
      '  exit 0',
      'fi',
      'printf "RUN %s\\n" "$*" >> "$LOG"',
      "exit 0",
      "",
    ].join("\n"));
    chmodSync(fakeAgy, 0o755);

    const runRole = (role: string, token: string) =>
      execFileSync(WRAPPER, ["--dangerously-skip-permissions"], {
        env: {
          ...process.env,
          HOME: fakeHome,
          XDG_CACHE_HOME: join(fakeHome, ".cache"),
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          HARNESS_ROLE: role,
          HARNESS_MCP_URL: "http://127.0.0.1:45678/mcp",
          HARNESS_MCP_TOKEN: token,
          HARNESS_SYSTEM_PROMPT: `You are ${role}.`,
        },
        encoding: "utf8",
      });

    runRole("planner", "tok-planner");
    runRole("coder", "tok-coder");

    const log = readFileSync(logFile, "utf8");
    expect(log).toContain("ADD harness-planner http://127.0.0.1:45678/mcp Authorization: Bearer tok-planner");
    expect(log).toContain("ADD harness-coder http://127.0.0.1:45678/mcp Authorization: Bearer tok-coder");
    expect(log).toContain('ServerName "harness-planner"');
    expect(log).toContain('ServerName "harness-coder"');
    expect(log).toContain("REMOVE harness-planner");
    expect(log).toContain("REMOVE harness-coder");
  });
});
