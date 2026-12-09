import type { WatchConfig } from "../config/schema.js";
import { WAKE_PREFIX } from "./prompt.js";

export type WakeReason = "messages" | "minutes" | "quiet" | "retry";
export interface Wake { role: string; reason: WakeReason; pending: number }

/** How long a woken watcher may go without calling read_messages before it is nudged once more. */
export const RETRY_AFTER_MS = 30 * 60_000;

/** A watcher's unread messages in the feed: how many, and when the oldest arrived. */
export interface Unread { pending: number; oldestPendingAt?: number }

interface State {
  cfg: WatchConfig;
  pending: number;
  oldestPendingAt?: number;
  lastOtherMessageAt?: number;
  quietArmed: boolean;
  awaitingReadSince?: number;
  /** The one retry of the current awaiting period was sent. */
  retried: boolean;
}

/**
 * Pure wake decisions for watcher roles (e.g. the coordinator). The harness feeds it message and
 * read events and polls `due`; it never touches tmux or the clock itself.
 */
export class WatchScheduler {
  private readonly state = new Map<string, State>();

  /**
   * Keeps the state of roles still present with an equal config; everything else is reset or dropped.
   * A new or changed watcher starts from `unread` (the feed's unread messages for it), so messages
   * sent before it became a watcher still count.
   */
  setWatchers(watchers: Record<string, WatchConfig>, unread: (role: string) => Unread = () => ({ pending: 0 })): void {
    for (const role of [...this.state.keys()]) if (!(role in watchers)) this.state.delete(role);
    for (const [role, cfg] of Object.entries(watchers)) {
      const prev = this.state.get(role);
      if (prev && sameConfig(prev.cfg, cfg)) continue;
      const u = unread(role);
      this.state.set(role, {
        cfg, pending: u.pending, quietArmed: false, retried: false,
        ...(u.pending > 0 && u.oldestPendingAt !== undefined ? { oldestPendingAt: u.oldestPendingAt } : {}),
      });
    }
  }

  isWatcher(role: string): boolean {
    return this.state.has(role);
  }

  onMessage(from: string, at: number): void {
    for (const [role, s] of this.state) {
      if (role === from) continue;
      s.pending++;
      s.oldestPendingAt ??= at;
      s.lastOtherMessageAt = at;
      s.quietArmed = true;
    }
  }

  onRead(role: string, remaining: number, oldestRemainingAt: number | undefined): void {
    const s = this.state.get(role);
    if (!s) return;
    s.awaitingReadSince = undefined;
    s.retried = false;
    s.pending = remaining;
    s.oldestPendingAt = oldestRemainingAt;
  }

  /**
   * Forget that a wake is waiting to be read: the role was (re)launched or exited, or typing the
   * wake failed. Its next wake follows the thresholds again.
   */
  resetAwaiting(role: string): void {
    const s = this.state.get(role);
    if (!s) return;
    s.awaitingReadSince = undefined;
    s.retried = false;
  }

  /**
   * Returns the wakes that are due and records them, so a repeated call does not wake twice.
   * `canWake` = the role's CLI is running and ready for input.
   */
  due(now: number, canWake: (role: string) => boolean): Wake[] {
    const wakes: Wake[] = [];
    for (const [role, s] of this.state) {
      if (!canWake(role)) continue;
      const reason = decide(s, now);
      if (!reason) continue;
      if (reason === "quiet") s.quietArmed = false;
      if (reason === "retry") s.retried = true;
      s.awaitingReadSince = now;
      wakes.push({ role, reason, pending: s.pending });
    }
    return wakes;
  }
}

function decide(s: State, now: number): WakeReason | undefined {
  if (s.awaitingReadSince !== undefined) {
    // One retry per awaiting period, and only when there is something to read.
    if (s.retried || s.pending === 0) return undefined;
    return now - s.awaitingReadSince >= RETRY_AFTER_MS ? "retry" : undefined;
  }
  if (s.pending >= s.cfg.messages) return "messages";
  if (s.pending >= 1 && s.oldestPendingAt !== undefined && now - s.oldestPendingAt >= s.cfg.minutes * 60_000) return "minutes";
  if (s.quietArmed && s.lastOtherMessageAt !== undefined && now - s.lastOtherMessageAt >= s.cfg.quietMinutes * 60_000) return "quiet";
  return undefined;
}

function sameConfig(a: WatchConfig, b: WatchConfig): boolean {
  return a.messages === b.messages && a.minutes === b.minutes && a.quietMinutes === b.quietMinutes;
}

/** A launched CLI counts as ready for wake lines this long after launch, even without an MCP request. */
export const READY_AFTER_MS = 60_000;

/**
 * Whether a session's CLI can take a wake line yet. A tmux window exists as soon as the CLI starts,
 * long before it reads input; its first authenticated MCP request (made at startup) shows it is up.
 * Without one, READY_AFTER_MS after launch counts as ready. Keyed by session id.
 */
export class Readiness {
  private readonly launchedAt = new Map<string, number>();
  private readonly requested = new Set<string>();

  launch(sessionId: string, at: number): void {
    this.launchedAt.set(sessionId, at);
  }

  /** An authenticated MCP request arrived on the session's token (it may come before launch() is done). */
  request(sessionId: string): void {
    this.requested.add(sessionId);
  }

  forget(sessionId: string): void {
    this.launchedAt.delete(sessionId);
    this.requested.delete(sessionId);
  }

  isReady(sessionId: string, now: number): boolean {
    const at = this.launchedAt.get(sessionId);
    if (at === undefined) return false;
    return this.requested.has(sessionId) || now - at >= READY_AFTER_MS;
  }
}

export function wakeLine(w: Wake, cfg: WatchConfig): string {
  if (w.reason === "quiet") {
    return `${WAKE_PREFIX} the team has been quiet for ${cfg.quietMinutes} min — call read_messages, then check the progress board for stuck items.`;
  }
  return `${WAKE_PREFIX} coordination round: ${w.pending} new message(s) — call read_messages until "more" is false, then update the summary and progress boards.`;
}

/** Watchers coordinate across the whole project, so they run at the root even when others get worktrees. */
export function launchCwd(root: string, isolation: "shared" | "worktree", binding: { watch?: unknown }): "root" | "worktree" {
  void root;
  return isolation === "worktree" && !binding.watch ? "worktree" : "root";
}
