import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import type { PreviewAccess, PreviewState, PreviewStatus } from "../bridge/tools.js";
import type { PreviewConfig } from "../config/schema.js";
import type { Board } from "../protocol/index.js";
import { git } from "../workspace/git.js";
import { startPickerProxy, type PickerProxy } from "./preview-proxy.js";

/** A proposal's commits: its base and every option's commit. They are on no board, but its previews must live while it is open. */
export interface ProposalShas {
  base: string;
  options: { commit: string }[];
}

/** Every before/after sha of every card on these boards, plus the base and option commits of the open proposals: what prune keeps. */
export function referencedShas(boards: Board[], proposals: ProposalShas[] = []): Set<string> {
  const shas = new Set<string>();
  for (const p of proposals) {
    shas.add(p.base);
    for (const o of p.options) shas.add(o.commit);
  }
  for (const b of boards) {
    for (const col of b.columns) {
      for (const card of col.cards) {
        if (card.preview?.before) shas.add(card.preview.before);
        if (card.preview?.after) shas.add(card.preview.after);
      }
    }
  }
  return shas;
}

export type PreviewEvent =
  | { type: "preview.started"; sha: string; port: number }
  | { type: "preview.stopped"; sha: string; reason: StopReason }
  | { type: "preview.failed"; sha: string; detail: string };

/** idle: no heartbeat for idleMinutes; full: made room for another; down: stopAll; pruned: no board references the sha. */
export type StopReason = "idle" | "full" | "down" | "pruned";

/**
 * Where a project's preview worktrees, logs and pid files live:
 * `${XDG_CACHE_HOME:-~/.cache}/crewmux-leap/previews/<project>-<12 hex of sha256(realpath root)>`.
 * Outside the project, so test runners, tsc, file watchers and IDEs never pick them up.
 */
export function defaultPreviewDir(root: string, project: string): string {
  const xdg = process.env.XDG_CACHE_HOME;
  const cache = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".cache");
  let real = root;
  try {
    real = realpathSync(root);
  } catch {
    // a root that does not exist (yet) still gets a stable name
  }
  return join(cache, "crewmux-leap", "previews", `${project}-${createHash("sha256").update(real).digest("hex").slice(0, 12)}`);
}

/**
 * A tracked file a preview must never read: `.env` or `.env.*` at any depth, except templates whose
 * name ends in `.example` or `.sample`. Deleted from every preview worktree; `crewmux-leap doctor` warns.
 */
export function isEnvFile(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return /^\.env(\..*)?$/.test(name) && !/\.(example|sample)$/.test(name);
}

/** The env files (isEnvFile) the project's git repository tracks; [] when it is not a repository. For `crewmux-leap doctor`. */
export function trackedEnvFiles(root: string): string[] {
  try {
    return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\0").filter((p) => p && isEnvFile(p));
  } catch {
    return [];
  }
}

export interface PreviewManagerOptions {
  root: string; // project root (parent of .agents)
  /** config.yaml → project; names the default dir. Default: the root's folder name. */
  project?: string;
  /** Worktrees, logs, pid files and markers go here. Default defaultPreviewDir(root, project). */
  dir?: string;
  config: PreviewConfig;
  now?: () => number;
  onEvent?: (e: PreviewEvent) => void;
  /** The board's origin. When set (here or via setBoardOrigin), each ready program gets a picker proxy. */
  boardOrigin?: string;
}

/** Bookkeeping for one start attempt of one sha. */
interface Entry {
  sha: string;
  sha12: string;
  state: PreviewState;
  port?: number;
  /** The program's own port; `port` is the proxy's once there is one. */
  upstreamPort?: number;
  proxy?: PickerProxy;
  log?: string;
  framable?: boolean;
  child?: ChildProcess;
  /** The `setup` shell while it runs (its own process group). */
  setup?: ChildProcess;
  worktree: string;
  logFile: string;
  lastTouched: number;
  /** The page closed this preview's card: not in use any more, so it may make room for another. */
  released?: boolean;
  /** Resolves when this start attempt leaves `starting`. */
  settled: Promise<PreviewStatus>;
  settle: (s: PreviewStatus) => void;
}

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const READY_TIMEOUT_MS = 90_000;
const SERVICE_TIMEOUT_MS = 90_000;
const SETUP_TIMEOUT_MS = 10 * 60_000;
const POLL_MS = 200;
/**
 * How long a picker proxy listens before its preview is reported ready. Under WSL, Windows reaches a port that was
 * just opened only after a moment; a frame loaded sooner shows "can't connect" until it is reloaded.
 */
export const PROXY_WARMUP_MS = 2_000;
const KILL_GRACE_MS = 3_000;
/** On shutdown (`crewmux-leap down` gives the harness only a few seconds): SIGKILL after 1 s. */
const STOP_GRACE_MS = 1_000;
const GROUP_POLL_MS = 50;
/** Touched within three heartbeats (30 s each): a board tab has this preview open. */
const IN_USE_MS = 90_000;
const FULL_LOG = "too many previews open — close a tab or raise preview.maxRunning";
const STOPPING_LOG = "crewmux-leap is stopping";
/** Names under the previews dir that belong to one sha: its worktree, log, setup marker and pid file. */
const SHA_FILE = /^([0-9a-f]{12})(\.log|\.setup-done|\.pid)?$/;
/** Process groups a harness started: `<pid>\n<cwd>\n`, so a later run can reap them after a crash. */
const PID_FILE = /^(?:[0-9a-f]{12}|service)\.pid$/;
const SERVICE_PID = "service.pid";
const LOG_TAIL_LINES = 40;

/**
 * Runs the project's program at a given commit, one process per full sha, each in its own detached
 * worktree under the previews dir (defaultPreviewDir: outside the project), on its own port, with
 * a clean environment.
 */
export class PreviewManager implements PreviewAccess {
  private readonly entries = new Map<string, Entry>();
  private readonly dir: string;
  private readonly now: () => number;
  /** git worktree operations run one at a time (they share the repo's admin dir). */
  private gitQueue: Promise<unknown> = Promise.resolve();
  private service?: Promise<number>;
  private serviceChild?: ChildProcess;
  /** Bumped by stopAll, so a service start already under way does not spawn afterwards. */
  private epoch = 0;
  /** Set by stopAll: nothing starts any more (the page may still POST while the server closes). */
  private closed = false;
  /** Stops makeRoom started without waiting, with the groups they kill; stopAll hurries and waits for them. */
  private readonly evicting = new Map<Promise<void>, (number | undefined)[]>();

  constructor(private readonly opts: PreviewManagerOptions) {
    this.dir = opts.dir ?? defaultPreviewDir(opts.root, opts.project ?? basename(opts.root));
    this.now = opts.now ?? Date.now;
  }

  /** At harness start: kill what a crashed run left running, then drop worktrees no board references. */
  async recover(referenced: Set<string>): Promise<void> {
    await reapOrphans(this.dir, this.opts.root);
    await this.prune(referenced);
  }

  start(sha: string): PreviewStatus {
    if (!FULL_SHA.test(sha)) throw new Error(`not a full commit sha: ${JSON.stringify(sha)}`);
    if (this.closed) return { state: "failed", log: STOPPING_LOG };
    const existing = this.entries.get(sha);
    if (existing) {
      existing.lastTouched = this.now();
      existing.released = false;
      if (existing.state !== "failed") return snapshot(existing);
    }
    let settle!: (s: PreviewStatus) => void;
    const settled = new Promise<PreviewStatus>((r) => (settle = r));
    const sha12 = sha.slice(0, 12);
    const entry: Entry = {
      sha, sha12, state: "starting", settled, settle, lastTouched: this.now(),
      worktree: join(this.dir, sha12), logFile: join(this.dir, `${sha12}.log`),
    };
    const room = this.makeRoom();
    this.entries.set(sha, entry);
    if (!room) {
      this.fail(entry, FULL_LOG, false);
      return snapshot(entry);
    }
    this.run(entry).catch((err: unknown) => this.fail(entry, err instanceof Error ? err.message : String(err)));
    return snapshot(entry);
  }

  status(sha: string): PreviewStatus | undefined {
    const e = this.entries.get(sha);
    return e && snapshot(e);
  }

  touch(sha: string): void {
    const e = this.entries.get(sha);
    if (e) {
      e.lastTouched = this.now();
      e.released = false;
    }
  }

  /** No board tab shows this preview any more: it no longer counts as in use. It keeps running. */
  release(sha: string): void {
    const e = this.entries.get(sha);
    if (e) e.released = true;
  }

  /** Known once the board server listens; previews that become ready afterwards get a picker proxy. */
  setBoardOrigin(origin: string): void {
    this.opts.boardOrigin = origin;
  }

  /** Test helper: resolves once the current start attempt is `ready` or `failed`. */
  whenSettled(sha: string): Promise<PreviewStatus> {
    const e = this.entries.get(sha);
    if (!e) return Promise.reject(new Error(`preview ${sha} was never started`));
    return e.state === "starting" ? e.settled : Promise.resolve(snapshot(e));
  }

  /** Stop every program with no start or touch for idleMinutes. Called every 30 s by the harness. */
  async sweep(): Promise<void> {
    const idleMs = this.opts.config.idleMinutes * 60_000;
    const now = this.now();
    const idle = [...this.entries.values()].filter((e) => running(e) && now - e.lastTouched >= idleMs);
    await Promise.all(idle.map((e) => this.stop(e, "idle")));
  }

  /** Stop every sha not in `referenced` and delete its worktree, log and setup marker. */
  async prune(referenced: Set<string>): Promise<void> {
    const gone = [...this.entries.values()].filter((e) => !referenced.has(e.sha));
    await Promise.all(gone.map((e) => this.stop(e, "pruned"))); // failed entries are forgotten too
    const keep = new Set([...referenced].map((sha) => sha.slice(0, 12)));
    await this.removeFiles((sha12) => !keep.has(sha12), true);
  }

  /**
   * Stop all programs, then the service (SIGKILL after 1 s), remove every preview worktree, then
   * `git worktree prune`. Afterwards nothing starts any more.
   */
  async stopAll(): Promise<void> {
    this.closed = true;
    this.epoch++;
    const service = this.serviceChild;
    this.serviceChild = undefined;
    this.service = undefined;
    const all = [...this.entries.values()];
    this.entries.clear();
    // Evictions under way used the long grace: kill their groups again with the short one.
    const evicting = [...this.evicting].map(([stopping, pids]) =>
      Promise.all([stopping.catch(() => {}), ...pids.map((pid) => killGroup(pid, STOP_GRACE_MS))]));
    await Promise.all([...all.map((e) => this.stop(e, "down", STOP_GRACE_MS)), ...evicting]);
    await killGroup(service?.pid, STOP_GRACE_MS);
    if (service?.pid !== undefined) removePidFile(join(this.dir, SERVICE_PID), service.pid);
    await this.removeFiles(() => true, false);
  }

  /**
   * Stop the least recently touched programs that are not in use until one more fits under
   * maxRunning. False (nothing stopped) when there are not enough of them.
   */
  private makeRoom(): boolean {
    const live = [...this.entries.values()].filter(running);
    const excess = live.length - this.opts.config.maxRunning + 1;
    if (excess <= 0) return true;
    const now = this.now();
    const idle = live.filter((e) => e.released || now - e.lastTouched >= IN_USE_MS).sort((a, b) => a.lastTouched - b.lastTouched);
    if (idle.length < excess) return false;
    for (const e of idle.slice(0, excess)) {
      const pids = [e.child?.pid, e.setup?.pid];
      const stopping = this.stop(e, "full");
      this.evicting.set(stopping, pids);
      void stopping.catch(() => {}).finally(() => this.evicting.delete(stopping));
    }
    return true;
  }

  /** Forget one attempt and kill its process group (or its setup's); resolves once they are gone. */
  private async stop(e: Entry, reason: StopReason, graceMs = KILL_GRACE_MS): Promise<void> {
    if (this.entries.get(e.sha) === e) this.entries.delete(e.sha);
    const { child, setup, proxy } = e;
    e.proxy = undefined;
    void proxy?.close().catch(() => {});
    e.child = undefined; // the exit listener ignores a child that is no longer the entry's
    e.setup = undefined;
    if (running(e)) {
      e.state = "failed"; // only callers still holding whenSettled() see this; status() is undefined now
      e.log = `stopped (${reason})`;
      this.opts.onEvent?.({ type: "preview.stopped", sha: e.sha, reason });
      e.settle(snapshot(e));
    }
    await Promise.all([this.kill(e, child?.pid, graceMs), this.kill(e, setup?.pid, graceMs)]);
  }

  /** Kill one of the entry's process groups, then forget its pid file (unless a newer attempt wrote it). */
  private async kill(e: Entry, pid: number | undefined, graceMs = KILL_GRACE_MS): Promise<void> {
    if (pid === undefined) return;
    await killGroup(pid, graceMs);
    removePidFile(this.pidFile(e), pid);
  }

  private pidFile(e: Entry): string {
    return join(this.dir, `${e.sha12}.pid`);
  }

  /**
   * Delete worktrees (and, with `logs`, logs) under the previews dir whose sha12 `match`es,
   * except those of a live entry, then `git worktree prune`. Setup markers go with their worktree.
   */
  private removeFiles(match: (sha12: string) => boolean, logs: boolean): Promise<void> {
    return this.serialGit(async () => {
      const live = new Set([...this.entries.values()].map((e) => e.sha12));
      const names = existsSync(this.dir) ? readdirSync(this.dir) : [];
      for (const name of names) {
        const m = SHA_FILE.exec(name);
        if (!m || live.has(m[1]!) || !match(m[1]!) || (m[2] === ".log" && !logs)) continue;
        rmSync(join(this.dir, name), { recursive: true, force: true });
      }
      await git(this.opts.root, "worktree", "prune");
    });
  }

  // ---- start sequence (spec §3; the order is fixed) ----

  private async run(e: Entry): Promise<void> {
    const { config } = this.opts;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(e.logFile, ""); // one log per start attempt: setup output, then the program
    await this.serialGit(async () => {
      if (this.current(e)) await this.ensureWorktree(e);
    });
    if (!this.current(e)) return;

    if (config.setup) await this.runSetup(e, config.setup);
    else this.linkShared(e);
    if (!this.current(e)) return;

    const servicePort = config.service ? await this.ensureService() : undefined;
    if (!this.current(e)) return;

    const port = await freePort();
    if (!this.current(e)) return;
    const vars: Record<string, string> = { port: String(port), sha: e.sha12 };
    if (servicePort !== undefined) vars.servicePort = String(servicePort);
    e.port = port;
    e.upstreamPort = port;

    // The proxy listens from the start, so port forwarders know its port by the time anyone frames it.
    let proxyAt = 0;
    if (this.opts.boardOrigin) {
      const proxy = await startPickerProxy({ upstreamPort: port, boardOrigin: this.opts.boardOrigin });
      if (!this.current(e)) {
        await proxy.close();
        return;
      }
      e.proxy = proxy;
      proxyAt = Date.now();
    }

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
    if (child.pid !== undefined) writePidFile(this.pidFile(e), child.pid, e.worktree);
    child.on("error", (err) => this.fail(e, `could not start: ${err.message}`));
    child.on("exit", (code, signal) => {
      if (e.child !== child) return;
      void this.kill(e, child.pid); // the leader is gone; anything it left in its group goes too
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
        e.framable = framable(res.headers);
        let shownPort = port;
        if (e.proxy) {
          const wait = proxyAt + PROXY_WARMUP_MS - Date.now();
          if (wait > 0) await sleep(wait);
          if (e.child !== child || e.state !== "starting") return;
          e.port = shownPort = e.proxy.port;
          e.framable = true; // the proxy drops CSP / X-Frame-Options from HTML
        }
        e.state = "ready";
        this.opts.onEvent?.({ type: "preview.started", sha: e.sha, port: shownPort });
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
    if (existsSync(e.worktree) && !(await isWorktreeAt(e.worktree, e.sha))) rmSync(e.worktree, { recursive: true, force: true });
    if (!existsSync(e.worktree)) {
      // Always prune: a registered worktree whose directory is gone (crash, rm -rf) blocks `add`.
      await git(root, "worktree", "prune");
      rmSync(join(this.dir, `${e.sha12}.setup-done`), { force: true }); // a fresh worktree needs setup again
      // The repo's hooks (post-checkout…) would run with the harness's environment: none run here.
      await git(root, "-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", e.worktree, e.sha);
    }
    await scrubEnvFiles(e.worktree);
  }

  /**
   * `setup` runs once per worktree; a marker next to it (not inside, to keep the tree clean) records
   * success. It runs in its own process group, killed once the shell exits (or times out), so
   * nothing it started outlives it.
   */
  private async runSetup(e: Entry, setup: string): Promise<void> {
    const marker = join(this.dir, `${e.sha12}.setup-done`);
    if (existsSync(marker)) return;
    const fd = openSync(e.logFile, "a");
    let child: ChildProcess;
    try {
      child = spawn("sh", ["-c", setup], {
        cwd: e.worktree, env: this.cleanEnv({ sha: e.sha12 }), detached: true, stdio: ["ignore", fd, fd],
      });
    } finally {
      closeSync(fd);
    }
    e.setup = child;
    if (child.pid !== undefined) writePidFile(this.pidFile(e), child.pid, e.worktree);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void killGroup(child.pid);
    }, SETUP_TIMEOUT_MS);
    const end = await new Promise<Error | { code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("error", resolve);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    clearTimeout(timer);
    if (e.setup === child) {
      e.setup = undefined;
      await this.kill(e, child.pid); // whatever it left running (stop() already did this when it took the child)
    }
    if (end instanceof Error) throw new Error(`setup failed: ${end.message}`);
    if (timedOut) throw new Error(`setup failed: not done within ${SETUP_TIMEOUT_MS / 1000} s`);
    if (end.code !== 0) throw new Error(`setup failed: ${end.signal ?? `exit code ${end.code}`}`);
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
    if (this.closed) return Promise.reject(new Error(STOPPING_LOG));
    if (!this.service) {
      const service: Promise<number> = this.startService().catch((err: unknown) => {
        if (this.service === service) this.service = undefined; // let a later start retry
        throw err;
      });
      this.service = service;
    }
    return this.service;
  }

  private async startService(): Promise<number> {
    const svc = this.opts.config.service!;
    const epoch = this.epoch;
    const port = await freePort();
    if (epoch !== this.epoch) throw new Error("previews are stopping");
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
    const pidFile = join(this.dir, SERVICE_PID);
    if (child.pid !== undefined) writePidFile(pidFile, child.pid, this.opts.root);
    let exited = false;
    child.on("error", () => (exited = true));
    child.on("exit", () => {
      exited = true;
      // the leader is gone; anything it left in its group goes too
      void killGroup(child.pid).then(() => child.pid !== undefined && removePidFile(pidFile, child.pid));
      if (this.serviceChild === child) {
        this.serviceChild = undefined;
        this.service = undefined;
      }
    });
    const deadline = Date.now() + SERVICE_TIMEOUT_MS;
    while (!(await tcpAccepts(port))) {
      if (exited) throw new Error(`preview service exited:\n${tail(logFile)}`);
      if (Date.now() > deadline) {
        await killGroup(child.pid);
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

  /** `withLog`: prefix the detail with the attempt's log tail (false when the attempt never ran). */
  private fail(e: Entry, detail: string, withLog = true): void {
    if (e.state === "failed") return;
    e.state = "failed";
    const logTail = withLog && existsSync(e.logFile) ? tail(e.logFile) : "";
    e.log = logTail ? `${logTail}\n${detail}` : detail;
    if (e.child) {
      void this.kill(e, e.child.pid);
      e.child = undefined;
    }
    void e.proxy?.close().catch(() => {});
    e.proxy = undefined;
    this.opts.onEvent?.({ type: "preview.failed", sha: e.sha, detail });
    e.settle(snapshot(e));
  }
}

/** A program is running (or on its way) until it fails or is stopped. */
const running = (e: Entry) => e.state === "starting" || e.state === "ready";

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

/** Delete the tracked `.env` / `.env.*` files (not `*.example` / `*.sample`) of a preview worktree. */
async function scrubEnvFiles(worktree: string): Promise<void> {
  const tracked = (await git(worktree, "ls-files", "-z")).split("\0").filter(Boolean);
  for (const rel of tracked) if (isEnvFile(rel)) rmSync(join(worktree, rel), { force: true });
}

function writePidFile(file: string, pid: number, cwd: string): void {
  writeFileSync(file, `${pid}\n${cwd}\n`);
}

/** Delete a pid file if it still records `pid` (a newer attempt may have written its own). */
function removePidFile(file: string, pid: number): void {
  try {
    if (readFileSync(file, "utf8").split("\n")[0] === String(pid)) rmSync(file, { force: true });
  } catch {
    // already gone
  }
}

/**
 * Kill what a crashed harness left running: every process group recorded in a pid file under `dir`
 * whose leader still runs where it was started (a program or setup: in its worktree under `dir`;
 * the service: in the project `root`). A pid reused by an unrelated process fails that check and is
 * left alone. The pid files are deleted either way.
 */
export async function reapOrphans(dir: string, root: string): Promise<void> {
  if (!existsSync(dir)) return;
  const kills: Promise<void>[] = [];
  for (const name of readdirSync(dir)) {
    if (!PID_FILE.test(name)) continue;
    const file = join(dir, name);
    let lines: string[];
    try {
      lines = readFileSync(file, "utf8").split("\n");
    } catch {
      continue;
    }
    const pid = Number(lines[0]);
    const cwd = lines[1] ?? "";
    const where = name === SERVICE_PID ? realOr(cwd) !== undefined && realOr(cwd) === realOr(root) : isUnder(cwd, dir);
    if (Number.isInteger(pid) && pid > 1 && where && runsIn(pid, cwd)) kills.push(killGroup(pid, STOP_GRACE_MS));
    rmSync(file, { force: true });
  }
  await Promise.all(kills);
}

const realOr = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
};

/** `path` is inside `dir` (both resolved; a path that no longer exists is not). */
function isUnder(path: string, dir: string): boolean {
  const p = realOr(path);
  const d = realOr(dir);
  return p !== undefined && d !== undefined && p.startsWith(d + sep);
}

/** Process `pid` exists and its working directory is `cwd` (Linux /proc). */
function runsIn(pid: number, cwd: string): boolean {
  const actual = realOr(`/proc/${pid}/cwd`);
  return actual !== undefined && actual === realOr(cwd);
}

/**
 * Kill the process group led by `pid`: SIGTERM, then SIGKILL if it is still there after a grace
 * period. Resolves once the group is gone. The group is polled, so the SIGKILL is never sent to a
 * group id that was already released (and could have been reused by then).
 */
export async function killGroup(pid: number | undefined, graceMs = KILL_GRACE_MS): Promise<void> {
  if (pid === undefined || !signalGroup(pid, "SIGTERM")) return; // already gone
  const killAt = Date.now() + graceMs;
  let killed = false;
  while (signalGroup(pid, 0)) {
    if (!killed && Date.now() >= killAt) killed = signalGroup(pid, "SIGKILL") || true;
    else if (killed && Date.now() >= killAt + graceMs) return; // stuck in the kernel; nothing more to do
    await sleep(GROUP_POLL_MS);
  }
}

/** Send a signal (0: just probe) to a process group. False when no such group (or not ours). */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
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
