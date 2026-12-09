import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSections, searchSections } from "../src/bridge/guide.js";
import { buildRolePrompt, loadConfig } from "../src/config/load.js";

const TEMPLATE = resolve(import.meta.dirname, "../templates/.crewmux");
const scaffold = () => {
  const root = mkdtempSync(join(tmpdir(), "harness-cfg-"));
  cpSync(TEMPLATE, join(root, ".crewmux"), { recursive: true });
  return root;
};

describe("templates/.crewmux", () => {
  it("loads and cross-validates", () => {
    const cfg = loadConfig(join(scaffold(), "some", "deep")); // walks up like git — dir need not exist
    expect([...cfg.agents.keys()].sort()).toEqual(["claude", "codex"]);
    expect(Object.keys(cfg.roles).sort()).toEqual(["clean-code", "coder", "coordinator", "planner", "reviewer"]);
    expect(cfg.project.isolation).toBe("shared");
    expect(cfg.policy.paths.deny).toContain("*.env");
    expect(Object.entries(cfg.roles).filter(([, b]) => b.autostart).map(([r]) => r)).toEqual(["planner", "coder"]);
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

  it("guide finds the summary and progress board recipes", () => {
    const sections = loadSections();
    expect(searchSections(sections, "board summary")[0]!.title).toContain("summary");
    expect(searchSections(sections, "board progress")[0]!.title).toContain("progress");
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
