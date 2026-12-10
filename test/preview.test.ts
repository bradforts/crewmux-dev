import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PreviewConfig } from "../src/config/schema.js";
import { describe as describeEvent } from "../src/runtime/harness.js";
import { PreviewManager, referencedShas, type PreviewEvent } from "../src/runtime/previews.js";
import type { Board, BoardCard, HarnessEvent } from "../src/protocol/index.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/preview-app.mjs", import.meta.url));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const commit = (repo: string, msg: string) => {
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg);
  return git(repo, "rev-parse", "HEAD");
};

/** A repo with four commits whose marker.txt differ; .crewmux/state is ignored like in real projects. */
function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "crewmux-preview-"));
  git(root, "init", "-q", "-b", "main");
  mkdirSync(join(root, ".crewmux"));
  writeFileSync(join(root, ".crewmux", ".gitignore"), "state/\n");
  writeFileSync(join(root, "marker.txt"), "one\n");
  const one = commit(root, "one");
  writeFileSync(join(root, "marker.txt"), "two\n");
  const two = commit(root, "two");
  writeFileSync(join(root, "marker.txt"), "three\n");
  const three = commit(root, "three");
  writeFileSync(join(root, "marker.txt"), "four\n");
  const four = commit(root, "four");
  return { root, agentDir: join(root, ".crewmux"), one, two, three, four };
}

const managers: PreviewManager[] = [];
function manager(
  root: string, agentDir: string, preview: Record<string, unknown>, onEvent?: (e: PreviewEvent) => void, now?: () => number,
) {
  const m = new PreviewManager({ root, agentDir, config: PreviewConfig.parse(preview), onEvent, now });
  managers.push(m);
  return m;
}

afterEach(async () => {
  for (const m of managers.splice(0)) await m.stopAll(); // one at a time: some tests share a repo
});

/** A clock the test moves by hand. */
const clock = () => {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
};
const MIN = 60_000;

const refuses = (port: number) => fetch(`http://127.0.0.1:${port}/`).then(() => false, () => true);
/** Pids of processes whose command line contains `needle`. */
const procs = (needle: string) => {
  try {
    return execFileSync("pgrep", ["-f", needle], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  } catch {
    return []; // pgrep exits 1 when nothing matches
  }
};
const worktreeDirs = (agentDir: string) => {
  const dir = join(agentDir, "state", "previews");
  return existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
};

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

  it("sweep stops previews nobody looked at for idleMinutes; a heartbeat keeps one alive", async () => {
    const { root, agentDir, one, two } = makeRepo();
    const c = clock();
    const events: PreviewEvent[] = [];
    const m = manager(root, agentDir, { command: `node ${FIXTURE}`, idleMinutes: 10 }, (e) => events.push(e), c.now);
    m.start(one);
    m.start(two);
    const [, b] = await Promise.all([m.whenSettled(one), m.whenSettled(two)]);
    expect(b.state).toBe("ready");
    c.advance(9 * MIN);
    m.touch(one);
    c.advance(2 * MIN);
    await m.sweep();
    expect(events).toContainEqual({ type: "preview.stopped", sha: two, reason: "idle" });
    expect(events.some((e) => e.type === "preview.stopped" && e.sha === one)).toBe(false);
    expect(await refuses(b.port!)).toBe(true);
    expect(m.status(two)).toBeUndefined();
    expect(m.status(one)?.state).toBe("ready");
  }, 30_000);

  it("maxRunning: least recently viewed idle program makes room; all in use → failed", async () => {
    const { root, agentDir, one, two, three, four } = makeRepo();
    const c = clock();
    const events: PreviewEvent[] = [];
    const m = manager(root, agentDir, { command: `node ${FIXTURE}`, maxRunning: 2 }, (e) => events.push(e), c.now);
    m.start(one);
    m.start(two);
    const [a] = await Promise.all([m.whenSettled(one), m.whenSettled(two)]);
    c.advance(2 * MIN);
    m.touch(two);
    m.start(three);
    const s3 = await m.whenSettled(three);
    expect(s3.state, s3.log).toBe("ready");
    expect(events).toContainEqual({ type: "preview.stopped", sha: one, reason: "full" });
    expect(m.status(one)).toBeUndefined();
    expect(await get(s3.port!)).toBe("app three");

    m.touch(two);
    m.touch(three);
    m.start(four);
    const s4 = await m.whenSettled(four);
    expect(s4.state).toBe("failed");
    expect(s4.log).toContain("too many previews open");
    expect(m.status(two)?.state).toBe("ready");
    expect(m.status(three)?.state).toBe("ready");
    for (let i = 0; i < 40 && !(await refuses(a.port!)); i++) await new Promise((r) => setTimeout(r, 50));
    expect(await refuses(a.port!)).toBe(true);
  }, 30_000);

  it("stopAll also waits for a program a full eviction is still stopping", async () => {
    const { root, agentDir, one, two, three } = makeRepo();
    const c = clock();
    // In one's group only: a member that ignores SIGTERM keeps it alive for the kill grace period.
    const tag = `sleep ${3000 + Math.floor(Math.random() * 5000)}.75`;
    const command = `if [ {sha} = ${one.slice(0, 12)} ]; then trap '' TERM; ${tag} >/dev/null 2>&1 & fi; exec node ${FIXTURE}`;
    const m = manager(root, agentDir, { command, maxRunning: 2 }, undefined, c.now);
    m.start(one);
    m.start(two);
    await Promise.all([m.whenSettled(one), m.whenSettled(two)]);
    await waitFor(() => procs(tag).length > 0, 5_000);
    c.advance(2 * MIN);
    m.touch(two);
    m.start(three); // evicts one ("full") without waiting for it
    await m.stopAll();
    expect(procs(tag)).toEqual([]);
  }, 30_000);

  it("stopAll stops everything and removes the worktrees", async () => {
    const { root, agentDir, one, two } = makeRepo();
    const events: PreviewEvent[] = [];
    const m = manager(root, agentDir, { command: `node ${FIXTURE}` }, (e) => events.push(e));
    m.start(one);
    m.start(two);
    const ports = (await Promise.all([m.whenSettled(one), m.whenSettled(two)])).map((s) => s.port!);
    expect(worktreeDirs(agentDir)).toHaveLength(2);
    await m.stopAll();
    for (const p of ports) expect(await refuses(p)).toBe(true);
    expect(worktreeDirs(agentDir)).toEqual([]);
    expect(git(root, "worktree", "list").split("\n")).toHaveLength(1);
    expect(events.filter((e) => e.type === "preview.stopped" && e.reason === "down")).toHaveLength(2);
    expect(m.status(one)).toBeUndefined();
  }, 30_000);

  it("prune removes previews of shas no board references", async () => {
    const { root, agentDir, one, two } = makeRepo();
    const m = manager(root, agentDir, { command: `node ${FIXTURE}` });
    m.start(one);
    m.start(two);
    const [a, b] = await Promise.all([m.whenSettled(one), m.whenSettled(two)]);
    await m.prune(new Set([one]));
    const previews = join(agentDir, "state", "previews");
    expect(existsSync(join(previews, two.slice(0, 12)))).toBe(false);
    expect(existsSync(join(previews, `${two.slice(0, 12)}.log`))).toBe(false);
    expect(m.status(two)).toBeUndefined();
    expect(await refuses(b.port!)).toBe(true);
    expect(m.status(one)?.state).toBe("ready");
    expect(await get(a.port!)).toBe("app one");
    expect(existsSync(join(previews, one.slice(0, 12)))).toBe(true);
    expect(git(root, "worktree", "list").split("\n")).toHaveLength(2);
  }, 30_000);

  it("a failed or stopped setup leaves none of its child processes behind", async () => {
    const { root, agentDir, one, two } = makeRepo();
    const tag = `sleep ${3000 + Math.floor(Math.random() * 5000)}.25`; // a command line nothing else has
    const failing = manager(root, agentDir, { command: `node ${FIXTURE}`, setup: `${tag} >/dev/null 2>&1 & exit 3` });
    failing.start(one);
    const s = await failing.whenSettled(one);
    expect(s.state).toBe("failed");
    expect(s.log).toMatch(/setup failed/);
    await waitFor(() => procs(tag).length === 0, 5_000);

    const slow = manager(root, agentDir, { command: `node ${FIXTURE}`, setup: `${tag} & wait` });
    slow.start(two);
    await waitFor(() => procs(tag).length > 0, 10_000);
    await slow.stopAll();
    expect(procs(tag)).toEqual([]);
  }, 30_000);

  it("the service's process group is killed when it exits early, and by stopAll", async () => {
    const { root, agentDir, one, two } = makeRepo();
    const tag = `sleep ${3000 + Math.floor(Math.random() * 5000)}.5`;
    const early = manager(root, agentDir, {
      command: `node ${FIXTURE}`, service: { command: `${tag} >/dev/null 2>&1 & exit 1` },
    });
    early.start(one);
    const s = await early.whenSettled(one);
    expect(s.state).toBe("failed");
    expect(s.log).toMatch(/service exited/);
    await waitFor(() => procs(tag).length === 0, 5_000);

    const m = manager(root, agentDir, {
      command: `node ${FIXTURE}`, env: { SVC: "{servicePort}" },
      service: { command: `PORT={servicePort} node ${FIXTURE}` },
    });
    m.start(two);
    const ready = await m.whenSettled(two);
    expect(ready.state, ready.log).toBe("ready");
    const svcPort = Number((JSON.parse(await get(ready.port!, "/env")) as Record<string, string>).SVC);
    expect(await refuses(svcPort)).toBe(false);
    await m.stopAll();
    expect(await refuses(svcPort)).toBe(true);
  }, 30_000);
});

describe("previews in the harness (pure parts)", () => {
  const board = (name: string, cards: BoardCard[]): Board =>
    ({ name, updatedAt: 1, title: name, kpis: [], edges: [], columns: [{ id: "c", title: "C", cards }] }) as Board;
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const C = "c".repeat(40);

  it("referencedShas collects before/after of every card on every board", () => {
    const boards = [
      board("one", [
        { id: "x", title: "x", status: "done", preview: { changes: [{ kind: "new", text: "t" }], before: A, after: B, path: "/" } },
        { id: "plain", title: "no preview", status: "todo" },
      ]),
      board("two", [{ id: "y", title: "y", status: "done", preview: { changes: [{ kind: "changed", text: "t" }], after: C, path: "/" } }]),
    ];
    expect(referencedShas(boards)).toEqual(new Set([A, B, C]));
  });

  it("describe prints preview events", () => {
    const base = { id: "e", ts: 0, runId: "r" };
    const lines = ([
      { ...base, type: "preview.started", sha: A, port: 4321 },
      { ...base, type: "preview.stopped", sha: B, reason: "pruned" },
      { ...base, type: "preview.failed", sha: C, detail: "program exited (code 1)\nmore" },
    ] as HarnessEvent[]).map(describeEvent);
    for (const [i, sha] of [A, B, C].entries()) {
      expect(lines[i]).toContain(sha.slice(0, 12));
      expect(lines[i]).not.toContain("\n");
    }
    expect(lines[0]).toContain("4321");
    expect(lines[1]).toContain("pruned");
    expect(lines[2]).toContain("program exited (code 1)");
  });
});
