import { type ChildProcess, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PreviewConfig } from "../src/config/schema.js";
import { PreviewManager, type PreviewEvent } from "../src/runtime/previews.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/preview-app.mjs", import.meta.url));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const commit = (repo: string, msg: string) => {
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg);
  return git(repo, "rev-parse", "HEAD");
};

/** A repo with two commits whose marker.txt differ; .crewmux/state is ignored like in real projects. */
function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "crewmux-preview-"));
  git(root, "init", "-q", "-b", "main");
  mkdirSync(join(root, ".crewmux"));
  writeFileSync(join(root, ".crewmux", ".gitignore"), "state/\n");
  writeFileSync(join(root, "marker.txt"), "one\n");
  const one = commit(root, "one");
  writeFileSync(join(root, "marker.txt"), "two\n");
  const two = commit(root, "two");
  return { root, agentDir: join(root, ".crewmux"), one, two };
}

const managers: PreviewManager[] = [];
function manager(root: string, agentDir: string, preview: Record<string, unknown>, onEvent?: (e: PreviewEvent) => void) {
  const m = new PreviewManager({ root, agentDir, config: PreviewConfig.parse(preview), onEvent });
  managers.push(m);
  return m;
}

// Test-local cleanup until Task 4 adds stopAll: kill every child process group the manager knows.
afterEach(() => {
  for (const m of managers.splice(0)) {
    const entries = (m as unknown as { entries: Map<string, { child?: ChildProcess }> }).entries;
    for (const e of entries.values()) {
      if (e.child?.pid) try { process.kill(-e.child.pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
});

const get = async (port: number, path = "/") => (await fetch(`http://127.0.0.1:${port}${path}`)).text();
const waitFor = async (cond: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
};

describe("PreviewManager", () => {
  it("starts the program at the given commit on its own port, in a detached worktree", async () => {
    const { root, agentDir, one, two } = makeRepo();
    const statusBefore = git(root, "status", "--porcelain");
    const m = manager(root, agentDir, { command: `node ${FIXTURE}` });
    expect(m.start(one).state).toBe("starting");
    m.start(two);
    const [a, b] = await Promise.all([m.whenSettled(one), m.whenSettled(two)]);
    expect(a.state).toBe("ready");
    expect(b.state).toBe("ready");
    expect(a.port).not.toBe(b.port);
    expect(await get(a.port!)).toBe("app one");
    expect(await get(b.port!)).toBe("app two");
    const wt = join(agentDir, "state", "previews", one.slice(0, 12));
    expect(git(wt, "rev-parse", "HEAD")).toBe(one);
    expect(git(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD"); // detached
    expect(git(root, "status", "--porcelain")).toBe(statusBefore);
  }, 30_000);

  it("child env is clean: only PATH, HOME, PORT, NODE_ENV and preview.env", async () => {
    const { root, agentDir, one } = makeRepo();
    process.env.CREWMUX_TEST_SECRET = "leak";
    try {
      const m = manager(root, agentDir, { command: `node ${FIXTURE}`, env: { MY_DB: "preview_{sha}" } });
      m.start(one);
      const s = await m.whenSettled(one);
      expect(s.state).toBe("ready");
      const env = JSON.parse(await get(s.port!, "/env")) as Record<string, string>;
      const allowed = ["PATH", "HOME", "PORT", "NODE_ENV", "PWD", "SHLVL", "_", "MY_DB"];
      for (const k of Object.keys(env)) expect(allowed, `unexpected env ${k}`).toContain(k);
      expect(env.MY_DB).toBe(`preview_${one.slice(0, 12)}`);
      expect(env.PORT).toBe(String(s.port));
      expect(env.NODE_ENV).toBe("development");
    } finally {
      delete process.env.CREWMUX_TEST_SECRET;
    }
  }, 30_000);

  it("rejects anything but a full hex sha", () => {
    const { root, agentDir, one } = makeRepo();
    const m = manager(root, agentDir, { command: `node ${FIXTURE}` });
    expect(() => m.start("--upload-pack=x")).toThrow(Error);
    expect(() => m.start("HEAD")).toThrow(Error);
    expect(() => m.start("94fa36d")).toThrow(Error);
    expect(() => m.start(one.toUpperCase())).toThrow(Error);
    expect(m.status("HEAD")).toBeUndefined();
    // Nothing ran: no previews dir was even created.
    expect(existsSync(join(agentDir, "state", "previews"))).toBe(false);
  });

  it("a program that dies fails fast with its log", async () => {
    const { root, agentDir, one, two } = makeRepo();
    const events: PreviewEvent[] = [];
    const missing = manager(root, agentDir, { command: "nonexistent-bin-xyz" }, (e) => events.push(e));
    const t0 = Date.now();
    missing.start(one);
    const s = await missing.whenSettled(one);
    expect(s.state).toBe("failed");
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(s.log).toMatch(/not found/);
    expect(events.some((e) => e.type === "preview.failed" && e.sha === one)).toBe(true);

    const dies = manager(root, agentDir, { command: `node ${FIXTURE} --exit-after-ms=300` });
    dies.start(two);
    expect((await dies.whenSettled(two)).state).toBe("ready");
    await waitFor(() => dies.status(two)?.state === "failed", 2_000);
  }, 30_000);

  it("same sha started twice at once → one process", async () => {
    const { root, agentDir, one } = makeRepo();
    const events: PreviewEvent[] = [];
    const m = manager(root, agentDir, { command: `node ${FIXTURE}` }, (e) => events.push(e));
    m.start(one);
    m.start(one);
    const [a, b] = await Promise.all([m.whenSettled(one), m.whenSettled(one)]);
    expect(a.state).toBe("ready");
    expect(b.state).toBe("ready");
    expect(a.port).toBe(b.port);
    expect(events.filter((e) => e.type === "preview.started")).toHaveLength(1);
  }, 30_000);

  it("recovers when a registered worktree's directory was deleted", async () => {
    const { root, agentDir, one } = makeRepo();
    const wt = join(agentDir, "state", "previews", one.slice(0, 12));
    git(root, "worktree", "add", "--quiet", "--detach", wt, one);
    rmSync(wt, { recursive: true, force: true }); // git still has it registered
    const m = manager(root, agentDir, { command: `node ${FIXTURE}` });
    m.start(one);
    const s = await m.whenSettled(one);
    expect(s.state, s.log).toBe("ready");
    expect(await get(s.port!)).toBe("app one");
  }, 30_000);

  it("reuses a leftover worktree", async () => {
    const { root, agentDir, one } = makeRepo();
    git(root, "worktree", "add", "--quiet", "--detach", join(agentDir, "state", "previews", one.slice(0, 12)), one);
    const m = manager(root, agentDir, { command: `node ${FIXTURE}` });
    m.start(one);
    const s = await m.whenSettled(one);
    expect(s.state).toBe("ready");
    expect(await get(s.port!)).toBe("app one");
  }, 30_000);

  it("framable is false when the app sends X-Frame-Options", async () => {
    const { root, agentDir, one, two } = makeRepo();
    const m = manager(root, agentDir, { command: `node ${FIXTURE} --xfo` });
    m.start(one);
    const s = await m.whenSettled(one);
    expect(s.state).toBe("ready");
    expect(s.framable).toBe(false);

    const plain = manager(root, agentDir, { command: `node ${FIXTURE}` });
    plain.start(two);
    expect((await plain.whenSettled(two)).framable).toBe(true);
  }, 30_000);

  it("setup runs instead of share; share symlinks otherwise", async () => {
    const { root, agentDir, one, two } = makeRepo();
    mkdirSync(join(root, "node_modules"));
    const withSetup = manager(root, agentDir, { command: `node ${FIXTURE}`, setup: "echo ok > setup.txt" });
    withSetup.start(one);
    expect((await withSetup.whenSettled(one)).state).toBe("ready");
    const wtOne = join(agentDir, "state", "previews", one.slice(0, 12));
    expect(existsSync(join(wtOne, "setup.txt"))).toBe(true);
    expect(existsSync(join(wtOne, "node_modules"))).toBe(false);

    const shared = manager(root, agentDir, { command: `node ${FIXTURE}`, share: ["node_modules", "missing-dir"] });
    shared.start(two);
    expect((await shared.whenSettled(two)).state).toBe("ready");
    const wtTwo = join(agentDir, "state", "previews", two.slice(0, 12));
    expect(lstatSync(join(wtTwo, "node_modules")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(wtTwo, "missing-dir"))).toBe(false);
  }, 30_000);
});
