import type { WatchConfig } from "../config/schema.js";

export type WakeReason = "messages" | "minutes" | "quiet" | "retry";
export interface Wake { role: string; reason: WakeReason; pending: number }

/** How long a woken watcher may go without calling read_messages before it is nudged once more. */
export const RETRY_AFTER_MS = 30 * 60_000;

interface State {
  cfg: WatchConfig;
  pending: number;
  oldestPendingAt?: number;
  lastOtherMessageAt?: number;
  quietArmed: boolean;
  awaitingReadSince?: number;
}

/**
 * Pure wake decisions for watcher roles (e.g. the coordinator). The harness feeds it message and
 * read events and polls `due`; it never touches tmux or the clock itself.
 */
export class WatchScheduler {
  private readonly state = new Map<string, State>();

  /** Keeps the state of roles still present with an equal config; everything else is reset or dropped. */
  setWatchers(watchers: Record<string, WatchConfig>): void {
    for (const role of [...this.state.keys()]) if (!(role in watchers)) this.state.delete(role);
    for (const [role, cfg] of Object.entries(watchers)) {
      const prev = this.state.get(role);
      if (prev && sameConfig(prev.cfg, cfg)) continue;
      this.state.set(role, { cfg, pending: 0, quietArmed: false });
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
    s.pending = remaining;
    s.oldestPendingAt = oldestRemainingAt;
  }

  /** Returns the wakes that are due and records them, so a repeated call does not wake twice. */
  due(now: number, isRunning: (role: string) => boolean): Wake[] {
    const wakes: Wake[] = [];
    for (const [role, s] of this.state) {
      if (!isRunning(role)) continue;
      const reason = decide(s, now);
      if (!reason) continue;
      if (reason === "quiet") s.quietArmed = false;
      s.awaitingReadSince = now;
      wakes.push({ role, reason, pending: s.pending });
    }
    return wakes;
  }
}

function decide(s: State, now: number): WakeReason | undefined {
  if (s.awaitingReadSince !== undefined) {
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

export function wakeLine(w: Wake, cfg: WatchConfig): string {
  if (w.reason === "quiet") {
    return `[crewmux] the team has been quiet for ${cfg.quietMinutes} min — call read_messages, then check the progress board for stuck items.`;
  }
  return `[crewmux] coordination round: ${w.pending} new message(s) — call read_messages until "more" is false, then update the summary and progress boards.`;
}

/** Watchers coordinate across the whole project, so they run at the root even when others get worktrees. */
export function launchCwd(root: string, isolation: "shared" | "worktree", binding: { watch?: unknown }): "root" | "worktree" {
  void root;
  return isolation === "worktree" && !binding.watch ? "worktree" : "root";
}
