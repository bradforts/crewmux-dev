import type { MessageAccess, MessagePage, MessageView } from "../bridge/tools.js";
import type { AgentEnvelope, ArtifactRef, HarnessEvent } from "../protocol/index.js";
import type { Unread, WatchScheduler } from "./watch.js";

/** Longest message body handed out by read_messages; the rest is cut so one page stays readable. */
export const MAX_CONTENT = 4000;
const CLIPPED = "…[clipped]";

interface Stored {
  seq: number;
  ts: number;
  from: string;
  view: Omit<MessageView, "artifacts">;
  artifactIds: string[];
}

export interface MessageFeedOpts {
  scheduler: WatchScheduler;
  artifacts: (id: string) => ArtifactRef | undefined;
  planFile: () => string | undefined;
  /** Where artifact paths are rooted, as in the delivery text (`${artifactRoot}/${path}`). */
  artifactRoot: string;
  /** Run id and base branch, so a watcher can find the worktree branches agent/<runId>/<role>. */
  runId: string;
  baseBranch: string;
}

/**
 * In-memory log of every message, with one read cursor per reading role. The cursor lives here, not in
 * a session, so a role that closes and reopens continues where it stopped.
 */
export class MessageFeed implements MessageAccess {
  private readonly log: Stored[] = [];
  private readonly cursor = new Map<string, number>();

  constructor(private readonly opts: MessageFeedOpts) {}

  add(e: Extract<HarnessEvent, { type: "message" }>): void {
    const m = e.envelope;
    this.log.push({
      seq: this.log.length + 1,
      ts: e.ts,
      from: m.from,
      artifactIds: m.artifacts,
      view: {
        seq: this.log.length + 1,
        ts: e.ts,
        from: m.from,
        to: m.to,
        type: m.type,
        content: (m.content.length > MAX_CONTENT ? m.content.slice(0, MAX_CONTENT) + CLIPPED : m.content) + (m.proposal ? proposalNote(m.proposal) : ""),
        ...(m.replyTo ? { replyTo: m.replyTo } : {}),
        ...(m.verdict ? { verdict: m.verdict } : {}),
      },
    });
  }

  canRead(role: string): boolean {
    return this.opts.scheduler.isWatcher(role);
  }

  /** What `role` has not read yet (other roles' messages only), without moving its cursor. */
  unread(role: string): Unread {
    const unread = this.unreadOf(role);
    return unread.length ? { pending: unread.length, oldestPendingAt: unread[0]!.ts } : { pending: 0 };
  }

  private unreadOf(role: string): Stored[] {
    return this.log.slice(this.cursor.get(role) ?? 0).filter((s) => s.from !== role);
  }

  read(role: string, limit: number): MessagePage {
    const unread = this.unreadOf(role);
    const page = unread.slice(0, Math.max(0, limit));
    const rest = unread.slice(page.length);
    if (page.length) this.cursor.set(role, page[page.length - 1]!.seq);
    this.opts.scheduler.onRead(role, rest.length, rest[0]?.ts);
    return {
      messages: page.map((s) => ({ ...s.view, artifacts: this.resolve(s.artifactIds) })),
      more: rest.length > 0,
      plan: this.opts.planFile() ?? null,
      runId: this.opts.runId,
      baseBranch: this.opts.baseBranch,
    };
  }

  private resolve(ids: string[]): MessageView["artifacts"] {
    const out: MessageView["artifacts"] = [];
    for (const id of ids) {
      const a = this.opts.artifacts(id);
      if (!a) continue;
      const summary = a.meta["summary"];
      out.push({ id, kind: a.kind, path: `${this.opts.artifactRoot}/${a.path}`, summary: typeof summary === "string" ? summary : "" });
    }
    return out;
  }
}

/** What a coordinator needs to mark the right plan item: the item and the option titles. */
function proposalNote(p: NonNullable<AgentEnvelope["proposal"]>): string {
  return ` [proposal: ${p.item ?? "-"}; ${p.options.map((o) => `${o.id}) ${o.title}`).join(", ")}]`;
}
