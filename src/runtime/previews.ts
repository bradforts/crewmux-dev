import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { dirname, join } from "node:path";
import { execa } from "execa";
import type { PreviewAccess, PreviewState, PreviewStatus } from "../bridge/tools.js";
import type { PreviewConfig } from "../config/schema.js";
import { git } from "../workspace/git.js";

export type PreviewEvent =
  | { type: "preview.started"; sha: string; port: number }
  | { type: "preview.stopped"; sha: string; reason: "idle" | "full" | "down" }
  | { type: "preview.failed"; sha: string; detail: string };

export interface PreviewManagerOptions {
  root: string; // project root (parent of .crewmux)
  agentDir: string;
  config: PreviewConfig;
  now?: () => number;
  onEvent?: (e: PreviewEvent) => void;
}

/** Bookkeeping for one sha. Task 4 (idle/full eviction, prune) reads `lastTouched`, `child`, `worktree`. */
interface Entry {
  sha: string;
  sha12: string;
  state: PreviewState;
  port?: number;
  log?: string;
  framable?: boolean;
  child?: ChildProcess;
  worktree: string;
  logFile: string;
  lastTouched: number;
  /** Resolves when this start attempt leaves `starting`. */
  settled: Promise<PreviewStatus>;
  settle: (s: PreviewStatus) => void;
}

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const READY_TIMEOUT_MS = 90_000;
const SERVICE_TIMEOUT_MS = 90_000;
const SETUP_TIMEOUT_MS = 10 * 60_000;
const POLL_MS = 200;
const KILL_GRACE_MS = 3_000;
const LOG_TAIL_LINES = 40;

/**
 * Runs the project's program at a given commit, one process per full sha, each in its own detached
 * worktree under .crewmux/state/previews/<sha12>, on its own port, with a clean environment.
 */
export class PreviewManager implements PreviewAccess {
  private readonly entries = new Map<string, Entry>();
  private readonly dir: string;
  private readonly now: () => number;
  /** git worktree operations run one at a time (they share the repo's admin dir). */
  private gitQueue: Promise<unknown> = Promise.resolve();
  private service?: Promise<number>;
  private serviceChild?: ChildProcess;

  constructor(private readonly opts: PreviewManagerOptions) {
    this.dir = join(opts.agentDir, "state", "previews");
    this.now = opts.now ?? Date.now;
  }

  start(sha: string): PreviewStatus {
    if (!FULL_SHA.test(sha)) throw new Error(`not a full commit sha: ${JSON.stringify(sha)}`);
    const existing = this.entries.get(sha);
    if (existing) {
      existing.lastTouched = this.now();
      if (existing.state !== "failed") return snapshot(existing);
    }
    let settle!: (s: PreviewStatus) => void;
    const settled = new Promise<PreviewStatus>((r) => (settle = r));
    const sha12 = sha.slice(0, 12);
    const entry: Entry = {
      sha, sha12, state: "starting", settled, settle, lastTouched: this.now(),
      worktree: join(this.dir, sha12), logFile: join(this.dir, `${sha12}.log`),
    };
    this.entries.set(sha, entry);
    this.run(entry).catch((err: unknown) => this.fail(entry, err instanceof Error ? err.message : String(err)));
    return snapshot(entry);
  }

  status(sha: string): PreviewStatus | undefined {
    const e = this.entries.get(sha);
    return e && snapshot(e);
  }

  touch(sha: string): void {
    const e = this.entries.get(sha);
    if (e) e.lastTouched = this.now();
  }

  /** Test helper: resolves once the current start attempt is `ready` or `failed`. */
  whenSettled(sha: string): Promise<PreviewStatus> {
    const e = this.entries.get(sha);
    if (!e) return Promise.reject(new Error(`preview ${sha} was never started`));
    return e.state === "starting" ? e.settled : Promise.resolve(snapshot(e));
  }

  // ---- start sequence (spec §3; the order is fixed) ----

  private async run(e: Entry): Promise<void> {
    const { config } = this.opts;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(e.logFile, ""); // one log per start attempt: setup output, then the program
    await this.serialGit(() => this.ensureWorktree(e));
    if (!this.current(e)) return;

    if (config.setup) await this.runSetup(e, config.setup);
    else this.linkShared(e);
    if (!this.current(e)) return;

    const servicePort = config.service ? await this.ensureService() : undefined;
    if (!this.current(e)) return;

    const port = await freePort();
    const vars: Record<string, string> = { port: String(port), sha: e.sha12 };
    if (servicePort !== undefined) vars.servicePort = String(servicePort);
    e.port = port;

    const fd = openSync(e.logFile, "a");
    let child: ChildProcess;
    try {
      child = spawn("sh", ["-c", expand(config.command, vars)], {
        cwd: e.worktree, env: { ...this.cleanEnv(vars), PORT: String(port) }, detached: true, stdio: ["ignore", fd, fd],
      });
    } finally {
      closeSync(fd);
    }
    e.child = child;
    child.on("error", (err) => this.fail(e, `could not start: ${err.message}`));
    child.on("exit", (code, signal) => {
      if (e.child !== child) return;
      killGroup(child); // the leader is gone; anything it left in its group goes too
      e.child = undefined;
      if (e.state !== "failed") this.fail(e, `program exited (${signal ?? `code ${code}`})`);
    });

    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (e.child === child && e.state === "starting") {
      if (Date.now() > deadline) return this.fail(e, `not ready within ${READY_TIMEOUT_MS / 1000} s`);
      const res = await fetch(`http://127.0.0.1:${port}${config.ready}`, { signal: AbortSignal.timeout(2_000), redirect: "manual" })
        .catch(() => undefined);
      if (res) await res.body?.cancel().catch(() => {});
      if (res && res.status < 500 && e.child === child && e.state === "starting") {
        e.state = "ready";
        e.framable = framable(res.headers);
        this.opts.onEvent?.({ type: "preview.started", sha: e.sha, port });
        e.settle(snapshot(e));
        return;
      }
      await sleep(POLL_MS);
    }
  }

  /** The entry is still the live attempt for its sha and still starting. */
  private current(e: Entry): boolean {
    return this.entries.get(e.sha) === e && e.state === "starting";
  }

  private serialGit<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.gitQueue.then(fn, fn);
    this.gitQueue = next.catch(() => {});
    return next;
  }

  private async ensureWorktree(e: Entry): Promise<void> {
    const { root } = this.opts;
    if (existsSync(e.worktree)) {
      if (await isWorktreeAt(e.worktree, e.sha)) return;
      rmSync(e.worktree, { recursive: true, force: true });
    }
    // Always prune: a registered worktree whose directory is gone (crash, rm -rf state) blocks `add`.
    await git(root, "worktree", "prune");
    rmSync(join(this.dir, `${e.sha12}.setup-done`), { force: true }); // a fresh worktree needs setup again
    await git(root, "worktree", "add", "--detach", e.worktree, e.sha);
  }

  /** `setup` runs once per worktree; a marker next to it (not inside, to keep the tree clean) records success. */
  private async runSetup(e: Entry, setup: string): Promise<void> {
    const marker = join(this.dir, `${e.sha12}.setup-done`);
    if (existsSync(marker)) return;
    const log = { file: e.logFile, append: true } as const;
    try {
      await execa("sh", ["-c", setup], {
        cwd: e.worktree, env: this.cleanEnv({ sha: e.sha12 }), extendEnv: false, timeout: SETUP_TIMEOUT_MS,
        stdin: "ignore", stdout: log, stderr: log,
      });
    } catch (err) {
      throw new Error(`setup failed: ${(err as { shortMessage?: string }).shortMessage ?? String(err)}`);
    }
    writeFileSync(marker, "");
  }

  private linkShared(e: Entry): void {
    for (const rel of this.opts.config.share) {
      const src = join(this.opts.root, rel);
      const dst = join(e.worktree, rel);
      if (!existsSync(src) || lexists(dst)) continue;
      mkdirSync(dirname(dst), { recursive: true });
      symlinkSync(src, dst);
    }
  }

  /** The backing service starts once per manager; every preview shares its port. */
  private ensureService(): Promise<number> {
    this.service ??= this.startService().catch((err: unknown) => {
      this.service = undefined; // let a later start retry
      throw err;
    });
    return this.service;
  }

  private async startService(): Promise<number> {
    const svc = this.opts.config.service!;
    const port = await freePort();
    const vars = { servicePort: String(port) };
    const logFile = join(this.dir, "service.log");
    const fd = openSync(logFile, "w");
    let child: ChildProcess;
    try {
      child = spawn("sh", ["-c", expand(svc.command, vars)], {
        cwd: this.opts.root, env: this.cleanEnv(vars), detached: true, stdio: ["ignore", fd, fd],
      });
    } finally {
      closeSync(fd);
    }
    this.serviceChild = child;
    let exited = false;
    child.on("error", () => (exited = true));
    child.on("exit", () => {
      exited = true;
      if (this.serviceChild === child) {
        this.serviceChild = undefined;
        this.service = undefined;
      }
    });
    const deadline = Date.now() + SERVICE_TIMEOUT_MS;
    while (!(await tcpAccepts(port))) {
      if (exited) throw new Error(`preview service exited:\n${tail(logFile)}`);
      if (Date.now() > deadline) {
        killGroup(child);
        throw new Error(`preview service not accepting on port ${port} within ${SERVICE_TIMEOUT_MS / 1000} s`);
      }
      await sleep(POLL_MS);
    }
    return port;
  }

  /** PATH, HOME, NODE_ENV and preview.env (placeholders expanded). Nothing else from the harness. */
  private cleanEnv(vars: Record<string, string>): Record<string, string> {
    const env: Record<string, string> = { NODE_ENV: "development" };
    if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
    if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
    for (const [k, v] of Object.entries(this.opts.config.env)) env[k] = expand(v, vars);
    return env;
  }

  private fail(e: Entry, detail: string): void {
    if (e.state === "failed") return;
    e.state = "failed";
    const logTail = existsSync(e.logFile) ? tail(e.logFile) : "";
    e.log = logTail ? `${logTail}\n${detail}` : detail;
    if (e.child) {
      killGroup(e.child);
      e.child = undefined;
    }
    this.opts.onEvent?.({ type: "preview.failed", sha: e.sha, detail });
    e.settle(snapshot(e));
  }
}

const snapshot = (e: Entry): PreviewStatus => {
  const s: PreviewStatus = { state: e.state };
  if (e.port !== undefined) s.port = e.port;
  if (e.log !== undefined) s.log = e.log;
  if (e.framable !== undefined) s.framable = e.framable;
  return s;
};

/** Replace {name} with vars[name]; unknown placeholders stay literal. */
const expand = (s: string, vars: Record<string, string>) => s.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);

/** false when the response refuses framing: any X-Frame-Options, or frame-ancestors other than `*`. */
function framable(h: Headers): boolean {
  if (h.get("x-frame-options")) return false;
  const csp = h.get("content-security-policy");
  if (!csp) return true;
  for (const directive of csp.split(/[;,]/)) {
    const [name, ...values] = directive.trim().split(/\s+/);
    if (name?.toLowerCase() === "frame-ancestors" && !(values.length === 1 && values[0] === "*")) return false;
  }
  return true;
}

const tail = (file: string) => readFileSync(file, "utf8").trimEnd().split("\n").slice(-LOG_TAIL_LINES).join("\n");

const lexists = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** `dir` is itself the top of a git worktree whose HEAD is `sha` (not just inside the main repo). */
async function isWorktreeAt(dir: string, sha: string): Promise<boolean> {
  try {
    const top = await git(dir, "rev-parse", "--show-toplevel");
    return realpathSync(top) === realpathSync(dir) && (await git(dir, "rev-parse", "HEAD")) === sha;
  } catch {
    return false;
  }
}

/** Kill the whole process group: SIGTERM, then SIGKILL after a grace period. */
export function killGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    return; // already gone
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch { /* exited in time */ }
  }, KILL_GRACE_MS).unref();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function tcpAccepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ port, host: "127.0.0.1" });
    sock.setTimeout(1_000);
    sock.once("connect", () => (sock.destroy(), resolve(true)));
    sock.once("error", () => resolve(false));
    sock.once("timeout", () => (sock.destroy(), resolve(false)));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
