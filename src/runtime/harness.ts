import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRolePrompt, loadConfig, roleColor, type LoadedConfig } from "../config/load.js";
import { EventBus } from "../core/event-bus.js";
import { PathPolicy } from "../core/policy-engine.js";
import { SessionRegistry } from "../core/session-registry.js";
import { HarnessMcpServer } from "../bridge/mcp-server.js";
import { launcherFor } from "../agents/launchers/index.js";
import { EventStore } from "../persistence/events.js";
import { removeBoardView, writeBoardView } from "../persistence/boards.js";
import { ProjectBoards } from "./project-boards.js";
import { BOARD_PAGE } from "./board-export.js";
import { openDb, type Db } from "../persistence/sqlite.js";
import { createWorktree } from "../workspace/worktree.js";
import * as tmux from "../terminal/tmux.js";
import { PANEL_COLUMNS } from "../terminal/chrome.js";
import { BoardName, boardUrl, newId, PROGRESS_BOARD, TEAM_BOARD, USER, type AgentEnvelope, type AgentSessionInfo, type ArtifactRef, type Board, type HarnessEvent } from "../protocol/index.js";
import { formatDelivery, harnessPreamble, specGateLine } from "./prompt.js";
import { findCodexSession, resolveResume } from "./resume.js";
import { prepareVendor } from "./vendor-setup.js";
import { contextUsage, type ContextUsage } from "./usage.js";
import { compactCommand, compactFocusMode } from "../agents/presets.js";
import { ToolError, type BoardAccess } from "../bridge/tools.js";
import { teamBoard } from "./team-board.js";
import { launchCwd, Readiness, wakeLine, WatchScheduler } from "./watch.js";
import { MessageFeed } from "./message-feed.js";
import type { WatchConfig } from "../config/schema.js";
import { PreviewManager, referencedShas } from "./previews.js";
import { isProposalEvent, ProposalBook, proposalShas } from "./proposals.js";
import { resolveRoleMcp } from "../config/role-mcp.js";
import { changedFiles, resolveCommit } from "../workspace/git.js";


export interface HarnessOptions {
  tmuxSession: string; // must already exist — `crewmux-leap up` creates it with the harness in window 0
  log?: (line: string) => void;
  watchIntervalMs?: number;
  usageIntervalMs?: number; // how often context usage is re-read from the CLIs' session files (default 20 s)
  debug?: boolean; // log every MCP call (method + tool name) in the harness window
  /** Command for the sidebar pane in each agent window (`agent panel`); omitted = no sidebar. */
  panelArgv?: string[];
  /** argv that re-runs this CLI (node + script); built-in role MCP servers launch as `<self> mcp <id>`. */
  self: string[];
  dbFile?: string; // default .agents/state/harness.db
  /** Where preview worktrees, logs and pid files go (tests); default defaultPreviewDir (user cache). */
  previewDir?: string;
  wakeIntervalMs?: number; // how often watcher roles (coordinator) are checked for a due wake (default 30 s)
}

/**
 * Composition root for one run: MCP bridge + session registry + tmux delivery.
 * Launches each role's native CLI in its own tmux window and routes messages between them.
 */
export class Harness {
  readonly runId = newId("r");
  readonly bus = new EventBus();
  readonly sessions = new SessionRegistry(this.bus);
  private readonly mcp: HarnessMcpServer;
  private readonly tokens = new Map<string, string>(); // sessionId → token
  private readonly artifacts = new Map<string, ArtifactRef>();
  private readonly deliveryQueues = new Map<string, Promise<void>>(); // paneId → tail, keeps pastes from interleaving
  private db?: Db;
  private store?: EventStore;
  private watcher?: NodeJS.Timeout;
  private usageTimer?: NodeJS.Timeout;
  private wakeTimer?: NodeJS.Timeout;
  private sweepTimer?: NodeJS.Timeout;
  /** Live before/after previews of board cards; only when config.yaml has a `preview` block. */
  private readonly previews?: PreviewManager;
  private readonly scheduler = new WatchScheduler();
  /** Which sessions' CLIs are up (first MCP request, or a minute after launch) — wakes wait for it. */
  private readonly readiness = new Readiness();
  private readonly feed: MessageFeed;
  private readonly usage = new Map<string, ContextUsage>(); // role → latest known context size
  /** role → the last compaction sent: when, the size before it, and the newest size read since. */
  private readonly compactions = new Map<string, { at: number; before?: number; after?: number }>();
  private readonly unverified = new Map<string, { at: number; tokens?: number }>(); // role → a compaction that never shrank anything
  /** Browser credential for the board pages; one per run, never logged (written 0600 to state/board-view.json). */
  private readonly boardToken = randomBytes(32).toString("base64url");
  private readonly boards: ProjectBoards;
  /** Proposals and the answers to them, of every run, then each new one: open proposals outlive restarts, and polling never re-reads the store. */
  private readonly messageLog: HarnessEvent[] = [];
  private readonly proposalBook = new ProposalBook({
    events: () => this.messageLog,
    running: (role) => this.sessions.byRole(role) !== undefined,
    known: (role) => Object.hasOwn(this.config.roles, role),
    publish: (e) => void this.bus.publish({ ...e, runId: this.runId }),
  });

  constructor(private config: LoadedConfig, private readonly opts: HarnessOptions) {
    this.boards = new ProjectBoards({
      root: config.root, agentDir: config.dir, team: () => this.teamBoard(), warn: (what, err) => this.warn(what, err),
      leadRole: config.project.spec.leadRole,
      ...(config.project.boards.plan ? { planPath: config.project.boards.plan } : {}),
    });
    this.feed = new MessageFeed({
      scheduler: this.scheduler,
      artifacts: (id) => this.artifacts.get(id),
      planFile: () => this.boards.planFile(),
      artifactRoot: this.artifactRoot(),
      runId: this.runId,
      baseBranch: config.project.baseBranch,
    });
    if (config.project.preview) {
      this.previews = new PreviewManager({
        root: config.root, project: config.project.project, config: config.project.preview,
        ...(opts.previewDir ? { dir: opts.previewDir } : {}),
        onEvent: (e) => this.bus.publish({ ...e, runId: this.runId }),
      });
    }
    this.setWatchers();
    const onCall = opts.debug ? (c: { role: string }, method: string, detail: string) => opts.log?.(`  mcp ${c.role} ${method} ${detail}`.trimEnd()) : undefined;
    this.mcp = new HarnessMcpServer({
      bus: this.bus,
      sessions: this.sessions,
      policy: new PathPolicy(config.policy),
      agentDir: config.dir,
      leadRole: config.project.spec.leadRole,
      usage: (role) => this.usageOf(role),
      contextNote: (role) => this.compactNote(role),
      compact: (by, target, focus) => this.compact(target, { by, focus }),
      boards: this.boardAccess(),
      resolveCommit: (ref) => resolveCommit(config.root, ref),
      changedFiles: (base, commit) => changedFiles(config.root, base, commit),
      messages: this.feed,
    }, onCall, (caller) => this.readiness.request(caller.sessionId));
  }

  /** Watchers from the current config; a new or changed one starts from its unread messages in the feed. */
  private setWatchers(): void {
    this.scheduler.setWatchers(watchersOf(this.config), (role) => this.feed.unread(role));
  }

  async start(): Promise<void> {
    this.db = openDb(this.opts.dbFile ?? join(this.config.dir, "state", "harness.db"));
    const store = (this.store = new EventStore(this.db));
    for (const e of store.proposalMessages()) this.messageLog.push(e); // before subscribing, so nothing is counted twice
    this.bus.addSink((e) => store.append(e));
    this.bus.subscribe((e) => this.onEvent(e));
    await this.mcp.start();
    this.previews?.setBoardOrigin(this.mcp.origin);
    writeBoardView(this.config.dir, { runId: this.runId, origin: this.mcp.origin, token: this.boardToken });
    this.bus.publish({ type: "run.status", runId: this.runId, status: "started", project: this.config.project.project });
    this.watcher = setInterval(() => void this.reapExited(), this.opts.watchIntervalMs ?? 2000);
    this.usageTimer = setInterval(() => this.pollUsage(), this.opts.usageIntervalMs ?? 20_000);
    this.wakeTimer = setInterval(() => this.tick(Date.now()), this.opts.wakeIntervalMs ?? 30_000);
    if (this.previews) {
      const previews = this.previews;
      // A crashed run left programs (pid files) and worktrees behind: kill them, drop the unreferenced ones.
      await previews.recover(this.keptShas()).catch((err: unknown) => this.warn("preview recovery", err));
      this.sweepTimer = setInterval(() => previews.sweep().catch((err: unknown) => this.warn("preview sweep", err)), 30_000);
    }
  }

  /**
   * Open a role's native CLI in a new tmux window. By default it continues the role's last
   * conversation (same vendor, same working directory) if the vendor still has it; `fresh` skips that.
   */
  async launch(role: string, { fresh = false, reload = false }: { fresh?: boolean; reload?: boolean } = {}): Promise<AgentSessionInfo> {
    // Opening a role at runtime re-reads roles/agents so a role just added to roles.yaml works without a restart.
    if (reload) {
      const latest = loadConfig(this.config.root);
      this.config = { ...this.config, roles: latest.roles, agents: latest.agents };
      this.setWatchers();
    }
    const binding = this.config.roles[role];
    if (!binding) throw new Error(`unknown role "${role}"`);
    if (this.sessions.byRole(role)) throw new Error(`role "${role}" is already running`);
    const def = this.config.agents.get(binding.agent)!; // existence checked by loadConfig
    const launcher = launcherFor(def.kind);

    const sessionId = newId("s");
    const cwd = launchCwd(this.config.root, this.config.project.isolation, binding) === "worktree"
      ? (await createWorktree(this.config.root, this.config.dir, this.runId, role, this.config.project.baseBranch)).path
      : this.config.root;
    const token = this.mcp.issueToken({ runId: this.runId, sessionId, role, agentId: def.id, cwd });
    this.readiness.launch(sessionId, Date.now());
    const prev = fresh ? undefined : this.store?.lastSession(role);
    const resumeId = resolveResume(prev && { harnessSessionId: prev.id, kind: prev.kind, cwd: prev.cwd, ...(prev.providerSessionId ? { providerSessionId: prev.providerSessionId } : {}) }, def, cwd);
    const providerSessionId = resumeId ?? (launcher.presetSessionId(def) ? randomUUID() : undefined);
    const systemPrompt = [harnessPreamble(this.config.project.project, role, def.id, sessionId, { watch: !!binding.watch, specGate: specGateLine(this.config) }), buildRolePrompt(this.config, role)].filter(Boolean).join("\n\n");

    const spec = launcher.build(def, {
      sessionId, role, systemPrompt, token, mcpUrl: this.mcp.url,
      ...(binding.model ? { model: binding.model } : {}),
      ...(binding.compactAt ? { compactAt: binding.compactAt } : {}),
      ...(binding.mcp.length ? { stdioServers: resolveRoleMcp(this.config, role, this.opts.self) } : {}),
      ...(providerSessionId ? { providerSessionId } : {}),
      ...(resumeId ? { resumeId } : {}),
    });
    if (resumeId) this.opts.log?.(`  ${role}: resuming ${def.kind} conversation ${resumeId}`);
    const prepared = prepareVendor(def, cwd);
    if (prepared) this.opts.log?.(`  ${role}: ${prepared}`);
    let window: string;
    let pane: string;
    try {
      ({ window, pane } = await tmux.newWindow(this.opts.tmuxSession, role, cwd, [spec.command, ...spec.args], spec.env));
      await this.decorate(window, pane, role, def.kind, binding.model ?? def.model);
    } catch (err) {
      this.mcp.revokeToken(token);
      this.readiness.forget(sessionId);
      throw err;
    }
    this.tokens.set(sessionId, token);
    // A wake recorded for an earlier session of this role was typed into a CLI that is gone (or never
    // read it); the new session gets the next wake as soon as it is ready.
    this.scheduler.resetAwaiting(role);
    const session: AgentSessionInfo = {
      id: sessionId, runId: this.runId, role, agentId: def.id, kind: def.kind, cwd, window, pane, status: "running",
      ...(providerSessionId ? { providerSessionId } : {}),
    };
    this.sessions.add(session);
    return session;
  }

  /** Tab state + pane labels + the sidebar panel on the left of the agent. */
  private async decorate(window: string, pane: string, role: string, vendor: string, model: string | undefined): Promise<void> {
    await tmux.setOption("window", window, "@dot", "●");
    await tmux.setOption("window", window, "@color", roleColor(this.config, role));
    await tmux.setOption("window", window, "@vendor", vendor);
    await tmux.setOption("window", window, "@unread", "0");
    await tmux.setOption("pane", pane, "@label", [role, vendor, model].filter(Boolean).join(" · "));
    if (!this.opts.panelArgv) return;
    const panel = await tmux.splitLeft(pane, this.config.root, this.opts.panelArgv,
      { CREWMUX_LEAP_HOME: this.config.dir, CREWMUX_LEAP_RUN_ID: this.runId, CREWMUX_LEAP_VIEWER: role }, PANEL_COLUMNS);
    await tmux.setOption("pane", panel, "@label", "harness");
    // tmux resizes panes proportionally; pin the sidebar so the agent gets all extra width.
    await tmux.setWindowHook(window, "window-resized", `resize-pane -t ${panel} -x ${PANEL_COLUMNS}`);
  }

  /** Close one role at runtime: its CLI and window go away, its token is revoked, its conversation stays resumable. */
  async close(role: string): Promise<void> {
    const s = this.sessions.byRole(role);
    if (!s) throw new Error(`role "${role}" is not running`);
    await tmux.killWindow(s.window);
    this.markExited(s.id);
  }

  /**
   * Close + reopen in one step, done by the harness itself — so an agent can restart itself (its own
   * shell dies with its window, which would cut a client-side "close && open" in half). Picks up
   * changed config and continues the same conversation unless `fresh`.
   */
  async restart(role: string, { fresh = false }: { fresh?: boolean } = {}): Promise<AgentSessionInfo> {
    if (this.sessions.byRole(role)) await this.close(role);
    return this.launch(role, { fresh, reload: true });
  }

  /** Board URL with the view token, for `crewmux-leap board` / Ctrl-b B: by default `progress` once it exists, else `team`. */
  boardUrl(name?: string): string {
    name ??= this.boards.get(PROGRESS_BOARD) ? PROGRESS_BOARD : TEAM_BOARD;
    if (!BoardName.safeParse(name).success) throw new Error(`"${name}" is not a board name (lowercase letters, digits and "-")`);
    return boardUrl({ origin: this.mcp.origin, token: this.boardToken }, name);
  }

  /** The generated team board, from this run's events and roles.yaml as it is now. */
  teamBoard(): Board {
    const roles = this.status().map(({ role, agent, status }) => ({ role, agent, status }));
    return teamBoard({ project: this.config.project.project, roles, events: this.store?.replay(this.runId) ?? [], now: Date.now() });
  }

  /** A board's current data (team, plan or authored), for `crewmux-leap board export`. */
  board(name: string): Board {
    const b = BoardName.safeParse(name).success ? this.boards.get(name) : undefined;
    if (!b) throw new Error(`no board named "${name}" — \`crewmux-leap board\` shows all boards`);
    return b;
  }

  private boardAccess(): BoardAccess {
    return {
      viewToken: this.boardToken,
      page: () => readFileSync(BOARD_PAGE, "utf8"),
      get: (name) => this.boards.get(name),
      put: (board) => this.boards.put(board),
      list: () => this.boards.list(),
      ...(this.previews ? { previews: this.previews } : {}),
      proposals: this.proposalBook,
    };
  }

  /** Every board that is not generated (the team board has no previews). */
  private authoredBoards(): Board[] {
    const boards: Board[] = [];
    for (const { name, source } of this.boards.list()) {
      if (source === "generated") continue;
      const b = this.boards.get(name);
      if (b) boards.push(b);
    }
    return boards;
  }

  /** What no prune may touch: the shas on authored boards, those of the open proposals and the chosen commits of recently answered ones (the human can look at them again). */
  private keptShas(): Set<string> {
    return referencedShas(this.authoredBoards(), proposalShas(this.proposalBook));
  }

  /** Drop the previews of shas no board and no open proposal references any more. */
  private async prunePreviews(): Promise<void> {
    if (!this.previews) return;
    await this.previews.prune(this.keptShas());
  }

  /** Every role in roles.yaml (as it is on disk now) with its current status, for `crewmux-leap status`. */
  status(): { role: string; agent: string; status: string; window?: string }[] {
    let roles = this.config.roles;
    try {
      roles = loadConfig(this.config.root).roles;
    } catch {
      // a half-edited roles.yaml must not break status; show what the harness last loaded
    }
    return Object.entries(roles).map(([role, b]) => {
      const s = this.sessions.byRole(role);
      return { role, agent: b.agent, status: s ? s.status : "stopped", ...(s ? { window: s.window } : {}) };
    });
  }

  async stop(): Promise<void> {
    if (this.watcher) clearInterval(this.watcher);
    if (this.usageTimer) clearInterval(this.usageTimer);
    if (this.wakeTimer) clearInterval(this.wakeTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    // First, alongside the window kills (`crewmux-leap down` gives this process a few seconds): no preview
    // program or worktree outlives the run, and from now on the board page cannot start one.
    const previews = this.previews?.stopAll().catch((err: unknown) => this.warn("stopping previews", err));
    for (const s of this.sessions.list()) {
      if (s.status === "exited") continue;
      await tmux.killWindow(s.window);
      this.markExited(s.id);
    }
    await Promise.all(this.deliveryQueues.values());
    await previews; // before the MCP server closes
    this.bus.publish({ type: "run.status", runId: this.runId, status: "stopped", project: this.config.project.project });
    await this.mcp.stop();
    removeBoardView(this.config.dir);
    this.db?.close();
  }

  private onEvent(e: HarnessEvent): void {
    if (e.type === "artifact.created") this.artifacts.set(e.artifact.id, e.artifact);
    if (e.type === "message") {
      if (isProposalEvent(e)) this.messageLog.push(e);
      this.feed.add(e);
      this.scheduler.onMessage(e.envelope.from, e.ts);
      this.deliver(e.envelope); // queued before any wake below, so a watcher gets the message first
      this.tick(e.ts);
    }
    if (e.type === "board.updated") this.prunePreviews().catch((err: unknown) => this.warn("preview prune", err));
    if (e.type === "message.delivery" && e.ok) this.bumpUnread(e.to).catch((err: unknown) => this.warn("badge", err));
    if (e.type === "message" && e.envelope.to === USER && e.envelope.type === "question") this.flagQuestion(e.envelope.from).catch((err: unknown) => this.warn("question flag", err));
    this.opts.log?.(describe(e));
  }

  private deliver(envelope: AgentEnvelope): void {
    if (envelope.to === USER) return; // shown in the harness window by the log line
    const target = this.sessions.byRole(envelope.to);
    const report = (ok: boolean, detail?: string): void => {
      this.bus.publish({ type: "message.delivery", runId: this.runId, messageId: envelope.id, to: envelope.to, ok, ...(detail ? { detail } : {}) });
    };
    if (!target) return report(false, "recipient not running");

    const text = formatDelivery(envelope, this.artifacts, this.artifactRoot());
    this.typeInto(target.pane, text).then(() => report(true), (err: unknown) => report(false, err instanceof Error ? err.message : String(err)));
  }

  /** Where artifact files live; the delivery text and read_messages show paths under it. */
  private artifactRoot(): string {
    return join(this.config.dir, "state", "artifacts");
  }

  /**
   * Wake the watcher roles (coordinator) whose thresholds are met. The wake line goes through the pane's
   * delivery queue, so it never lands in the middle of a message paste.
   */
  private tick(now: number): void {
    const canWake = (role: string): boolean => {
      const s = this.sessions.byRole(role);
      return s?.status === "running" && this.readiness.isReady(s.id, now);
    };
    for (const w of this.scheduler.due(now, canWake)) {
      const s = this.sessions.byRole(w.role);
      const cfg = this.config.roles[w.role]?.watch;
      if (!s || !cfg) continue;
      this.typeInto(s.pane, wakeLine(w, cfg)).then(
        () => this.bus.publish({ type: "watch.wake", runId: this.runId, role: w.role, reason: w.reason, pending: w.pending }),
        (err: unknown) => {
          this.scheduler.resetAwaiting(w.role); // never typed → not awaiting a read; try again next tick
          this.warn("wake", err);
        },
      );
    }
  }

  /** One writer at a time per pane, so what the harness sends never interleaves. */
  private enqueue(pane: string, send: () => Promise<void>): Promise<void> {
    const prev = this.deliveryQueues.get(pane) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(send);
    this.deliveryQueues.set(pane, next.catch(() => undefined));
    return next;
  }

  /** Paste text into a pane and submit — how ordinary messages are delivered. */
  private typeInto(pane: string, text: string): Promise<void> {
    return this.enqueue(pane, () => tmux.pasteAndSubmit(pane, text, this.config.project.delivery.pasteDelayMs));
  }

  /**
   * Run the CLI's own compact command in a role's session (it runs after the current turn).
   * The command goes in as typed keys, alone on its line — pasted text is content, not a command —
   * and long instructions go in as an ordinary message before it when the CLI wants them that way.
   * `by` is the requesting role or "user"; AI requests obey config.compact (ai on/off, min interval).
   */
  async compact(role: string, { by = USER, focus = "" }: { by?: string; focus?: string } = {}): Promise<void> {
    const s = this.sessions.byRole(role);
    if (!s) throw new ToolError(`no running agent with role "${role}"`);
    const def = this.config.agents.get(s.agentId)!;
    const text = compactCommand(def, focus);
    if (!text) throw new ToolError(`${role} (${def.kind}) has no compact command — add cli.compact to agents/${def.id}.yaml`);
    const now = Date.now();
    const pending = this.compactions.get(role);
    if (by !== USER) {
      const { ai, minIntervalMinutes } = this.config.project.compact;
      if (!ai) throw new ToolError("the human turned off AI compaction (config.yaml → compact.ai: false)");
      // A CLI writes no usage line when it compacts, so the size stays unknown until its next turn.
      // Compacting again on the old number would spend a compaction on a conversation just compacted.
      if (pending?.before !== undefined && this.usage.get(role) === undefined) {
        throw new ToolError(`${role} was just compacted and its new context size is not known yet — it is published once ${role} takes another turn; check list_agents then`);
      }
      if (pending && now - pending.at < minIntervalMinutes * 60_000) {
        const wait = Math.ceil((minIntervalMinutes * 60_000 - (now - pending.at)) / 60_000);
        throw new ToolError(`${role} was compacted recently — try again in ${wait} min`);
      }
    }
    const before = this.usage.get(role)?.tokens;
    this.compactions.set(role, { at: now, ...(before !== undefined ? { before } : {}) });
    this.unverified.delete(role);
    this.bus.publish({ type: "session.compact", runId: this.runId, role, by, ...(focus ? { focus } : {}) });
    this.forgetUsage(role);
    if (focus && compactFocusMode(def) === "message") {
      await this.typeInto(s.pane, `Before compacting: keep this in the summary — ${focus.replaceAll("\n", " ")}`);
    }
    await this.enqueue(s.pane, () => tmux.sendCommand(s.pane, text, this.config.project.delivery.pasteDelayMs));
  }

  /** The known size no longer describes this conversation — say so, so nobody shows or judges by it. */
  private forgetUsage(role: string): void {
    if (!this.usage.delete(role)) return;
    this.bus.publish({ type: "session.usage", runId: this.runId, role });
  }

  /** A reading taken at or before the role's last compaction is about the conversation that was compacted away. */
  private isFresh(role: string, u: ContextUsage): boolean {
    const c = this.compactions.get(role);
    return c === undefined || u.at === undefined || u.at > c.at;
  }

  /**
   * A compaction is only real when the context shrinks. If no smaller reading turns up in
   * `compact.verifySeconds`, say so (the CLI may have answered the command as a message) and let
   * the next request through — an attempt that did nothing must not hold back the retry.
   */
  private checkCompactions(now: number): void {
    const waitMs = this.config.project.compact.verifySeconds * 1000;
    if (!waitMs) return;
    for (const [role, c] of this.compactions) {
      if (c.before === undefined || now - c.at < waitMs) continue;
      const shrank = c.after !== undefined && c.after < c.before;
      if (shrank) continue;
      this.compactions.delete(role);
      this.unverified.set(role, { at: c.at, ...(c.after !== undefined ? { tokens: c.after } : {}) });
      this.bus.publish({
        type: "session.compact.failed", runId: this.runId, role, waitedMs: now - c.at,
        ...(c.after !== undefined ? { tokens: c.after } : {}),
      });
    }
  }

  /** What `list_agents` adds to a role's context line when its last compaction did not take. */
  private compactNote(role: string): string | undefined {
    const u = this.unverified.get(role);
    if (!u) return undefined;
    const at = new Date(u.at).toTimeString().slice(0, 5);
    return u.tokens === undefined
      ? `the compaction requested at ${at} is unconfirmed — no new context reading since`
      : `the compaction requested at ${at} did not take effect (context still ${u.tokens} tokens)`;
  }

  /** Re-read context sizes; publish only real changes (≥ 1% of the window, or ≥ 5k tokens when the window is unknown). */
  private pollUsage(): void {
    for (const s of this.sessions.list()) {
      if (s.status === "exited") continue;
      const def = this.config.agents.get(s.agentId);
      if (!def) continue;
      if (def.kind === "codex" && !s.providerSessionId) {
        const found = findCodexSession(s.id, s.cwd);
        if (found) this.sessions.setProviderSession(s.id, found);
      }
      const u = contextUsage(def, this.sessions.get(s.id)!);
      if (!u) continue;
      if (!this.isFresh(s.role, u)) {
        this.forgetUsage(s.role); // still the pre-compaction reading — keep it out of the panel, the board and list_agents
        continue;
      }
      const c = this.compactions.get(s.role);
      if (c) c.after = u.tokens; // the first size the CLI reports after the compaction proves whether it ran
      const prev = this.usage.get(s.role);
      const step = u.window ? u.window / 100 : 5000;
      if (prev && Math.abs(prev.tokens - u.tokens) < step && prev.window === u.window) continue;
      this.usage.set(s.role, u);
      this.bus.publish({ type: "session.usage", runId: this.runId, role: s.role, tokens: u.tokens, ...(u.window ? { window: u.window } : {}) });
    }
    this.checkCompactions(Date.now());
  }

  /** Latest known context size of a role (for list_agents). */
  usageOf(role: string): ContextUsage | undefined {
    return this.usage.get(role);
  }

  /** Cosmetic tmux updates must never break delivery — report and move on. */
  private warn(what: string, err: unknown): void {
    this.opts.log?.(`  ! ${what}: ${err instanceof Error ? err.message : String(err)}`);
  }

  /** Tab badge ✉N — cleared by the after-select-window hook when the user looks at it. */
  private async bumpUnread(role: string): Promise<void> {
    const s = this.sessions.byRole(role);
    if (!s || (await tmux.isWindowActive(s.window))) return;
    const n = Number(await tmux.getOption("window", s.window, "@unread")) || 0;
    await tmux.setOption("window", s.window, "@unread", String(n + 1));
  }

  /** Status-right "? N question(s)" + where `C-b a` jumps. */
  private async flagQuestion(fromRole: string): Promise<void> {
    const target = this.opts.tmuxSession; // set-option rejects "=name"
    const n = Number(await tmux.getOption("session", target, "@asks")) || 0;
    await tmux.setOption("session", target, "@asks", String(n + 1));
    await tmux.setOption("session", target, "@ask_role", fromRole);
  }

  /**
   * The agent CLI's pane is gone → it exited: mark it, revoke its token, close its window
   * (otherwise the sidebar pane alone would keep the window open).
   */
  private async reapExited(): Promise<void> {
    const alive = await tmux.listPanes(this.opts.tmuxSession);
    for (const s of this.sessions.list()) {
      if (s.status === "exited" || alive.has(s.pane)) continue;
      this.markExited(s.id);
      await tmux.killWindow(s.window);
    }
  }

  private markExited(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    // Codex picks its own conversation id — look it up now so the next launch can resume it.
    if (s?.kind === "codex" && !s.providerSessionId) {
      const found = findCodexSession(s.id, s.cwd);
      if (found) this.sessions.setProviderSession(s.id, found);
    }
    const token = this.tokens.get(sessionId);
    if (token) this.mcp.revokeToken(token);
    this.tokens.delete(sessionId);
    this.readiness.forget(sessionId);
    if (s) this.scheduler.resetAwaiting(s.role);
    this.sessions.setStatus(sessionId, "exited");
  }
}

/** One human-readable line per event for the harness window. */
export function describe(e: HarnessEvent): string {
  const t = new Date(e.ts).toTimeString().slice(0, 8);
  switch (e.type) {
    case "run.status": return `${t}  run ${e.status} · ${e.project} · ${e.runId}`;
    case "session.status": return `${t}  ${e.session.role} (${e.session.kind}) ${e.session.status}`;
    case "message": {
      const m = e.envelope;
      const body = m.content.length > 100 ? `${m.content.slice(0, 100)}…` : m.content;
      return `${t}  ${m.from} → ${m.to} [${m.type}${m.verdict ? `:${m.verdict}` : ""}] ${body.replaceAll("\n", " ")}`;
    }
    case "message.delivery": return `${t}    ${e.ok ? "✓ delivered" : "✗ not delivered"} to ${e.to}${e.detail ? ` (${e.detail})` : ""}`;
    case "artifact.created": return `${t}  ${e.artifact.role} shared ${e.artifact.kind} ${e.artifact.id}`;
    case "session.usage": return e.tokens === undefined
      ? `${t}  ${e.role} context unknown (compacted — waiting for its next turn)`
      : `${t}  ${e.role} context ${Math.round(e.tokens / 1000)}k${e.window ? ` (${Math.round((e.tokens / e.window) * 100)}%)` : ""}`;
    case "session.compact": return `${t}  ${e.role} compact ← ${e.by}${e.focus ? ` · keep: ${e.focus.slice(0, 60)}` : ""}`;
    case "session.compact.failed": return `${t}  ! ${e.role} compact did not take effect after ${Math.round(e.waitedMs / 1000)}s${e.tokens ? ` (context still ${Math.round(e.tokens / 1000)}k)` : " (no new reading)"}`;
    case "board.updated": return `${t}  ${e.by} updated board ${e.name}`;
    case "watch.wake": return `${t}  ${e.role} woken (${e.reason}, ${e.pending} new)`;
    case "preview.started": return `${t}  preview ${e.sha.slice(0, 12)} ready on port ${e.port}`;
    case "preview.stopped": return `${t}  preview ${e.sha.slice(0, 12)} stopped (${e.reason})`;
    case "preview.failed": {
      const first = e.detail.split("\n")[0] ?? "";
      return `${t}  ! preview ${e.sha.slice(0, 12)} failed: ${first.length > 120 ? `${first.slice(0, 120)}…` : first}`;
    }
  }
}

/** Roles with a `watch:` block in roles.yaml: they may read the team feed and are woken in rounds. */
function watchersOf(config: LoadedConfig): Record<string, WatchConfig> {
  const out: Record<string, WatchConfig> = {};
  for (const [role, b] of Object.entries(config.roles)) if (b.watch) out[role] = b.watch;
  return out;
}
